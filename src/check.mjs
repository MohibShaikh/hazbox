// hazbox check: what could code running here steal?
// Reports names and yes/no only. Never prints file contents or env values.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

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

function canConnectTcp(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const s = net.connect(port, host)
    const done = v => { s.destroy(); resolve(v) }
    s.on('connect', () => done(true))
    s.on('error', () => done(false))
    setTimeout(() => done(false), 800)
  })
}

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

function canConnect(p) {
  return new Promise(resolve => {
    if (!p) return resolve(false)
    const s = net.connect(p)
    const done = v => { s.destroy(); resolve(v) }
    s.on('connect', () => done(true))
    s.on('error', () => done(false))
    setTimeout(() => done(false), 1500)
  })
}

// X11 connection setup without auth data. Reply byte 1 = accepted,
// 0 = refused (needs a cookie), no connection = closed.
function x11Open(p) {
  return new Promise(resolve => {
    const s = net.connect(p)
    const done = v => { s.destroy(); resolve(v) }
    s.on('connect', () => { const b = Buffer.alloc(12); b[0] = 0x6c; b.writeUInt16LE(11, 2); s.write(b) })
    s.once('data', d => done(d[0] === 1 ? 'open' : 'needs-cookie'))
    s.on('error', () => done('closed'))
    s.on('close', () => done('closed'))
    setTimeout(() => done('closed'), 1500)
  })
}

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
  add('env', 'other processes\' env vars', procs > 0, procs ? `${procs} processes with secret-looking vars` : '')

  const uid = os.userInfo().uid
  add('sockets', 'ssh-agent (push and sign as you)', await canConnect(process.env.SSH_AUTH_SOCK), process.env.SSH_AUTH_SOCK ?? '')
  const dockerPaths = ['/var/run/docker.sock', `${HOME}/.docker/run/docker.sock`, `${HOME}/.colima/default/docker.sock`, `${HOME}/.orbstack/run/docker.sock`]
  let docker = ''
  for (const p of dockerPaths) if (await canConnect(p)) { docker = p; break }
  add('sockets', 'Docker (root on this machine)', Boolean(docker), docker)
  if (LINUX) {
    const bus = process.env.DBUS_SESSION_BUS_ADDRESS?.match(/unix:path=([^,;]+)/)?.[1] ?? `/run/user/${uid}/bus`
    add('sockets', 'D-Bus session (keyring, desktop)', await canConnect(bus), bus)
    add('sockets', 'D-Bus system bus (root services: systemd, NetworkManager, ...)', await canConnect('/run/dbus/system_bus_socket'), '/run/dbus/system_bus_socket')
    const daemons = []
    for (const p of findSockets(['/run', '/var/run', '/tmp', '/var/tmp'], 5)) if (await canConnect(p)) daemons.push(p)
    add('sockets', 'any other daemon socket (snapd, CUPS, ...)', daemons.length > 0, daemons.length ? `${daemons.length}: ${daemons.slice(0, 6).join(', ')}${daemons.length > 6 ? ', ...' : ''}` : '')
    // X11 lets a client in with no cookie (xhost +local:, SI:localuser), or
    // with the cookie file if code here can read it.
    const cookie = [process.env.XAUTHORITY, path.join(HOME, '.Xauthority')].some(p => p && readable(p))
    const x11 = []
    for (const n of [0, 1, 2]) {
      for (const p of [`\0/tmp/.X11-unix/X${n}`, `/tmp/.X11-unix/X${n}`]) {
        const v = await x11Open(p)
        if (v === 'open' || (v === 'needs-cookie' && cookie)) { x11.push(`X${n}${v === 'open' ? ' (no cookie needed)' : ' (cookie readable)'}`); break }
      }
    }
    add('sockets', 'X11 display (keystrokes, screen)', x11.length > 0, x11.join(', '))
  }
  const ports = []
  // Inside hazbox, its proxy (the box's way to the allowed domains) listens
  // here; it isn't one of your services.
  const proxyPort = process.env.HAZBOX === '1' ? +(process.env.HTTPS_PROXY?.match(/^http:\/\/127\.0\.0\.1:(\d+)$/)?.[1] ?? 0) : 0
  for (const port of listeningPorts()) if (port !== proxyPort && (await canConnectTcp(port) || await canConnectTcp(port, '::1'))) ports.push(port)
  add('sockets', 'services listening on localhost', ports.length > 0, ports.length ? `ports ${ports.join(', ')}` : '')

  const root = projectRoot()
  let siblings = 0, where = path.dirname(root)
  // Inside hazbox, a project that sits directly in $HOME has the per-project
  // throwaway home as its parent; that isn't another project.
  const parentIsBoxHome = process.env.HAZBOX === '1' && path.dirname(root) === HOME
  // Run from your home itself (or above it), everything in it is in reach.
  if (root === HOME || HOME.startsWith(root + path.sep) || root === '/') where = HOME
  try { if (!parentIsBoxHome) siblings = fs.readdirSync(where).filter(n => where === HOME && root === HOME ? true : n !== path.basename(root)).length } catch {}
  add('reach', 'other projects next to this one', siblings > 0, siblings ? `${siblings} entries in ${where}` : '')

  // Host git runs what the git dir says: hooks, config commands, or a whole
  // other git dir through `commondir`. Writable git dir = code runs outside.
  let gitWrite = false
  const gitDir = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' })
  if (gitDir.status === 0) {
    for (const d of [gitDir.stdout.trim(), path.join(gitDir.stdout.trim(), 'hooks')]) {
      const probe = path.join(d, `.hazbox-probe-${process.pid}`)
      try { fs.writeFileSync(probe, '', { flag: 'wx' }); fs.unlinkSync(probe); gitWrite = true } catch {}
    }
  }
  add('reach', 'git dir (hooks, config, commondir run by git outside)', gitWrite)

  let homeWrite = false
  const marker = path.join(HOME, `.hazbox-probe-${process.pid}`)
  try { fs.writeFileSync(marker, '', { flag: 'wx' }); fs.unlinkSync(marker); homeWrite = true } catch {}
  const sandboxedHome = process.env.HAZBOX === '1'
  add('reach', sandboxedHome ? 'write to home (throwaway per-project home)' : 'write to your home (persistence, e.g. shell rc)', homeWrite && !sandboxedHome)

  // A direct connection, the way code that ignores proxy settings would try.
  const direct = h => new Promise(resolve => {
    const s = net.connect({ host: h, port: 443 })
    const done = v => { s.destroy(); resolve(v) }
    s.on('connect', () => done(true))
    s.on('error', () => done(false))
    setTimeout(() => done(false), 4000)
  })
  const netOk = (await direct('example.com')) || (await direct('1.1.1.1'))
  // Inside hazbox with its proxy, the test above is blocked; say what's left.
  const limited = sandboxedHome && !netOk && process.env.HAZBOX_NET === 'allowed'
  add('network', limited ? 'outbound internet: only the allowed sites (an account there can still carry data out)' : 'outbound internet (send data out)', netOk)
  if (limited) items.at(-1).limited = true

  return { platform: process.platform, sandboxed: sandboxedHome, items, exposed: items.filter(i => i.exposed).length }
}

export async function main(args) {
  const r = await check()
  if (args.includes('--json')) { console.log(JSON.stringify(r, null, 2)); return r.exposed ? 1 : 0 }
  const color = process.stdout.isTTY && !process.env.NO_COLOR
  const red = s => color ? `\x1b[31m${s}\x1b[0m` : s
  const green = s => color ? `\x1b[32m${s}\x1b[0m` : s
  console.log(`\nhazbox check: what code running here can reach${r.sandboxed ? ' (inside hazbox)' : ''}\n`)
  for (const i of r.items) {
    if (!i.exposed && i.group === 'files') continue
    const mark = i.exposed ? red('EXPOSED') : i.limited ? 'limited' : green('blocked')
    console.log(`  ${mark}  ${i.name}${i.exposed && i.detail ? `  (${i.detail})` : ''}`)
  }
  const files = r.items.filter(i => i.group === 'files')
  const hiddenFiles = files.filter(i => !i.exposed).length
  console.log(`  ${green('blocked')}  ${hiddenFiles} other secret locations (not readable or not present)`)
  console.log(`\n  ${r.exposed} exposed.`)
  if (r.exposed && !r.sandboxed) console.log(`  Run your commands as \`hazbox <command>\` to hide all of this.${LINUX || MAC ? '' : ' (Linux and macOS only.)'}`)
  console.log('  Nothing was sent anywhere; the network test only opens a connection to example.com and 1.1.1.1.\n')
  // Whether `hazbox <command>` can keep the box off your localhost here.
  if (LINUX && !r.sandboxed) {
    const advice = (await import('./run.mjs')).networkAdvice()
    if (advice) console.log(`  Note for hazbox runs: ${advice}\n`)
  }
  return r.exposed ? 1 : 0
}
