// hazbox check: what could code running here steal?
// Reports names and yes/no only. Never prints file contents or env values.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { bold, dim, red, green, yellow, cyan, list, count, mascot, nearest } from './ui.mjs'

const HOME = os.homedir()
const LINUX = process.platform === 'linux'
const MAC = process.platform === 'darwin'

const SECRET_FILES = [
  ['SSH private keys', '.ssh', { sshKeys: true }],
  ['npm token', '.npmrc'],
  ['Yarn token', '.yarnrc.yml'],
  ['GitHub CLI login', '.config/gh/hosts.yml'],
  ['git credentials', '.git-credentials'],
  ['.netrc logins', '.netrc'],
  ['AWS credentials', '.aws/credentials'],
  ['Google Cloud credentials', '.config/gcloud'],
  ['Azure credentials', '.azure'],
  ['Kubernetes config', '.kube/config'],
  ['Docker registry logins', '.docker/config.json'],
  ['Cargo token', '.cargo/credentials.toml'],
  ['PyPI token', '.pypirc'],
  ['GPG keys', '.gnupg'],
  ['Claude Code login', '.claude/.credentials.json'],
  ['Claude Code config', '.claude.json'],
  ['Codex login', '.codex/auth.json'],
  ['shell history', '.bash_history'],
  ['shell history', '.zsh_history'],
  ...(LINUX ? [
    ['Chrome profile', '.config/google-chrome'],
    ['Chromium profile', '.config/chromium'],
    ['Brave profile', '.config/BraveSoftware'],
    ['Firefox profile', '.mozilla/firefox'],
    ['Slack session', '.config/Slack'],
    ['Discord session', '.config/discord'],
    ['system keyring', '.local/share/keyrings'],
  ] : []),
  ...(MAC ? [
    ['macOS keychains', 'Library/Keychains'],
    ['Chrome profile', 'Library/Application Support/Google/Chrome'],
    ['Firefox profile', 'Library/Application Support/Firefox'],
    ['Slack session', 'Library/Application Support/Slack'],
    ['Safari cookies', 'Library/Cookies'],
  ] : []),
]

function readable(p, { sshKeys } = {}) {
  try {
    const st = fs.statSync(p)
    if (!st.isDirectory()) { fs.closeSync(fs.openSync(p, 'r')); return true }
    const names = fs.readdirSync(p)
    if (!sshKeys) return names.length > 0
    // A private key is any file that isn't a public key or ssh metadata.
    return names.some(n => {
      if (/\.pub$|^known_hosts|^config$|^authorized_keys|^agent$/.test(n)) return false
      try { fs.closeSync(fs.openSync(path.join(p, n), 'r')); return fs.statSync(path.join(p, n)).isFile() } catch { return false }
    })
  } catch { return false }
}

// Databases, Chrome DevTools, Docker over TCP, local LLM servers, Jupyter.
const LOCAL_PORTS = [2375, 3306, 5432, 5984, 6379, 8888, 9200, 9222, 11434, 27017]

// Every TCP port listening on loopback or on all addresses, from the
// kernel's socket tables (Linux), plus the common ones above.
function listeningPorts() {
  const ports = new Set(LOCAL_PORTS)
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let rows = []
    try { rows = fs.readFileSync(f, 'utf8').trim().split('\n').slice(1) } catch {}
    for (const r of rows) {
      const [, local, , st] = r.trim().split(/\s+/)
      if (st !== '0A') continue
      const [addr, port] = local.split(':')
      const any = /^0+$/.test(addr)
      const lo4 = addr.length === 8 && addr.endsWith('7F')
      const lo6 = addr === '00000000000000000000000001000000'
      if (any || lo4 || lo6) ports.add(parseInt(port, 16))
    }
  }
  return [...ports].sort((a, b) => a - b)
}

// Opens a connection and settles once: connected, refused, or timed out.
// The timer is cleared so a library caller isn't kept waiting on it.
// At most 64 at once: running out of file descriptors would look like
// "refused" and report an open socket as blocked.
const MAX_OPEN = 64
let open = 0
const waiting = []
const release = () => { const next = waiting.shift(); if (next) next(); else open-- }
function probe(target, ms, onConnect) {
  const miss = onConnect ? 'closed' : false
  let cancelled = false, finish, tries = 0
  const p = new Promise(resolve => {
    const start = () => {
      if (cancelled) { release(); return resolve(miss) }
      let s
      try { s = net.connect(target) } catch { release(); return resolve(miss) }
      let t, settled = false
      const done = v => { if (settled) return; settled = true; clearTimeout(t); s.destroy(); release(); resolve(v) }
      finish = done
      t = setTimeout(() => done(miss), ms)
      // Out of file descriptors says nothing about the socket: try again
      // shortly, keeping this slot, as other probes finish.
      const failed = e => {
        if (e?.code !== 'EMFILE' || tries++ >= 200 || settled) return done(onConnect ? 'closed' : false)
        settled = true; clearTimeout(t); s.destroy()
        setTimeout(start, 10)
      }
      if (onConnect) {
        s.on('connect', () => onConnect(s))
        s.once('data', d => done(d[0] === 1 ? 'open' : 'needs-cookie'))
        s.on('close', () => { if (!settled) setImmediate(() => done('closed')) })
        s.on('error', failed)
      } else {
        s.on('connect', () => done(true))
        s.on('error', failed)
      }
    }
    if (open < MAX_OPEN) { open++; start() } else waiting.push(start)
  })
  // Stop waiting on it: closes the socket and clears its timer.
  p.cancel = () => { cancelled = true; finish?.(miss) }
  return p
}

const canConnectTcp = (port, host = '127.0.0.1') => probe({ port, host }, 800)

function findSockets(roots, depth) {
  const out = new Set()
  const walk = (d, n) => {
    let ents
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const p = path.join(d, e.name)
      if (e.isSocket()) out.add(fs.realpathSync.native ? safeReal(p) : p)
      else if (e.isDirectory() && n > 0 && !p.startsWith('/run/user')) walk(p, n - 1)
    }
  }
  for (const r of roots) walk(r, depth)
  return [...out].filter(p => p !== '/run/dbus/system_bus_socket' && !/docker\.sock$/.test(p))
}
function safeReal(p) { try { return fs.realpathSync(p) } catch { return p } }

// { path }: a socket path of digits would otherwise be taken as a TCP port.
const canConnect = p => p ? probe({ path: p }, 1500) : Promise.resolve(false)

// X11 connection setup without auth data. Reply byte 1 = accepted,
// 0 = refused (needs a cookie), no connection = closed.
const x11Open = p => probe({ path: p }, 1500, s => { const b = Buffer.alloc(12); b[0] = 0x6c; b.writeUInt16LE(11, 2); s.write(b) })

const SECRET_NAME = /token|secret|passw|api_?key|access_?key|private_?key|credential|(^|_)auth(_|$)|database_url|(^|_)dsn$|connection_string|kubeconfig|(^|_)pat$/i
const isSecretName = k => SECRET_NAME.test(k) && k !== 'SSH_AUTH_SOCK' && k !== 'XAUTHORITY'

function otherProcessSecrets() {
  if (!LINUX) return 0
  let n = 0
  const self = String(process.pid)
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid) || pid === self) continue
    try {
      const env = fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0')
      if (env.some(kv => isSecretName(kv.split('=')[0]))) n++
    } catch {}
  }
  return n
}

function projectRoot() {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : process.cwd()
}

export async function check() {
  const items = []
  const add = (group, name, exposed, detail = '') => items.push({ group, name, exposed, detail })

  const seen = new Set()
  for (const [name, rel, opts] of SECRET_FILES) {
    const hit = readable(path.join(HOME, rel), opts)
    if (hit && seen.has(name)) continue
    if (hit) seen.add(name)
    add('files', name, hit, `~/${rel}`)
  }

  const envNames = Object.keys(process.env).filter(isSecretName)
  add('env', 'secret-looking env vars', envNames.length > 0, envNames.join(', '))
  const procs = otherProcessSecrets()
  add('env', 'other processes\' env vars', procs > 0, procs ? `${count(procs, 'process', 'processes')} with secret-looking vars` : '')

  // Every probe starts at once and is read back in order; the slow ones are
  // the timeouts, and those now overlap instead of adding up.
  // (Sync work like the socket walk happens first, so it can't hold the event
  // loop while a timer runs out and turn a working connection into a miss.)
  const uid = os.userInfo().uid
  const dockerPaths = ['/var/run/docker.sock', `${HOME}/.docker/run/docker.sock`, `${HOME}/.colima/default/docker.sock`, `${HOME}/.orbstack/run/docker.sock`]
  const bus = process.env.DBUS_SESSION_BUS_ADDRESS?.match(/unix:path=([^,;]+)/)?.[1] ?? `/run/user/${uid}/bus`
  const daemonPaths = LINUX ? findSockets(['/run', '/var/run', '/tmp', '/var/tmp'], 5) : []
  // X11 lets a client in with no cookie (xhost +local:, SI:localuser), or
  // with the cookie file if code here can read it.
  const cookie = LINUX && [process.env.XAUTHORITY, path.join(HOME, '.Xauthority')].some(p => p && readable(p))
  const x11Paths = LINUX ? [0, 1, 2].map(n => [`\0/tmp/.X11-unix/X${n}`, `/tmp/.X11-unix/X${n}`]) : []
  // Inside hazbox, its proxy (the box's way to the allowed domains) listens
  // here; it isn't one of your services.
  const proxyPort = process.env.HAZBOX === '1' ? +(process.env.HTTPS_PROXY?.match(/^http:\/\/127\.0\.0\.1:(\d+)$/)?.[1] ?? 0) : 0
  const portList = listeningPorts().filter(port => port !== proxyPort)
  const all = ps => Promise.all(ps)
  const pending = {
    ssh: canConnect(process.env.SSH_AUTH_SOCK),
    docker: all(dockerPaths.map(canConnect)),
    bus: LINUX && canConnect(bus),
    systemBus: LINUX && canConnect('/run/dbus/system_bus_socket'),
    daemons: all(daemonPaths.map(canConnect)),
    x11: all(x11Paths.map(pair => all(pair.map(x11Open)))),
    ports: all(portList.map(port => all([canConnectTcp(port), canConnectTcp(port, '::1')]))),
    // A direct connection, the way code that ignores proxy settings would try.
    // Either host answering is enough; don't wait for the other.
    net: new Promise(resolve => {
      const ps = ['example.com', '1.1.1.1'].map(host => probe({ host, port: 443 }, 4000))
      let left = ps.length
      for (const p of ps) p.then(ok => { if (ok) { for (const q of ps) q.cancel(); resolve(true) } else if (--left === 0) resolve(false) })
    }),
  }

  add('sockets', 'ssh-agent (push and sign as you)', await pending.ssh, process.env.SSH_AUTH_SOCK ?? '')
  const docker = dockerPaths[(await pending.docker).indexOf(true)] ?? ''
  add('sockets', 'Docker (root on this machine)', Boolean(docker), docker)
  if (LINUX) {
    add('sockets', 'D-Bus session (keyring, desktop)', await pending.bus, bus)
    add('sockets', 'D-Bus system bus (root services: systemd, NetworkManager, ...)', await pending.systemBus, '/run/dbus/system_bus_socket')
    const okDaemons = await pending.daemons
    const daemons = daemonPaths.filter((_, i) => okDaemons[i])
    add('sockets', 'any other daemon socket (snapd, CUPS, ...)', daemons.length > 0, daemons.length ? `${daemons.length}: ${daemons.slice(0, 6).join(', ')}${daemons.length > 6 ? ', ...' : ''}` : '')
    const x11 = []
    ;(await pending.x11).forEach((results, n) => {
      const v = results.find(v => v === 'open' || (v === 'needs-cookie' && cookie))
      if (v) x11.push(`X${n}${v === 'open' ? ' (no cookie needed)' : ' (cookie readable)'}`)
    })
    add('sockets', 'X11 display (keystrokes, screen)', x11.length > 0, x11.join(', '))
  }
  const okPorts = await pending.ports
  const ports = portList.filter((_, i) => okPorts[i].some(Boolean))
  add('sockets', 'services listening on localhost', ports.length > 0, ports.length ? `ports ${ports.join(', ')}` : '')

  const root = projectRoot()
  let siblings = 0, where = path.dirname(root)
  // Inside hazbox, a project that sits directly in $HOME has the per-project
  // throwaway home as its parent; that isn't another project. On Linux the
  // same goes for /tmp and /var/tmp, which are the box's own there.
  const boxParents = [HOME, ...(LINUX ? ['/tmp', '/var/tmp'] : [])]
  const parentIsBoxHome = process.env.HAZBOX === '1' && boxParents.includes(path.dirname(root))
  // Run from your home itself (or above it), everything in it is in reach.
  if (root === HOME || HOME.startsWith(root + path.sep) || root === '/') where = HOME
  try { if (!parentIsBoxHome) siblings = fs.readdirSync(where).filter(n => where === HOME && root === HOME ? true : n !== path.basename(root)).length } catch {}
  add('reach', 'other projects next to this one', siblings > 0, siblings ? `${count(siblings, 'entry', 'entries')} in ${where.startsWith(HOME) ? `~${where.slice(HOME.length)}` : where}` : '')

  // Host git runs what the git dir says: hooks, config commands, or a whole
  // other git dir through `commondir`. Writable git dir = code runs outside.
  let gitWrite = false
  const gitDir = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' })
  if (gitDir.status === 0) {
    for (const d of [gitDir.stdout.trim(), path.join(gitDir.stdout.trim(), 'hooks')]) {
      const f = path.join(d, `.hazbox-probe-${process.pid}`)
      try { fs.writeFileSync(f, '', { flag: 'wx' }); fs.unlinkSync(f); gitWrite = true } catch {}
    }
  }
  add('reach', 'git dir (hooks, config, commondir run by git outside)', gitWrite)

  let homeWrite = false
  const marker = path.join(HOME, `.hazbox-probe-${process.pid}`)
  try { fs.writeFileSync(marker, '', { flag: 'wx' }); fs.unlinkSync(marker); homeWrite = true } catch {}
  const sandboxedHome = process.env.HAZBOX === '1'
  add('reach', sandboxedHome ? 'write to home (throwaway per-project home)' : 'write to your home (persistence, e.g. shell rc)', homeWrite && !sandboxedHome)

  const netOk = await pending.net
  // Inside hazbox with its proxy, the test above is blocked; say what's left.
  const limited = sandboxedHome && !netOk && process.env.HAZBOX_NET === 'allowed'
  add('network', limited ? 'outbound internet: only the allowed sites (an account there can still carry data out)' : 'outbound internet (send data out)', netOk)
  if (limited) items.at(-1).limited = true

  return { platform: process.platform, sandboxed: sandboxedHome, items, exposed: items.filter(i => i.exposed).length }
}

const USAGE = `Usage: hazbox check [--verbose] [--json]

Lists what code you run here can reach: keys, logins, tokens, Docker, other
projects. It prints names only, never contents, and sends nothing.

  --verbose  one line per item, with where it is
  --json     for scripts

Exits 1 if anything is exposed, 0 if nothing is.
`

// The kinds of thing people think in, for the short view.
const KINDS = [
  ['Logins', i => i.group === 'files' && !/profile|session|cookies|history/i.test(i.name)],
  ['Browsers, chat', i => /profile|session$|cookies/i.test(i.name) && i.group === 'files'],
  ['Tokens', i => i.group === 'env'],
  ['System', i => i.group === 'sockets'],
  ['Files', i => i.group === 'reach' || /history/.test(i.name)],
  ['Internet', i => i.group === 'network'],
]
// One or two words each; --verbose has the full names.
const SHORT = [[/^secret-looking env/, 'your environment'], [/^other processes/, 'other programs'], [/^Docker \(root/, 'Docker (root)'], [/^D-Bus/, 'D-Bus'],
  [/^any other daemon/, 'system services'], [/^X11/, 'screen and keyboard'], [/^services listening/, 'localhost'], [/^other projects/, 'other projects'],
  [/^git dir/, 'git hooks'], [/^write to your home/, 'your home folder'], [/^outbound internet/, 'can send data anywhere'], [/^Google Cloud/, 'Google Cloud'], [/^SSH private/, 'SSH keys'], [/^macOS keychains/, 'keychain'], [/^system keyring/, 'keyring']]
const short = n => SHORT.find(([re]) => re.test(n))?.[1]
  ?? n.replace(/ \(.*\)$/, '').replace(/ (CLI login|Code login|Code config|registry logins|logins?|credentials|config|token|keys|profile|session|cookies)$/, '')

const like = a => { const o = nearest(a, ['--json', '--verbose', '--help']); return o ? ` Did you mean ${o}?` : '' }

export async function main(args) {
  const bad = args.find(a => !['--json', '--verbose', '-v', '-h', '--help'].includes(a))
  if (bad) { console.error(`${red('hazbox:', process.stderr)} check has no option ${bad}.${like(bad)} All options: hazbox check --help`); return 2 }
  if (args.includes('-h') || args.includes('--help')) { process.stdout.write(USAGE); return 0 }
  const live = process.stdout.isTTY && !args.includes('--json')
  if (live) process.stdout.write(dim('\n  Looking around...'))
  const r = await check()
  if (live) process.stdout.write('\r\x1b[2K\x1b[1A')
  if (args.includes('--json')) { console.log(JSON.stringify(r, null, 2)); return r.exposed ? 1 : 0 }
  const net = r.items.find(i => i.group === 'network')
  const exposed = r.items.filter(i => i.exposed)
  console.log()
  if (r.exposed) console.log(mascot('worried', ['', `${bold('Code you run here can reach')} ${red(count(r.exposed, 'thing'))}${r.sandboxed ? ', even in the box' : ''}.`]))
  else console.log(mascot('happy', ['', bold('Nothing to steal in here.'), 'Your keys, logins and other projects are hidden.']))

  if (args.includes('--verbose') || args.includes('-v')) {
    for (const i of r.items) {
      if (!i.exposed && i.group === 'files') continue
      const mark = i.exposed ? red('exposed') : i.limited ? yellow('limited') : green('hidden ')
      const name = i.name.replace(/ \((?!root on).*\)$/, '')
      console.log(`  ${mark}  ${i.exposed && i.detail ? `${short(i.name).padEnd(20)} ${list(i.detail.split(', '), 32)}` : name}`)
    }
    const files = r.items.filter(i => i.group === 'files' && !i.exposed).length
    console.log(`  ${green('hidden ')}  ${count(files, 'other place')} secrets are often kept\n`)
  } else if (r.exposed) {
    for (const [title, is] of KINDS) {
      const hit = exposed.filter(is)
      if (hit.length) console.log(`  ${red('✗')} ${title.padEnd(15)} ${list([...new Set(hit.map(i => short(i.name)))], 20)}`)
    }
    console.log()
  }
  if (net?.limited) console.log(`  Internet: allowed sites only. ${dim('They can still carry data out.')}\n`)
  if (r.exposed && !r.sandboxed) await nextStep()
  if (r.exposed && !args.includes('--verbose') && !args.includes('-v')) console.log(dim('  Names only, nothing sent. Details: hazbox check --verbose') + '\n')
  // Whether `hazbox <command>` can keep the box off your localhost here.
  if (LINUX && !r.sandboxed && fs.existsSync('/usr/bin/bwrap')) {
    const advice = (await import('./run.mjs')).networkAdvice()
    if (advice) console.log(`  Note for hazbox runs: ${advice}\n`)
  }
  return r.exposed ? 1 : 0
}

// One thing to do next, for this machine as it is.
async function nextStep() {
  if (!LINUX && !MAC) { console.log('  hazbox can hide all of this on Linux and macOS, not on this system yet.\n'); return }
  const { findBin, installHint } = await import('./run.mjs')
  const steps = []
  if (LINUX && !findBin('bwrap')) steps.push(installHint())
  // Through npx, hazbox isn't installed yet.
  if (/[\\/]_npx[\\/]/.test(import.meta.url)) steps.push('npm i -g hazbox')
  steps.push('hazbox npm test')
  console.log(`  ${bold('Hide it all:')}  ${steps.map(s => cyan(s)).join(`\n${' '.repeat(16)}`)}`)
  console.log()
}
