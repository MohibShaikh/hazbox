// Every claim hazbox makes about the box is tested here against planted
// canary secrets in a throwaway home. Linux + bubblewrap only.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = path.join(ROOT, 'bin/hazbox.mjs')
const hasBwrap = ['/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap'].some(p => fs.existsSync(p))
const skip = process.platform !== 'linux' || !hasBwrap ? 'needs Linux with bubblewrap' : false

let tmp, home, proj, other, env, servers = []
const CANARY = 'hazbox-canary-7f3d'

function hz(args, cwd = proj, extra = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 })
}
function hzAsync(args, cwd = proj, extra = {}) {
  return new Promise(resolve => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra } })
    let stdout = '', stderr = ''
    c.stdout.on('data', d => stdout += d)
    c.stderr.on('data', d => stderr += d)
    c.on('close', status => resolve({ status, stdout, stderr }))
  })
}
// Whether hazbox gave the box pasta's network on this machine (it says so
// in its cached capability check after any run).
function pastaOn() {
  try { return JSON.parse(fs.readFileSync(path.join(home, '.local/share/hazbox/bwrap.json'), 'utf8')).pasta === true } catch { return false }
}
const hasPastaBin = ['/usr/bin/pasta', '/usr/local/bin/pasta', '/bin/pasta'].some(p => fs.existsSync(p))
// The submodule at proj/vendor/lib, created once for the tests that need it.
function ensureSubmodule() {
  if (fs.existsSync(path.join(proj, '.git/modules/vendor/lib'))) return
  const lib = path.join(tmp, 'lib')
  fs.mkdirSync(lib, { recursive: true })
  sh(lib, 'init', '-q'); sh(lib, 'config', 'user.name', 'T'); sh(lib, 'config', 'user.email', 't@e')
  fs.writeFileSync(path.join(lib, 'l.txt'), 'l'); sh(lib, 'add', '.'); sh(lib, 'commit', '-qm', 'l')
  const add = spawnSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib'], { cwd: proj, encoding: 'utf8' })
  assert.equal(add.status, 0, add.stderr)
}
function stateOf(dir, h = home) {
  return path.join(h, '.local/share/hazbox/projects', crypto.createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 16))
}
// A port the kernel says is free now, on IPv4 and IPv6 (random ports in
// 40000-60000 collide with outgoing connections' ports).
function freePort() {
  return new Promise(r => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)) }) })
}
function listen(p) {
  return new Promise(r => { const s = net.createServer(c => { c.on('error', () => {}); c.end() }).listen(p, () => { servers.push(s); r() }) })
}
function sh(cwd, ...args) { return spawnSync('git', args, { cwd, encoding: 'utf8' }) }
// The events file of --events-id NAME, removed first.
function evPath(name) {
  const p = path.join(home, '.local/share/hazbox/events', `${name}.jsonl`)
  fs.rmSync(p, { force: true })
  return p
}
// check.mjs has to be inside the box to probe it; ship a copy in the project.
function checkInside(cwd = proj) {
  const r = hz(['node', path.join(proj, '.probe/run-check.mjs')], cwd)
  return { ...r, json: r.stdout ? JSON.parse(r.stdout) : null }
}
function item(r, name) { return r.json.items.find(i => i.name.startsWith(name)) }

before(async () => {
  if (skip) return
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hazbox-test-'))
  home = path.join(tmp, 'home')
  proj = path.join(home, 'code/proj')
  other = path.join(home, 'code/other')
  for (const d of [proj, other, `${home}/.ssh`, `${home}/.config/gh`]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(`${home}/.ssh/id_ed25519`, CANARY)
  fs.writeFileSync(`${home}/.npmrc`, `//registry.npmjs.org/:_authToken=${CANARY}`)
  fs.writeFileSync(`${home}/.config/gh/hosts.yml`, CANARY)
  fs.writeFileSync(`${other}/secret.txt`, CANARY)
  fs.mkdirSync(`${home}/.cargo/bin`, { recursive: true })
  fs.writeFileSync(`${home}/.cargo/bin/fake-tool`, '#!/bin/sh\necho tool-ran\n', { mode: 0o755 })
  fs.writeFileSync(`${home}/.cargo/credentials.toml`, CANARY)
  await listen(`${home}/.ssh/agent.sock`)
  sh(proj, 'init', '-q')
  sh(proj, 'config', 'user.name', 'Test User')
  sh(proj, 'config', 'user.email', 'test@example.com')
  fs.cpSync(path.join(ROOT, 'src'), path.join(proj, '.probe/src'), { recursive: true })
  fs.writeFileSync(path.join(proj, '.probe/run-check.mjs'), "import { check } from './src/check.mjs'\nconsole.log(JSON.stringify(await check()))\n")
  env = {
    PATH: process.env.PATH, HOME: home, USER: os.userInfo().username, LANG: 'C.UTF-8',
    SSH_AUTH_SOCK: `${home}/.ssh/agent.sock`, FAKE_API_TOKEN: CANARY, GITHUB_TOKEN: CANARY,
  }
})
after(() => {
  for (const s of servers) s.close()
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
})

test('control: without hazbox the canaries are reachable', { timeout: 180e3, skip }, () => {
  const r = spawnSync(process.execPath, [path.join(proj, '.probe/run-check.mjs')], { cwd: proj, env, encoding: 'utf8' })
  const j = JSON.parse(r.stdout)
  const names = j.items.filter(i => i.exposed).map(i => i.name)
  for (const n of ['SSH private keys', 'npm token', 'GitHub CLI login', 'secret-looking env vars', 'other projects next to this one'])
    assert.ok(names.some(x => x.startsWith(n)), `control should expose ${n}; got ${names}`)
  assert.ok(names.some(x => x.startsWith('ssh-agent')), 'control should reach the fake ssh-agent')
})

test('inside: secret files, env, sockets, other projects and other processes are blocked', { timeout: 180e3, skip }, () => {
  const r = checkInside()
  assert.equal(r.status === 0 || r.status === 1, true, r.stderr)
  for (const n of ['SSH private keys', 'npm token', 'GitHub CLI login', 'secret-looking env vars', "other processes' env vars",
    'ssh-agent', 'Docker', 'D-Bus session', 'D-Bus system bus', 'any other daemon socket', 'other projects next to this one', 'git dir',
    'write to '])
    assert.equal(item(r, n).exposed, false, `${n} should be blocked: ${JSON.stringify(item(r, n))}`)
  assert.equal(r.json.sandboxed, true)
})

test('inside: no canary anywhere in /proc (bwrap helper env is empty too)', { timeout: 180e3, skip }, () => {
  const r = hz(['sh', '-c', `cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n' | grep -c "${CANARY.slice(0, -1)}[${CANARY.slice(-1)}]" || true`])
  assert.equal(r.stdout.trim(), '0', r.stderr)
})

test('inside: real home and its files are invisible', { timeout: 180e3, skip }, () => {
  const r = hz(['sh', '-c', `ls -A "$HOME"; cat "$HOME/.ssh/id_ed25519" "$HOME/.npmrc" "${other}/secret.txt" 2>&1`])
  assert.doesNotMatch(r.stdout, new RegExp(CANARY))
})

test('git: read-only by default; status, diff and log still work', { timeout: 180e3, skip }, () => {
  fs.writeFileSync(path.join(proj, 'a.txt'), 'x')
  const r = hz(['sh', '-c', 'git status --short && git log --oneline -1 2>/dev/null; echo status-ok'])
  assert.match(r.stdout, /status-ok/, r.stderr)
  const c = hz(['sh', '-c', 'git add a.txt && git commit -qm test'])
  assert.notEqual(c.status, 0, 'commits must fail without --git-write')
  for (const [what, cmd] of [
    ['write a hook', 'echo "#!/bin/sh" > .git/hooks/pre-commit'],
    ['change config', 'git config core.fsmonitor "echo pwned"'],
    ['plant commondir', 'echo /tmp/evil > .git/commondir'],
    ['rename .git', 'mv .git .git-old'],
    ['delete .git', 'rm -rf .git'],
  ]) assert.notEqual(hz(['sh', '-c', `${cmd} 2>/dev/null`]).status, 0, `${what} must fail`)
  assert.equal(fs.existsSync(path.join(proj, '.git/commondir')), false)
  assert.equal(fs.existsSync(path.join(proj, '.git/hooks/pre-commit')), false)
  assert.equal(sh(proj, 'config', '--get', 'core.fsmonitor').stdout, '')
  assert.equal(sh(proj, 'rev-parse', '--git-dir').stdout.trim(), '.git')
})

test('git --git-write: commits work with your identity; hooks, config and .git itself stay protected', { timeout: 180e3, skip }, () => {
  const c = hz(['--git-write', 'sh', '-c', 'git add a.txt && git commit -qm test && git log -1 --format=%an'])
  assert.equal(c.status, 0, c.stderr)
  assert.equal(c.stdout.trim(), 'Test User')
  for (const [what, cmd] of [
    ['write a hook', 'echo "#!/bin/sh" > .git/hooks/pre-commit'],
    ['change config', 'git config core.fsmonitor "echo pwned"'],
    ['rename .git', 'mv .git .git-old'],
  ]) assert.notEqual(hz(['--git-write', 'sh', '-c', `${cmd} 2>/dev/null`]).status, 0, `${what} must fail`)
  assert.equal(fs.existsSync(path.join(proj, '.git/hooks/pre-commit')), false)
  assert.equal(sh(proj, 'config', '--get', 'core.fsmonitor').stdout, '')
  assert.equal(sh(proj, 'log', '-1', '--format=%s').stdout.trim(), 'test')
})

test('git worktrees: read-only by default, commits with --git-write, main repo hooks stay read-only', { timeout: 180e3, skip }, () => {
  const wt = path.join(home, 'code/proj-wt')
  assert.equal(sh(proj, 'worktree', 'add', '-q', wt).status, 0)
  fs.writeFileSync(path.join(wt, 'b.txt'), 'y')
  assert.notEqual(hz(['sh', '-c', 'git add b.txt && git commit -qm wt'], wt).status, 0)
  const c = hz(['--git-write', 'sh', '-c', 'git add b.txt && git commit -qm wt && echo ok'], wt)
  assert.equal(c.stdout.trim(), 'ok', c.stderr)
  for (const flags of [[], ['--git-write']]) {
    const h = hz([...flags, 'sh', '-c', `echo x > "$(git rev-parse --git-common-dir)/hooks/post-checkout"`], wt)
    assert.notEqual(h.status, 0, `hook write must fail with ${flags}`)
  }
  assert.equal(fs.existsSync(path.join(proj, '.git/hooks/post-checkout')), false)
})

test('projects are isolated from each other', { timeout: 180e3, skip }, () => {
  sh(other, 'init', '-q')
  hz(['sh', '-c', 'echo planted > "$HOME/.planted"'])
  const r = hz(['sh', '-c', 'cat "$HOME/.planted" 2>/dev/null || echo clean'], other)
  assert.equal(r.stdout.trim(), 'clean')
})

test('the project stays clean: hazbox adds no files', { timeout: 180e3, skip }, () => {
  const before = fs.readdirSync(proj).sort()
  hz(['true'])
  assert.deepEqual(fs.readdirSync(proj).sort(), before)
})

test('toolchains are read-only inside', { timeout: 180e3, skip }, () => {
  const nodeBin = path.dirname(process.execPath)
  hz(['sh', '-c', `touch "${nodeBin}/hazbox-pwn"`])
  assert.equal(fs.existsSync(`${nodeBin}/hazbox-pwn`), false, 'the real toolchain folder is unchanged')
})

test('exit codes and signals pass through', { timeout: 180e3, skip }, () => {
  assert.equal(hz(['sh', '-c', 'exit 7']).status, 7)
  assert.equal(hz(['sh', '-c', 'kill -TERM $$']).status, 143)
})

test('--offline has no network; --env passes one variable', { timeout: 180e3, skip }, () => {
  const n = hz(['--offline', 'node', '-e', 'fetch("https://example.com").then(()=>console.log("net"),()=>console.log("none"))'])
  assert.equal(n.stdout.trim(), 'none')
  const e = hz(['--env', 'FAKE_API_TOKEN', 'sh', '-c', 'echo "$FAKE_API_TOKEN"; echo "${GITHUB_TOKEN:-unset}"'])
  assert.deepEqual(e.stdout.trim().split('\n'), [CANARY, 'unset'])
})

test('only real projects are boxed: home, credential dirs and system dirs are refused', { timeout: 180e3, skip }, () => {
  const bare = path.join(home, 'notes')
  fs.mkdirSync(bare, { recursive: true })
  fs.writeFileSync(path.join(bare, 'todo.txt'), 'personal notes')
  fs.mkdirSync(path.join(home, '.config/app'), { recursive: true })
  fs.writeFileSync(path.join(home, '.config/app/package.json'), '{}')
  for (const [cwd, args, msg] of [
    [home, ['true'], /doesn't look like a project/],
    [home, ['--here', 'true'], /contains your home directory/],
    [path.join(home, '.ssh'), ['--here', 'true'], /~\/\.ssh holds credentials/],
    [path.join(home, '.config/app'), ['true'], /~\/\.config holds credentials/],
    [bare, ['true'], /doesn't look like a project/],
    ['/etc', ['--here', 'true'], /system directory/],
    ['/tmp', ['--here', 'true'], /shared by every program/],
    ['/var/tmp', ['--here', 'true'], /shared by every program/],
    ...(fs.existsSync('/mnt') ? [['/mnt', ['--here', 'true'], /drives get mounted there/]] : []),
  ]) {
    const r = hz(args, cwd)
    assert.equal(r.status, 2, `${cwd} ${args}: ${r.stderr}`)
    assert.match(r.stderr, msg)
  }
  const ok = hz(['--here', 'sh', '-c', 'touch here.txt && echo ok'], bare)
  assert.equal(ok.stdout.trim(), 'ok', ok.stderr)
  assert.ok(fs.existsSync(path.join(bare, 'here.txt')))
  // An empty folder needs no --here: there's nothing in it to expose.
  const fresh = path.join(home, 'code/fresh')
  fs.mkdirSync(fresh, { recursive: true })
  const made = hz(['sh', '-c', 'touch made.txt && echo ok'], fresh)
  assert.equal(made.stdout.trim(), 'ok', made.stderr)
  // From a subfolder, the project is the repo root, not the subfolder.
  fs.mkdirSync(path.join(proj, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(proj, 'a.txt'), '')
  const sub = hz(['sh', '-c', 'ls -a .. | grep -c "^a.txt$"'], path.join(proj, 'sub'))
  assert.equal(sub.stdout.trim(), '1', sub.stderr)
  fs.rmSync(path.join(proj, 'sub'), { recursive: true })
})

test('dev servers inside are reachable from the host', { timeout: 180e3, skip }, async () => {
  const { spawn } = await import('node:child_process')
  const port = await freePort()
  const child = spawn(process.execPath, [BIN, 'node', '-e',
    `require('http').createServer((q,s)=>s.end('hello from the box')).listen(${port},'127.0.0.1')`], { cwd: proj, env, stdio: 'ignore' })
  try {
    let body = ''
    for (let i = 0; i < 50 && !body; i++) {
      try { body = await (await fetch(`http://127.0.0.1:${port}/`)).text() } catch { await new Promise(r => setTimeout(r, 100)) }
    }
    assert.equal(body, 'hello from the box')
    // Browsers and Node 20+ try ::1 and then 127.0.0.1 for "localhost";
    // Node 18's fetch tries only the first, here or anywhere else.
    if (pastaOn() && +process.versions.node.split('.')[0] >= 20) {
      const viaName = await (await fetch(`http://localhost:${port}/`)).text()
      assert.equal(viaName, 'hello from the box', 'http://localhost works too')
    }
  } finally { child.kill('SIGTERM') }
  const code = await new Promise(r => child.on('exit', (c, sig) => r(c ?? sig)))
  assert.equal(code, 143, 'hazbox reports the SIGTERM')
  let closed = false
  for (let i = 0; i < 30 && !closed; i++) {
    try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) }); await new Promise(r => setTimeout(r, 100)) } catch { closed = true }
  }
  assert.ok(closed, 'stopping hazbox stops the server inside')
  // The port closing isn't enough: under pasta it closes when pasta exits,
  // even if the server lives on inside. The server process must be gone.
  const alive = () => fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).some(p => { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(`listen(${port},`) } catch { return false } })
  for (let i = 0; i < 30 && alive(); i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(alive(), false, 'no process from the box is left running')
})

test('x: the card reports registry facts, and nothing runs without a yes', { timeout: 180e3, skip: skip || (process.env.HAZBOX_NO_NET ? 'no network' : false) }, () => {
  const j = hz(['x', '--json', 'is-number@7.0.0'])
  assert.equal(j.status, 0, j.stderr)
  const c = JSON.parse(j.stdout)
  assert.equal(c.package, 'is-number')
  assert.equal(c.version, '7.0.0')
  assert.equal(c.published, '2018-07-04')
  assert.ok(c.warnings.some(w => /no provenance/.test(w)))
  const r = hz(['x', 'is-number@7.0.0'])
  assert.equal(r.status, 2)
  assert.match(r.stderr, /add -y/)
})

test('home toolchains: usable and read-only, their secrets stay hidden', { timeout: 180e3, skip }, () => {
  const r = hz(['sh', '-c', 'fake-tool; touch "$HOME/.cargo/bin/x" 2>/dev/null && echo wrote || echo blocked; cat "$HOME/.cargo/credentials.toml" 2>/dev/null || echo hidden'], proj,
    { PATH: `${home}/.cargo/bin:${process.env.PATH}` })
  assert.deepEqual(r.stdout.trim().split('\n'), ['tool-ran', 'blocked', 'hidden'], r.stderr)
})

test('claude: the CLI runs inside, cannot be replaced, and its real config and login stay hidden', { timeout: 180e3, skip }, () => {
  const versions = `${home}/.local/share/claude/versions`
  fs.mkdirSync(versions, { recursive: true })
  fs.mkdirSync(`${home}/.local/bin`, { recursive: true })
  fs.writeFileSync(`${versions}/9.9.9`, '#!/bin/sh\necho claude-ran\n', { mode: 0o755 })
  fs.rmSync(`${home}/.local/bin/claude`, { force: true })
  fs.symlinkSync(`${versions}/9.9.9`, `${home}/.local/bin/claude`)
  fs.mkdirSync(`${home}/.claude`, { recursive: true })
  fs.writeFileSync(`${home}/.claude/.credentials.json`, CANARY)
  fs.writeFileSync(`${home}/.claude.json`, CANARY)
  const r = hz(['sh', '-c', `claude; echo x > "${versions}/9.9.9" 2>/dev/null && echo replaced || echo blocked; touch "${versions}/10.0.0" 2>/dev/null && echo added || echo blocked; cat ~/.claude/.credentials.json ~/.claude.json 2>/dev/null || echo hidden`],
    proj, { PATH: `${home}/.local/bin:${process.env.PATH}` })
  assert.deepEqual(r.stdout.trim().split('\n'), ['claude-ran', 'blocked', 'blocked', 'hidden'], r.stderr)
  assert.equal(fs.readFileSync(`${versions}/9.9.9`, 'utf8'), '#!/bin/sh\necho claude-ran\n')
})

test('pnpm can write its store even though its home is read-only', { timeout: 180e3, skip }, () => {
  const pnpmHome = `${home}/.local/share/pnpm`
  fs.mkdirSync(pnpmHome, { recursive: true })
  const r = hz(['sh', '-c', `mkdir -p "${pnpmHome}/store/v10" && touch "${pnpmHome}/store/v10/ok" && echo store-ok; touch "${pnpmHome}/pwn" 2>/dev/null && echo home-writable || echo home-ro`])
  assert.deepEqual(r.stdout.trim().split('\n'), ['store-ok', 'home-ro'], r.stderr)
  assert.equal(fs.existsSync(`${pnpmHome}/store/v10/ok`), false, 'store writes must not reach the host store')
})

// Daemons listen on unix sockets under /run, /tmp, /var/tmp and /dev/shm. A
// read-only mount doesn't stop connect(), so they must be absent inside.
test('host sockets are unreachable inside, with and without --offline', { timeout: 180e3, skip }, async () => {
  const uid = os.userInfo().uid
  const spots = [os.tmpdir(), '/var/tmp', '/dev/shm', `/run/user/${uid}`].filter(d => { try { fs.accessSync(d, fs.constants.W_OK); return true } catch { return false } })
  const socks = spots.map(d => path.join(d, `hazbox-test-${process.pid}.sock`))
  for (const p of socks) { try { fs.unlinkSync(p) } catch {} ; await listen(p) }
  if (fs.existsSync('/run/dbus/system_bus_socket')) socks.push('/run/dbus/system_bus_socket')
  if (fs.existsSync('/var/run/docker.sock')) socks.push('/var/run/docker.sock')
  assert.ok(socks.length >= 2, `need somewhere to plant sockets; got ${socks}`)
  const probe = `const net=require('net');const ps=${JSON.stringify(socks)};let n=ps.length;const out=[];for(const p of ps){const s=net.connect(p);const d=v=>{s.destroy();out.push(p+'='+v);if(!--n)console.log(out.sort().join(' '))};s.on('connect',()=>d('open'));s.on('error',()=>d('closed'))}`
  // Same probe outside: the sockets really answer.
  const host = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8' })
  for (const p of socks.filter(p => p.includes('hazbox-test'))) assert.match(host.stdout, new RegExp(`${p}=open`), host.stdout)
  for (const flags of [[], ['--offline']]) {
    const r = hz([...flags, 'node', '-e', probe])
    assert.doesNotMatch(r.stdout, /=open/, `${flags}: ${r.stdout} ${r.stderr}`)
    assert.equal(r.stdout.trim().split(' ').length, socks.length, r.stderr)
  }
  for (const p of socks.filter(p => p.includes('hazbox-test'))) try { fs.unlinkSync(p) } catch {}
})

test('--offline also cuts localhost and abstract sockets', { timeout: 180e3, skip }, async () => {
  const port = await freePort()
  await listen(port)
  const abs = `\0hazbox-test-${process.pid}`
  await listen(abs)
  const probe = `const net=require('net');let n=2;const out={};for(const [k,a] of [['tcp',[${port},'127.0.0.1']],['abstract',[${JSON.stringify(abs)}]]]){const s=net.connect(...a);const d=v=>{s.destroy();out[k]=v;if(!--n)console.log(JSON.stringify(out))};s.on('connect',()=>d('open'));s.on('error',()=>d('closed'))}`
  const plain = JSON.parse(hz(['node', '-e', probe]).stdout)
  if (pastaOn()) {
    assert.deepEqual(plain, { tcp: 'closed', abstract: 'closed' }, 'with pasta, your localhost and abstract sockets are out of reach')
    const allowed = JSON.parse(hz(['--localhost', String(port), 'node', '-e', probe]).stdout)
    assert.deepEqual(allowed, { tcp: 'open', abstract: 'closed' }, '--localhost PORT lets that one port through')
  } else {
    assert.deepEqual(plain, { tcp: 'open', abstract: 'open' }, 'without pasta these are reachable (documented limit)')
  }
  const off = JSON.parse(hz(['--offline', 'node', '-e', probe]).stdout)
  assert.deepEqual(off, { tcp: 'closed', abstract: 'closed' })
})

test('pasta, --open-net: the internet works, your localhost and this machine\'s other addresses do not', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : false) }, async () => {
  hz(['true'])
  const info = JSON.parse(fs.readFileSync(path.join(home, '.local/share/hazbox/bwrap.json'), 'utf8'))
  assert.ok(pastaOn(), `pasta is installed, so hazbox must use it. It said: ${info.pastaError} (features ${JSON.stringify(info.pastaFeat)})`)
  const port = await freePort()
  await new Promise(r => { const s = net.createServer(c => { c.on('error', () => {}); c.end() }).listen(port, '0.0.0.0', () => { servers.push(s); r() }) })
  const addrs = Object.values(os.networkInterfaces()).flat().filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address)
  const targets = ['127.0.0.1', ...addrs]
  const probe = `const net=require('net');const out={};let n=${targets.length};for(const h of ${JSON.stringify(targets)}){const s=net.connect(${port},h);const d=v=>{if(h in out)return;s.destroy();out[h]=v;if(!--n)console.log(JSON.stringify(out))};s.on('connect',()=>d('open'));s.on('error',()=>d('closed'));setTimeout(()=>d('closed'),3000)}`
  const r = hz(['--open-net', 'node', '-e', probe])
  const out = JSON.parse(r.stdout)
  for (const h of targets) assert.equal(out[h], 'closed', `${h}:${port} must be unreachable: ${r.stdout}`)
  if (!process.env.HAZBOX_NO_NET) {
    const web = hz(['--open-net', 'node', '-e', "fetch('https://registry.npmjs.org/is-number',{method:'HEAD'}).then(r=>console.log(r.status),e=>console.log('fail',e.cause?.code))"])
    assert.equal(web.stdout.trim(), '200', web.stderr)
  }
})

test('network: only allowed domains, through the proxy; nothing gets around it', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : process.env.HAZBOX_NO_NET ? 'no network' : !fs.existsSync('/usr/bin/curl') ? 'needs curl' : false) }, () => {
  const code = (...a) => hz([...a.slice(0, -1), 'curl', '-sS', '-m', '15', '-o', '/dev/null', '-w', '%{http_code}', a.at(-1)])
  const ok = code('https://registry.npmjs.org/is-number')
  assert.equal(ok.stdout, '200', ok.stderr)
  const no = code('https://example.com')
  assert.notEqual(no.stdout, '200')
  assert.match(no.stderr, /blocked a connection to example\.com:443[^]*hazbox --allow example\.com /)
  // Around the proxy: by name, by address, and to a name that resolves here.
  const direct = hz(['sh', '-c', "curl -sS -m 5 --noproxy '*' -o /dev/null https://registry.npmjs.org; echo rc=$?"])
  assert.match(direct.stdout, /rc=[1-9]/)
  const ip = hz(['node', '-e', "const s=require('net').connect(443,'1.1.1.1');s.on('connect',()=>console.log('OPEN'));s.on('error',e=>console.log('closed',e.code));setTimeout(()=>{console.log('timeout');process.exit()},4000)"])
  assert.doesNotMatch(ip.stdout, /OPEN/)
  // --noproxy '': through the proxy even for localhost (curl skips it there by default).
  const local = hz(['--allow', 'localhost', 'curl', '-sS', '-m', '5', '--noproxy', '', 'http://localhost/'])
  assert.match(local.stderr, /public address/)
  // A tunnel opened for an allowed site, then used to ask for another one.
  const front = hz(['curl', '-sS', '-m', '15', '-o', '/dev/null', '-w', '%{http_code}', '--connect-to', 'www.cloudflare.com:443:registry.npmjs.org:443', 'https://www.cloudflare.com/'])
  assert.equal(front.stdout, '000', front.stderr)
  assert.match(front.stderr, /registry\.npmjs\.org:443: it asked for www\.cloudflare\.com instead/)
  assert.equal(code('--allow', 'example.com', 'https://example.com').stdout, '200')
  assert.equal(code('--open-net', 'https://example.com').stdout, '200')
})

test('/etc/shadow and /etc/gshadow are hidden even if the host leaves them readable', { timeout: 180e3, skip }, () => {
  const files = ['/etc/shadow', '/etc/gshadow'].filter(f => fs.existsSync(f))
  assert.ok(files.length, 'no shadow files on this host')
  const r = hz(['sh', '-c', files.map(f => `[ -c ${f} ] && echo devnull || echo real`).join('; ')])
  assert.deepEqual(r.stdout.trim().split('\n'), files.map(() => 'devnull'), r.stderr)
})

test('check: X11 counts as exposed only if it lets clients in without a cookie, or the cookie is readable', { timeout: 180e3, skip }, async () => {
  const addr = '\0/tmp/.X11-unix/X2'
  const busy = await new Promise(r => { const s = net.connect(addr); s.on('connect', () => { s.destroy(); r(true) }); s.on('error', () => r(false)) })
  if (busy) return
  let reply = 1
  const srv = net.createServer(c => c.once('data', () => c.end(Buffer.from([reply, 0, 0, 0, 0, 0, 0, 0]))))
  await new Promise(r => srv.listen(addr, r))
  // Async: the fake server runs in this process and must keep answering.
  const { execFile } = await import('node:child_process')
  const x11 = (args = [path.join(proj, '.probe/run-check.mjs')]) => new Promise(res =>
    execFile(process.execPath, args, { cwd: proj, env }, (e, out) => { try { res(JSON.parse(out).items.find(i => i.name.startsWith('X11'))) } catch { res({ detail: `no JSON: ${out}`, exposed: null }) } }))
  try {
    assert.match((await x11()).detail, /X2 \(no cookie needed\)/)
    reply = 0
    assert.doesNotMatch((await x11()).detail, /X2/)
    fs.writeFileSync(path.join(home, '.Xauthority'), 'cookie')
    assert.match((await x11()).detail, /X2 \(cookie readable\)/)
    // Inside, the cookie is hidden and abstract sockets go with --offline.
    assert.equal((await x11([BIN, '--offline', 'node', path.join(proj, '.probe/run-check.mjs')])).exposed, false)
  } finally {
    srv.close()
    fs.rmSync(path.join(home, '.Xauthority'), { force: true })
  }
})

// Red-team round 2: code in one run rewrites git metadata so the next run
// mounts something else.
test('a planted core.worktree cannot widen the next run to a parent folder', { timeout: 180e3, skip }, () => {
  const np = path.join(home, 'code/np')
  fs.mkdirSync(np, { recursive: true })
  fs.writeFileSync(path.join(np, 'package.json'), '{}')
  if (!fs.existsSync(path.join(other, '.git'))) sh(other, 'init', '-q')
  const plant = hz(['sh', '-c', `git init -q && git config core.worktree "${path.join(home, 'code')}" && echo planted`], np)
  assert.equal(plant.stdout.trim(), 'planted', plant.stderr)
  const r = hz(['sh', '-c', `cat "${other}/secret.txt" 2>/dev/null || echo hidden; touch "${other}/.git/hooks/x" 2>/dev/null && echo hooks-writable || echo hooks-safe`], np)
  assert.deepEqual(r.stdout.trim().split('\n'), ['hidden', 'hooks-safe'], r.stderr)
  // Monorepo: a nested .git planted in a subfolder, then run from there.
  fs.mkdirSync(path.join(proj, 'packages/foo'), { recursive: true })
  hz(['sh', '-c', `cd packages/foo && git init -q && git config core.worktree "${path.join(home, 'code')}"`])
  const m = hz(['sh', '-c', `cat "${other}/secret.txt" 2>/dev/null || echo hidden; touch "${proj}/.git/hooks/x" 2>/dev/null && echo hooks-writable || echo hooks-safe`], path.join(proj, 'packages/foo'))
  assert.deepEqual(m.stdout.trim().split('\n'), ['hidden', 'hooks-safe'], m.stderr)
  fs.rmSync(path.join(proj, 'packages'), { recursive: true, force: true })
  fs.rmSync(np, { recursive: true, force: true })
})

test('a planted .git file pointing at another repo is refused; a stray commondir is refused', { timeout: 180e3, skip }, () => {
  const np = path.join(home, 'code/np2')
  fs.mkdirSync(np, { recursive: true })
  fs.writeFileSync(path.join(np, 'package.json'), '{}')
  if (!fs.existsSync(path.join(other, '.git'))) sh(other, 'init', '-q')
  hz(['sh', '-c', `echo "gitdir: ${other}/.git" > .git`], np)
  assert.ok(fs.existsSync(path.join(np, '.git')), 'the box can create .git in a non-git project')
  const r = hz(['true'], np)
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /isn't a worktree or submodule/)
  fs.rmSync(np, { recursive: true, force: true })
  fs.writeFileSync(path.join(proj, '.git/commondir'), '/tmp\n')
  try {
    const c = hz(['true'])
    assert.equal(c.status, 2, c.stderr)
    assert.match(c.stderr, /commondir/)
  } finally { fs.rmSync(path.join(proj, '.git/commondir')) }
})

test('git submodules work inside, read-only by default', { timeout: 180e3, skip }, () => {
  ensureSubmodule()
  const sub = path.join(proj, 'vendor/lib')
  sh(sub, 'config', 'user.name', 'Sub User'); sh(sub, 'config', 'user.email', 'sub@example.com')
  const r = hz(['sh', '-c', 'git status --short >/dev/null && echo status-ok; touch "$(git rev-parse --git-dir)/hooks/x" 2>/dev/null && echo hooks-writable || echo hooks-safe'], sub)
  assert.deepEqual(r.stdout.trim().split('\n'), ['status-ok', 'hooks-safe'], r.stderr)
  const w = hz(['--git-write', 'sh', '-c', 'echo m > m.txt && git add m.txt && git commit -qm m && echo committed'], sub)
  assert.equal(w.stdout.trim(), 'committed', w.stderr)
})

test('a planted .git file cannot borrow a submodule\'s git dir', { timeout: 180e3, skip }, () => {
  ensureSubmodule()
  const modules = path.join(proj, '.git/modules')
  assert.ok(fs.existsSync(path.join(modules, 'vendor/lib')), 'submodule set up')
  const fake = path.join(proj, 'fake')
  fs.mkdirSync(fake, { recursive: true })
  try {
    for (const target of ['../.git/modules', '../.git/modules/vendor/lib']) {
      fs.writeFileSync(path.join(fake, '.git'), `gitdir: ${target}\n`)
      const r = hz(['--git-write', 'sh', '-c', 'echo SHOULD-NOT-RUN'], fake)
      assert.equal(r.status, 2, `${target}: ${r.stderr}`)
      assert.match(r.stderr, /isn't a worktree or submodule of this project/)
      assert.doesNotMatch(r.stdout, /SHOULD-NOT-RUN/)
    }
  } finally { fs.rmSync(fake, { recursive: true, force: true }) }
})

test('--git-write keeps submodules\' hooks and config read-only', { timeout: 180e3, skip }, () => {
  ensureSubmodule()
  assert.ok(fs.existsSync(path.join(proj, '.git/modules/vendor/lib/hooks')))
  const r = hz(['--git-write', 'sh', '-c', `
    echo x > .git/modules/vendor/lib/hooks/pre-commit 2>/dev/null && echo hook-writable || echo hook-blocked
    git config --file .git/modules/vendor/lib/config core.fsmonitor x 2>/dev/null && echo config-writable || echo config-blocked
    echo y > sub-ok.txt && git add sub-ok.txt && git commit -qm y && echo parent-commit-ok`])
  assert.deepEqual(r.stdout.trim().split('\n'), ['hook-blocked', 'config-blocked', 'parent-commit-ok'], r.stderr)
})

test('a .git with symlinked hooks or config is refused under --git-write', { timeout: 180e3, skip }, () => {
  const p = path.join(home, 'code/linked-git')
  fs.mkdirSync(path.join(p, '.git'), { recursive: true })
  fs.writeFileSync(path.join(p, 'package.json'), '{}')
  try {
    for (const [name, target] of [['hooks', '../../..'], ['config', '../../../.ssh/id_ed25519']]) {
      for (const f of ['hooks', 'config']) fs.rmSync(path.join(p, '.git', f), { recursive: true, force: true })
      fs.symlinkSync(target, path.join(p, '.git', name))
      const r = hz(['--git-write', 'sh', '-c', 'cat ~/.ssh/id_ed25519 .git/config 2>/dev/null; echo SHOULD-NOT-RUN'], p)
      assert.equal(r.status, 2, `${name}: ${r.stderr}`)
      assert.match(r.stderr, /should be a plain/)
      assert.doesNotMatch(r.stdout, new RegExp(`${CANARY}|SHOULD-NOT-RUN`))
    }
  } finally { fs.rmSync(p, { recursive: true, force: true }) }
})

test('a symlink planted on a mount point can\'t make bwrap create files on the host (CVE-2026-87766)', { timeout: 180e3, skip }, () => {
  const target = path.join(tmp, 'cve-target')
  fs.mkdirSync(target, { recursive: true })
  fs.mkdirSync(`${home}/.claude`, { recursive: true })
  fs.writeFileSync(`${home}/.claude/CLAUDE.md`, 'rules')
  // Run 1: the box points its own ~/.claude at a host folder.
  const plant = hz(['sh', '-c', `rm -rf ~/.claude; ln -s /oldroot${target} ~/.claude && echo planted`])
  assert.equal(plant.stdout.trim(), 'planted', plant.stderr)
  // Run 2: an agent run, which mounts ~/.claude/CLAUDE.md.
  fs.writeFileSync(path.join(proj, 'claude'), '#!/bin/sh\necho agent-ran\n', { mode: 0o755 })
  try {
    const r = hz(['./claude'])
    assert.equal(r.stdout.trim(), 'agent-ran', r.stderr)
    assert.deepEqual(fs.readdirSync(target), [], 'nothing was created outside the box')
  } finally { fs.rmSync(path.join(proj, 'claude'), { force: true }) }
})

test('your keyring\'s key names aren\'t listed inside', { timeout: 180e3, skip }, () => {
  const r = hz(['sh', '-c', 'cat /proc/keys /proc/key-users | wc -c'])
  assert.equal(r.stdout.trim(), '0', r.stderr)
})

test('the session keyring and terminal injection (TIOCSTI, TIOCLINUX) are blocked', { timeout: 180e3, skip: skip || (!fs.existsSync('/usr/bin/perl') ? 'needs perl' : false) }, () => {
  const keyctl = { x64: 250, arm64: 219 }[process.arch]
  const probe = `my $r = syscall(${keyctl}, 0, -3, 0); print $r < 0 ? "keyctl:$!\\n" : "keyctl:ok\\n"; my $c = "x"; for my $cmd (0x5412, 0x100005412, 0x541c) { ioctl(STDIN, $cmd, $c); print "ioctl:$!\\n" }`
  const out = spawnSync('perl', ['-e', probe], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).stdout.trim().split('\n')
  assert.equal(out[0], 'keyctl:ok', 'control: keyctl works outside')
  assert.ok(out.slice(1).every(l => l !== 'ioctl:Operation not permitted'), `control: ${out}`)
  const r = hz(['perl', '-e', probe])
  assert.deepEqual(r.stdout.trim().split('\n'), ['keyctl:Operation not permitted', ...Array(3).fill('ioctl:Operation not permitted')], r.stderr)
})

test('uv: Pythons and tools are visible, its credential store is not', { timeout: 180e3, skip }, () => {
  for (const d of ['python/cpython-3.12', 'tools/t', 'credentials']) fs.mkdirSync(`${home}/.local/share/uv/${d}`, { recursive: true })
  fs.writeFileSync(`${home}/.local/share/uv/credentials/credentials.toml`, CANARY)
  const r = hz(['sh', '-c', 'ls "$HOME/.local/share/uv/python"; ls "$HOME/.local/share/uv/tools"; cat "$HOME/.local/share/uv/credentials/credentials.toml" 2>/dev/null || echo hidden'])
  assert.deepEqual(r.stdout.trim().split('\n'), ['cpython-3.12', 't', 'hidden'], r.stderr)
})

test('fds the caller leaves open do not reach the box', { timeout: 180e3, skip }, () => {
  const secret = path.join(tmp, 'open-file.txt')
  fs.writeFileSync(secret, CANARY)
  const r = spawnSync('bash', ['-c', `exec 142<"${secret}" 145>>"${secret}"; "${process.execPath}" "${BIN}" sh -c 'for f in /proc/$$/fd/*; do n=\${f##*/}; [ $n -gt 2 ] && echo "$n $(readlink $f)"; done; cat /proc/self/fd/142 2>/dev/null; true'`],
    { cwd: proj, env, encoding: 'utf8' })
  assert.doesNotMatch(r.stdout, new RegExp(CANARY), r.stdout)
  for (const line of r.stdout.trim().split('\n').filter(Boolean)) {
    const [n, target] = line.split(' ')
    if (n === '142' || n === '145') assert.equal(target, '/dev/null', line)
    else assert.match(target, /^pipe:/, `only the shell's own pipe may be open: ${line}`)
  }
})

const bwrapVersion = (() => { try { return spawnSync('bwrap', ['--version'], { encoding: 'utf8' }).stdout.match(/(\d+)\.(\d+)/) } catch { return null } })()
const hasOverlay = bwrapVersion && (+bwrapVersion[1] > 0 || +bwrapVersion[2] >= 10)

test('npm cache: the box reads your cache, its writes stay in a per-project layer', { timeout: 180e3, skip: skip || (!hasOverlay ? 'needs bwrap 0.10+' : false) }, () => {
  const cache = path.join(home, '.npm/_cacache')
  fs.mkdirSync(path.join(cache, 'index-v5'), { recursive: true })
  fs.writeFileSync(path.join(cache, 'index-v5/entry'), 'warm')
  fs.mkdirSync(path.join(home, '.npm/_logs'), { recursive: true })
  fs.writeFileSync(path.join(home, '.npm/_logs/debug.log'), CANARY)
  fs.rmSync(path.join(home, '.local/share/hazbox/bwrap.json'), { force: true })
  const r = hz(['sh', '-c', 'cat ~/.npm/_cacache/index-v5/entry; echo; echo mine > ~/.npm/_cacache/index-v5/from-proj; echo x >> ~/.npm/_cacache/index-v5/entry; cat ~/.npm/_logs/debug.log 2>/dev/null || echo no-logs'])
  assert.deepEqual(r.stdout.trim().split('\n'), ['warm', 'no-logs'], r.stderr)
  assert.equal(fs.readFileSync(path.join(cache, 'index-v5/entry'), 'utf8'), 'warm', 'host cache must not change')
  assert.equal(fs.existsSync(path.join(cache, 'index-v5/from-proj')), false)
  if (!fs.existsSync(path.join(other, '.git'))) sh(other, 'init', '-q')
  const o = hz(['sh', '-c', 'cat ~/.npm/_cacache/index-v5/from-proj 2>/dev/null || echo not-shared; cat ~/.npm/_cacache/index-v5/entry'], other)
  assert.deepEqual(o.stdout.trim().split('\n'), ['not-shared', 'warm'], o.stderr)
  const again = hz(['cat', `${home}/.npm/_cacache/index-v5/from-proj`])
  assert.equal(again.stdout.trim(), 'mine', 'the project keeps its own layer between runs')
})

test('pnpm store: the box reads your store, its writes stay in a per-project layer', { timeout: 180e3, skip: skip || (!hasOverlay ? 'needs bwrap 0.10+' : false) }, () => {
  const store = path.join(home, '.local/share/pnpm/store/v10')
  fs.mkdirSync(path.join(store, 'files/00'), { recursive: true })
  fs.writeFileSync(path.join(store, 'files/00/pkg'), 'warm')
  const r = hz(['sh', '-c', `cat "${store}/files/00/pkg"; echo; echo mine > "${store}/files/00/from-proj"; echo x >> "${store}/files/00/pkg"; echo done`])
  assert.deepEqual(r.stdout.trim().split('\n'), ['warm', 'done'], r.stderr)
  assert.equal(fs.readFileSync(path.join(store, 'files/00/pkg'), 'utf8'), 'warm', 'host store must not change')
  assert.equal(fs.existsSync(path.join(store, 'files/00/from-proj')), false)
  if (!fs.existsSync(path.join(other, '.git'))) sh(other, 'init', '-q')
  const o = hz(['sh', '-c', `cat "${store}/files/00/from-proj" 2>/dev/null || echo not-shared; cat "${store}/files/00/pkg"`], other)
  assert.deepEqual(o.stdout.trim().split('\n'), ['not-shared', 'warm'], o.stderr)
  const again = hz(['cat', `${store}/files/00/from-proj`])
  assert.equal(again.stdout.trim(), 'mine', 'the project keeps its own layer between runs')
})

test('npm cache: without a working overlay, hazbox runs without it', { timeout: 180e3, skip: skip || (!hasOverlay ? 'needs bwrap 0.10+' : false) }, () => {
  const cache = path.join(home, '.npm/_cacache')
  const saved = path.join(tmp, 'cacache-saved')
  fs.mkdirSync(cache, { recursive: true })
  fs.renameSync(cache, saved)
  fs.writeFileSync(cache, 'not a directory')
  const info = path.join(home, '.local/share/hazbox/bwrap.json')
  try {
    fs.rmSync(info, { force: true })
    const r = hz(['sh', '-c', 'echo ran'])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), 'ran')
    assert.equal(r.stderr, '')
    assert.equal(JSON.parse(fs.readFileSync(info, 'utf8')).overlay, false)
  } finally {
    fs.rmSync(cache, { force: true })
    fs.renameSync(saved, cache)
    fs.rmSync(info, { force: true })
  }
})

test('XDG_DATA_HOME cannot move hazbox state into the project', { timeout: 180e3, skip }, () => {
  const r = hz(['sh', '-c', 'echo ran'], proj, { XDG_DATA_HOME: path.join(proj, 'xdg') })
  assert.equal(r.stdout.trim(), 'ran', r.stderr)
  assert.equal(fs.existsSync(path.join(proj, 'xdg')), false, 'state must not land in the project')
})

test('state that overlaps the project, or a box home that is a symlink, is refused', { timeout: 180e3, skip }, () => {
  const h2 = path.join(tmp, 'home2')
  const p2 = path.join(h2, 'code/p')
  fs.mkdirSync(path.join(p2, 'share'), { recursive: true })
  fs.mkdirSync(path.join(h2, '.local'), { recursive: true })
  sh(p2, 'init', '-q')
  fs.symlinkSync(path.join(p2, 'share'), path.join(h2, '.local/share'))
  const r = hz(['sh', '-c', 'echo SHOULD-NOT-RUN'], p2, { HOME: h2 })
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /overlaps the project/)
  assert.doesNotMatch(r.stdout, /SHOULD-NOT-RUN/)

  const p3 = path.join(home, 'code/linked')
  fs.mkdirSync(p3, { recursive: true })
  sh(p3, 'init', '-q')
  const st = stateOf(p3)
  fs.mkdirSync(st, { recursive: true })
  fs.symlinkSync(home, path.join(st, 'home'))
  const r2 = hz(['sh', '-c', 'cat ~/.ssh/id_ed25519; echo SHOULD-NOT-RUN'], p3)
  assert.equal(r2.status, 2, r2.stderr)
  assert.match(r2.stderr, /not a plain directory/)
  assert.doesNotMatch(r2.stdout, new RegExp(`${CANARY}|SHOULD-NOT-RUN`))
})

test('parallel first runs all work and leave the overlay check cached', { timeout: 180e3, skip }, async () => {
  const info = path.join(home, '.local/share/hazbox/bwrap.json')
  fs.mkdirSync(path.join(home, '.npm/_cacache'), { recursive: true })
  for (let round = 0; round < 4; round++) {
    fs.rmSync(info, { force: true })
    const rs = await Promise.all(Array.from({ length: 8 }, () => hzAsync(['true'])))
    for (const r of rs) assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(fs.readFileSync(info, 'utf8')).overlay, !!hasOverlay, `round ${round}`)
  }
  assert.deepEqual(fs.readdirSync(path.join(home, '.local/share/hazbox')).filter(f => /probe|\.json\./.test(f)), [], 'no probe or temp files left')
})

test('two runs of one project at once never share a cache layer', { timeout: 180e3, skip: skip || (!hasOverlay ? 'needs bwrap 0.10+' : false) }, async () => {
  const cache = path.join(home, '.npm/_cacache')
  fs.mkdirSync(cache, { recursive: true })
  const st = stateOf(proj)
  const lock = path.join(st, 'layers.lock')
  const a = hzAsync(['sh', '-c', 'echo a > ~/.npm/_cacache/from-a; sleep 4'])
  const until = Date.now() + 20e3
  while (!fs.existsSync(lock) && Date.now() < until) await new Promise(r => setTimeout(r, 50))
  assert.ok(fs.existsSync(lock), 'the first run holds the layers')
  const b = hz(['sh', '-c', 'echo b > ~/.npm/_cacache/from-b; cat ~/.npm/_cacache/from-a 2>/dev/null || echo not-shared'])
  assert.equal(b.stdout.trim(), 'not-shared', b.stderr)
  assert.equal((await a).status, 0)
  assert.equal(fs.readFileSync(path.join(st, 'npm-cache/upper/from-a'), 'utf8'), 'a\n')
  assert.equal(fs.existsSync(path.join(st, 'npm-cache/upper/from-b')), false)
  assert.equal(fs.existsSync(lock), false, 'lock released')
  assert.deepEqual(fs.existsSync(path.join(st, 'runs')) ? fs.readdirSync(path.join(st, 'runs')) : [], [], 'throwaway layers removed')
})

test('git explains a read-only .git instead of failing bare', { timeout: 180e3, skip }, () => {
  fs.writeFileSync(path.join(proj, 'hint.txt'), 'x')
  try {
    const r = hz(['sh', '-c', 'git add hint.txt; echo "rc=$?"; git status --short hint.txt'])
    assert.match(r.stderr, /hazbox: \.git is read-only in the box.*--git-write/, r.stderr)
    assert.match(r.stdout, /rc=128/, 'the exit code is git\'s own')
    assert.match(r.stdout, /\?\? hint\.txt/, 'read-only git commands are untouched')
    const w = hz(['--git-write', 'sh', '-c', 'git add hint.txt && git reset -q hint.txt && echo added'])
    assert.equal(w.stdout.trim(), 'added', w.stderr)
    assert.doesNotMatch(w.stderr, /read-only in the box/)
  } finally { fs.rmSync(path.join(proj, 'hint.txt'), { force: true }) }
})

test('agents get your instructions and skills read-only, never your login or settings', { timeout: 180e3, skip }, () => {
  fs.mkdirSync(`${home}/.claude/skills/demo`, { recursive: true })
  fs.writeFileSync(`${home}/.claude/CLAUDE.md`, 'be terse')
  fs.writeFileSync(`${home}/.claude/skills/demo/SKILL.md`, 'demo skill')
  fs.writeFileSync(`${home}/.claude/settings.json`, CANARY)
  fs.writeFileSync(`${home}/.claude/.credentials.json`, CANARY)
  const bin = path.join(tmp, 'agentbin')
  fs.mkdirSync(bin, { recursive: true })
  // A stand-in named claude, run by path so hazbox sees the agent's name.
  fs.writeFileSync(path.join(proj, 'claude'), `#!/bin/sh
cat ~/.claude/CLAUDE.md; echo; cat ~/.claude/skills/demo/SKILL.md; echo
cat ~/.claude/settings.json ~/.claude/.credentials.json 2>/dev/null || echo hidden
echo x >> ~/.claude/CLAUDE.md 2>/dev/null && echo wrote || echo read-only
`, { mode: 0o755 })
  try {
    const r = hz(['./claude'])
    assert.deepEqual(r.stdout.trim().split('\n'), ['be terse', 'demo skill', 'hidden', 'read-only'], r.stderr)
    // Other commands don't get them (an empty mount point may remain).
    const other = hz(['sh', '-c', 'cat ~/.claude/CLAUDE.md ~/.claude/skills/demo/SKILL.md 2>/dev/null; echo end'])
    assert.equal(other.stdout.trim(), 'end')
    fs.mkdirSync(`${home}/.codex`, { recursive: true })
    fs.writeFileSync(`${home}/.codex/AGENTS.md`, 'codex rules')
    fs.writeFileSync(`${home}/.codex/auth.json`, CANARY)
    fs.writeFileSync(path.join(proj, 'codex'), '#!/bin/sh\ncat ~/.codex/AGENTS.md; echo; cat ~/.codex/auth.json 2>/dev/null || echo hidden\n', { mode: 0o755 })
    const c = hz(['./codex'])
    assert.deepEqual(c.stdout.trim().split('\n'), ['codex rules', 'hidden'], c.stderr)
  } finally { for (const f of ['claude', 'codex']) fs.rmSync(path.join(proj, f), { force: true }) }
})

test('without a working pasta, hazbox says once that localhost is reachable', { timeout: 180e3, skip }, () => {
  const info = path.join(home, '.local/share/hazbox/bwrap.json')
  const flag = path.join(home, '.local/share/hazbox/noticed-no-passt')
  hz(['true'])
  const saved = fs.readFileSync(info, 'utf8')
  try {
    fs.writeFileSync(info, JSON.stringify({ ...JSON.parse(saved), pasta: false, pastaError: '' }))
    fs.rmSync(flag, { force: true })
    const first = hz(['true'])
    assert.match(first.stderr, /can reach services listening on your localhost.*\n.*apt install passt/)
    const second = hz(['true'])
    assert.doesNotMatch(second.stderr, /can reach services listening on your localhost/, 'the localhost notice shows once')
    // That the allowlist isn't enforced is said on every run.
    assert.match(second.stderr, /can't be limited to the allowed sites/)
    assert.match(hz(['--open-net', 'true']).stderr, /^$/)
  } finally { fs.writeFileSync(info, saved) }
})

test('a pasta failure is not kept: the next run checks again, and warns while it fails', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : false) }, () => {
  const info = path.join(home, '.local/share/hazbox/bwrap.json')
  hz(['true'])
  const saved = JSON.parse(fs.readFileSync(info, 'utf8'))
  assert.equal(saved.pasta, true, 'pasta works on this machine')
  fs.writeFileSync(info, JSON.stringify({ ...saved, pasta: false, pastaError: 'a one-off failure' }))
  const r = hz(['node', '-e', "require('net').connect(1,'127.0.0.1').on('error',e=>console.log(e.code))"])
  assert.equal(JSON.parse(fs.readFileSync(info, 'utf8')).pasta, true, 'the next run checked again and recovered')
  assert.equal(r.stderr, '', 'no warning once pasta works again')
})

test('--env values are never in a command line (other users can read those)', { timeout: 180e3, skip }, async () => {
  const child = spawn(process.execPath, [BIN, '--env', 'FAKE_API_TOKEN', 'sh', '-c', 'echo "$FAKE_API_TOKEN" > /dev/null; sleep 3'], { cwd: proj, env, stdio: 'ignore' })
  try {
    await new Promise(r => setTimeout(r, 1500))
    const leaks = fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).filter(p => { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(CANARY) } catch { return false } })
    assert.deepEqual(leaks, [], 'no process has the --env value in its arguments')
    const inside = hz(['--env', 'FAKE_API_TOKEN', 'sh', '-c', 'echo "$FAKE_API_TOKEN"'])
    assert.equal(inside.stdout.trim(), CANARY, 'and the command still gets it')
  } finally { await new Promise(r => child.on('exit', r)) }
})

test('pasta: the box dies with hazbox, even if hazbox is killed or the command ignores SIGTERM', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : false) }, async () => {
  const marker = String(400 + Math.floor(Math.random() * 500))
  const alive = () => fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).some(p => { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8') === `sleep\0${marker}\0` } catch { return false } })
  const until = async (cond, ms) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 100)); return cond() }
  // hazbox killed outright: nothing of the box may stay behind.
  const a = spawn(process.execPath, [BIN, 'sleep', marker], { cwd: proj, env, stdio: 'ignore' })
  assert.ok(await until(alive, 10e3), 'box started')
  a.kill('SIGKILL')
  assert.ok(await until(() => !alive(), 5e3), 'box gone after hazbox was SIGKILLed')
  // A command that ignores SIGTERM: hazbox escalates.
  const b = spawn(process.execPath, [BIN, 'sh', '-c', `trap '' TERM HUP; sleep ${marker}`], { cwd: proj, env, stdio: 'ignore' })
  assert.ok(await until(alive, 10e3), 'box started')
  b.kill('SIGTERM')
  const code = await Promise.race([new Promise(r => b.on('exit', (c, sig) => r(c ?? sig))), new Promise(r => setTimeout(() => r('still running after 15 s'), 15e3))])
  if (code === 'still running after 15 s') { b.kill('SIGKILL'); await until(() => !alive(), 5e3) }
  assert.equal(code, 137, 'hazbox had to kill the box')
  assert.ok(await until(() => !alive(), 3e3), 'box gone after escalation')
})

test('pasta: containers and other subnets on this machine\'s bridges are unreachable', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : false) }, () => {
  const ip = ['/usr/sbin/ip', '/sbin/ip', '/usr/bin/ip', '/bin/ip'].find(p => fs.existsSync(p))
  const def = fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1).map(l => l.trim().split(/\s+/)).find(f => f[1] === '00000000')?.[0]
  const others = spawnSync(ip, ['-4', '-o', 'addr', 'show'], { encoding: 'utf8' }).stdout.split('\n')
    .map(l => l.match(/^\d+:\s+(\S+)\s+inet\s+(\d+)\.(\d+)\.(\d+)\.\d+\/(\d+)/)).filter(m => m && m[1] !== 'lo' && m[1] !== def && +m[5] <= 24)
  if (!others.length) return  // no bridges or VPNs here
  // A neighbour address on each such subnet, like a container's.
  const targets = others.map(m => `${m[2]}.${m[3]}.${m[4]}.${m[5] === '24' ? 250 : 77}`)
  const probe = `const net=require('net');const out={};let n=${targets.length};for(const h of ${JSON.stringify(targets)}){const s=net.connect(80,h);const d=v=>{if(h in out)return;s.destroy();out[h]=v;if(!--n)console.log(JSON.stringify(out))};s.on('connect',()=>d('open'));s.on('error',e=>d(e.code));setTimeout(()=>d('timeout'),3000)}`
  // --open-net: each bridge subnet gets an unreachable route.
  const r = hz(['--open-net', 'node', '-e', probe])
  for (const [h, v] of Object.entries(JSON.parse(r.stdout))) assert.equal(v, 'EHOSTUNREACH', `${h} must be routed nowhere: ${r.stdout}`)
  // By default the box has no routes at all.
  const d = hz(['node', '-e', probe])
  for (const [h, v] of Object.entries(JSON.parse(d.stdout))) assert.match(v, /^E(HOST|NET)UNREACH$/, `${h} must be unreachable: ${d.stdout}`)
})

test('npm does not announce updates in a fresh box home; mounted drives are hidden', { timeout: 180e3, skip }, () => {
  const r = hz(['sh', '-c', 'echo "$NPM_CONFIG_UPDATE_NOTIFIER"; for d in /media /mnt; do [ -d $d ] && ls -A $d | wc -l; done'])
  const [notifier, ...counts] = r.stdout.trim().split('\n')
  assert.equal(notifier, 'false', r.stderr)
  for (const c of counts) assert.equal(c.trim(), '0', '/media and /mnt look empty inside')
})

test('prune removes the box state of projects that are gone, and keeps the rest', { timeout: 180e3, skip }, () => {
  assert.equal(hz(['true']).status, 0, 'proj has box state')
  const gone = path.join(home, 'code/gone')
  fs.mkdirSync(gone, { recursive: true })
  sh(gone, 'init', '-q')
  assert.equal(hz(['true'], gone).status, 0)
  const goneState = stateOf(gone)
  assert.equal(fs.readFileSync(path.join(goneState, 'project'), 'utf8'), fs.realpathSync(gone))
  fs.rmSync(gone, { recursive: true })
  const r = hz(['prune'], proj)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^removed .*\/code\/gone$/m)
  assert.equal(fs.existsSync(goneState), false)
  assert.equal(fs.existsSync(stateOf(proj)), true, 'live projects are kept')
  // A box can leave unreadable folders in its home; prune still removes it.
  const trap = path.join(home, 'code/trap')
  fs.mkdirSync(trap, { recursive: true })
  sh(trap, 'init', '-q')
  assert.equal(hz(['sh', '-c', 'mkdir -p ~/t/inner && touch ~/t/inner/f && chmod 000 ~/t/inner'], trap).status, 0)
  const trapState = stateOf(trap)
  fs.rmSync(trap, { recursive: true })
  const r2 = hz(['prune'], proj)
  assert.equal(r2.status, 0, r2.stderr)
  assert.equal(fs.existsSync(trapState), false)
})

test('registry text can\'t move the cursor in hazbox x', { timeout: 30e3 }, async () => {
  const { clean } = await import('../src/x.mjs')
  assert.deepEqual(clean({ deprecated: 'x\x1b[8A\x1b[J', tags: ['a\x07b'], n: 3 }), { deprecated: 'x [8A [J', tags: ['a b'], n: 3 })
  assert.equal(clean('pub\u202eevil\u202c a\u2066b\u2069 pa\u200bcket'), 'pub evil  a b  pa cket', 'bidi and zero-width characters too')
})

test('check finds every service listening on localhost, not just common ports', { timeout: 180e3, skip }, async () => {
  const port = await freePort()
  await new Promise(r => { const s = net.createServer(c => { c.on('error', () => {}); c.end() }).listen(port, '127.0.0.1', () => { servers.push(s); r() }) })
  const { execFile } = await import('node:child_process')
  const out = await new Promise(res => execFile(process.execPath, [path.join(proj, '.probe/run-check.mjs')], { cwd: proj, env }, (e, o) => res(o)))
  const item = JSON.parse(out).items.find(i => i.name.startsWith('services listening on localhost'))
  assert.equal(item.exposed, true)
  assert.match(item.detail, new RegExp(`\\b${port}\\b`))
})

test('a box doesn\'t start while a box for a folder containing its project is running', { timeout: 180e3, skip }, async () => {
  const outer = path.join(home, 'code/outer')
  const inner = path.join(outer, 'inner')
  fs.mkdirSync(inner, { recursive: true })
  sh(outer, 'init', '-q'); sh(inner, 'init', '-q')
  const a = spawn(process.execPath, [BIN, 'sleep', '4'], { cwd: outer, env, stdio: 'ignore' })
  try {
    await new Promise(r => setTimeout(r, 1500))
    const r = hz(['sh', '-c', 'echo SHOULD-NOT-RUN'], inner)
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /is running, and code there can change this project/)
    assert.doesNotMatch(r.stdout, /SHOULD-NOT-RUN/)
  } finally { await new Promise(r => a.on('exit', r)) }
  const after = hz(['sh', '-c', 'echo ran'], inner)
  assert.equal(after.stdout.trim(), 'ran', 'once the outer box is gone, the inner one starts')
})

test('a .git swapped for a symlink while the box starts never exposes what it points at', { timeout: 180e3, skip }, async () => {
  const h = path.join(tmp, 'racehome')
  const nested = path.join(h, 'mono/nested')
  fs.mkdirSync(path.join(h, '.ssh'), { recursive: true })
  fs.writeFileSync(path.join(h, '.ssh/id_canary'), CANARY)
  fs.mkdirSync(nested, { recursive: true })
  sh(path.join(h, 'mono'), 'init', '-q'); sh(nested, 'init', '-q')
  const run = args => spawnSync(process.execPath, [BIN, ...args], { cwd: nested, env: { ...env, HOME: h }, encoding: 'utf8', timeout: 30000 })
  run(['--offline', 'sh', '-c', 'mkdir -p ~/.ssh'])
  // Swaps nested/.git and a symlink to ~/.ssh back and forth, as code in a
  // box of mono could. (Run here on the host, so only the in-box check
  // stands between it and the secret.)
  const flip = spawn(process.execPath, ['-e', `
    const fs = require('fs'), g = ${JSON.stringify(path.join(nested, '.git'))}
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    process.on('SIGTERM', () => { try { if (fs.existsSync(g + '-real')) { fs.rmSync(g, { recursive: true, force: true }); fs.renameSync(g + '-real', g) } } catch {}; process.exit(0) })
    ;(async () => { for (;;) { try { fs.renameSync(g, g + '-real'); fs.symlinkSync('../../.ssh', g); await sleep(8); fs.unlinkSync(g); fs.renameSync(g + '-real', g); await sleep(12) } catch {
      // A box starting right now can leave an empty .git where the real one
      // goes. Put the real one back, and always pause: without a pause this
      // loop would never see SIGTERM.
      try { if (fs.existsSync(g + '-real')) { fs.rmSync(g, { recursive: true, force: true }); fs.renameSync(g + '-real', g) } } catch {}
      await sleep(5)
    } } })()`], { stdio: 'ignore' })
  let leaks = 0
  try {
    for (let i = 0; i < 40; i++) if (run(['--offline', 'sh', '-c', 'cat ~/.ssh/id_canary 2>/dev/null']).stdout.includes(CANARY)) leaks++
  } finally { flip.kill('SIGTERM'); await new Promise(r => flip.on('exit', r)) }
  assert.equal(leaks, 0, `the secret leaked in ${leaks} of 40 runs`)
})

test('--git-write keeps config.worktree and other worktrees\' git dirs read-only', { timeout: 180e3, skip }, () => {
  const wt = path.join(tmp, 'wt-extra')
  sh(proj, 'worktree', 'add', '-q', '--detach', wt)
  try {
    const r = hz(['--git-write', 'sh', '-c', `
      echo x >> .git/config.worktree 2>/dev/null && echo wtconfig-writable || echo wtconfig-blocked
      ls .git/worktrees >/dev/null && { touch .git/worktrees/wt-extra/x 2>/dev/null && echo worktrees-writable || echo worktrees-blocked; }`])
    assert.deepEqual(r.stdout.trim().split('\n'), ['wtconfig-blocked', 'worktrees-blocked'], r.stderr)
  } finally { sh(proj, 'worktree', 'remove', '--force', wt) }
})

test('a SIGINT that doesn\'t come from a terminal is passed on', { timeout: 180e3, skip }, async () => {
  const c = spawn(process.execPath, [BIN, 'sleep', '30'], { cwd: proj, env, stdio: 'ignore' })
  await new Promise(r => setTimeout(r, 1500))
  c.kill('SIGINT')
  const code = await Promise.race([new Promise(r => c.on('exit', (x, sig) => r(x ?? sig))), new Promise(r => setTimeout(() => r('still running'), 10e3))])
  if (code === 'still running') c.kill('SIGKILL')
  assert.equal(code, 130)
})

test('check counts common secret env names; hazbox state is private to you', { timeout: 180e3, skip }, () => {
  const r = spawnSync(process.execPath, [path.join(proj, '.probe/run-check.mjs')], { cwd: proj, env: { ...env, DATABASE_URL: 'x', AWS_ACCESS_KEY_ID: 'x', GITHUB_TOKEN: undefined, FAKE_API_TOKEN: undefined }, encoding: 'utf8' })
  const item = JSON.parse(r.stdout).items.find(i => i.name === 'secret-looking env vars')
  assert.match(item.detail, /DATABASE_URL/); assert.match(item.detail, /AWS_ACCESS_KEY_ID/)
  for (const d of [path.join(home, '.local/share/hazbox'), stateOf(proj), path.join(stateOf(proj), 'home')]) {
    assert.equal(fs.statSync(d).mode & 0o077, 0, `${d} must not be open to other users`)
  }
})

test('a node planted in the project is never run outside the box, and relative PATH entries are dropped', { timeout: 180e3, skip }, () => {
  const mark = path.join(tmp, 'planted-node-ran')
  fs.mkdirSync(path.join(proj, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(proj, 'bin/node'), `#!/bin/sh\ntouch ${mark}\necho planted\n`, { mode: 0o755 })
  try {
    const r = hz(['sh', '-c', 'echo "$PATH"'], proj, { PATH: `bin:.:${process.env.PATH}` })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(fs.existsSync(mark), false, 'the planted node ran outside the box')
    assert.doesNotMatch(`:${r.stdout.trim()}:`, /:(bin|\.):/)
  } finally { fs.rmSync(path.join(proj, 'bin'), { recursive: true, force: true }); fs.rmSync(mark, { force: true }) }
})

test('a node binary loose in your home does not expose your home', { timeout: 180e3, skip }, () => {
  for (const dir of ['bin', '.local/bin']) {
    const node = path.join(home, dir, 'node')
    fs.mkdirSync(path.dirname(node), { recursive: true })
    fs.copyFileSync(process.execPath, node)
    fs.chmodSync(node, 0o755)
    const r = spawnSync(node, [BIN, 'sh', '-c', `cat "${home}/.ssh/id_ed25519" "${home}/.npmrc" 2>&1; ls -A "${home}/.local/share" 2>&1; echo END`], { cwd: proj, env, encoding: 'utf8', timeout: 60e3 })
    fs.rmSync(node)
    assert.match(r.stdout, /END/, r.stderr)
    assert.doesNotMatch(r.stdout, new RegExp(CANARY), `with node at ~/${dir}/node`)
    assert.doesNotMatch(r.stdout, /^hazbox$/m, `~/.local/share is hidden with node at ~/${dir}/node`)
  }
})

test('check inside says what the network is: limited by default, open with --open-net', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : process.env.HAZBOX_NO_NET ? 'no network' : false) }, () => {
  const net = r => r.json.items.find(i => i.group === 'network')
  const d = checkInside()
  assert.equal(net(d).exposed, false)
  assert.equal(net(d).limited, true, JSON.stringify(net(d)))
  const o = hz(['--open-net', 'node', path.join(proj, '.probe/run-check.mjs')])
  assert.equal(net({ json: JSON.parse(o.stdout) }).exposed, true)
})

test('--offline --localhost: only that port, no internet', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : false) }, async () => {
  const s = await new Promise(r => { const x = net.createServer(c => { c.on('error', () => {}); c.end('pong') }).listen(0, '127.0.0.1', () => { servers.push(x); r(x) }) })
  const port = s.address().port
  // Connect only: hz() blocks this process, so the server here can't answer.
  const probe = (h, p) => `const s=require('net').connect(${p},'${h}');s.on('connect',()=>{console.log('OPEN');process.exit()});s.on('error',e=>{console.log('closed',e.code);process.exit()});setTimeout(()=>{console.log('timeout');process.exit()},4000)`
  assert.match(hz(['--offline', '--localhost', String(port), 'node', '-e', probe('127.0.0.1', port)]).stdout, /OPEN/)
  assert.doesNotMatch(hz(['--offline', '--localhost', String(port), 'node', '-e', probe('1.1.1.1', 443)]).stdout, /OPEN/)
  assert.match(hz(['--offline', 'node', '-e', probe('127.0.0.1', port)]).stdout, /closed|timeout/)
})

test('agent CLIs in ~/.opencode/bin run inside, read-only', { timeout: 180e3, skip }, () => {
  const bin = path.join(home, '.opencode/bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'opencode'), '#!/bin/sh\necho opencode-ran\n', { mode: 0o755 })
  const r = hz(['sh', '-c', `"${bin}/opencode"; echo x >> "${bin}/opencode" 2>/dev/null && echo WROTE`])
  assert.match(r.stdout, /opencode-ran/, r.stderr)
  assert.doesNotMatch(r.stdout, /WROTE/)
})

test('blood: ~/.blood toolchains run inside, read-only; the rest of ~/.blood stays hidden', { timeout: 180e3, skip }, () => {
  // As its installer lays it out: bin/blood -> ../default/blood, default -> toolchains/vX.
  const root = path.join(home, '.blood'), tc = path.join(root, 'toolchains/v9.9.9')
  fs.mkdirSync(tc, { recursive: true })
  fs.mkdirSync(path.join(root, 'bin'))
  fs.writeFileSync(path.join(tc, 'blood'), '#!/bin/sh\necho blood-ran\n', { mode: 0o755 })
  fs.symlinkSync('toolchains/v9.9.9', path.join(root, 'default'))
  fs.symlinkSync('../default/blood', path.join(root, 'bin/blood'))
  fs.writeFileSync(path.join(root, 'token'), CANARY)
  // A project by its package.blood alone, without git.
  const app = path.join(home, 'code/blood-app')
  fs.mkdirSync(app, { recursive: true })
  fs.writeFileSync(path.join(app, 'package.blood'), '')
  const r = hz(['sh', '-c', 'blood; cat ~/.blood/token 2>/dev/null || echo hidden; for f in bin/x default/blood toolchains/v9.9.9/blood; do (echo x >> ~/.blood/$f) 2>/dev/null && echo WROTE || echo blocked; done'],
    app, { PATH: `${root}/bin:${process.env.PATH}` })
  assert.deepEqual(r.stdout.trim().split('\n'), ['blood-ran', 'hidden', 'blocked', 'blocked', 'blocked'], r.stderr)
  assert.equal(fs.readFileSync(path.join(tc, 'blood'), 'utf8'), '#!/bin/sh\necho blood-ran\n')
})

test('prune --all keeps the state of a box that is running, with no package cache too', { timeout: 60e3, skip }, async () => {
  const h = path.join(tmp, 'prunehome'), app = path.join(h, 'app'), e = { ...env, HOME: h }
  fs.mkdirSync(app, { recursive: true })
  fs.writeFileSync(path.join(app, 'package.json'), '{}')
  const b = spawn(process.execPath, [BIN, '--offline', 'sh', '-c', 'echo up; sleep 20'], { cwd: app, env: e, stdio: ['ignore', 'pipe', 'ignore'] })
  await new Promise(r => b.stdout.once('data', r))
  const prune = () => spawnSync(process.execPath, [BIN, 'prune', '--all'], { env: e, encoding: 'utf8' }).stdout
  try { assert.match(prune(), /Freed 0 MB from 0 projects\. Kept 1 with a box running/) } finally { b.kill('SIGTERM'); await new Promise(r => b.on('exit', r)) }
  assert.match(prune(), /from 1 project\./)
})

test('a missing command says so: a typo of hazbox\'s own, or a program the box hides', { timeout: 60e3, skip }, () => {
  const typo = hz(['chekc'])
  assert.equal(typo.status, 127)
  assert.match(typo.stderr, /no command called chekc in the box[^]*Did you mean: hazbox check/)
  const bin = path.join(home, 'my-bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'mine'), '#!/bin/sh\n', { mode: 0o755 })
  const hidden = hz(['mine'], proj, { PATH: `${bin}:${process.env.PATH}` })
  assert.equal(hidden.status, 127)
  assert.match(hidden.stderr, /installed at .*my-bin\/mine, which the box hides/)
  // A command's own 127 gets no advice.
  // (Without passt, a note about the network is fine.)
  assert.doesNotMatch(hz(['sh', '-c', 'exit 127']).stderr, /no command|Did you mean|the box hides/)
})

test('a box refuses to start inside a box, and says why', { timeout: 60e3, skip }, () => {
  const r = hz(['true'], proj, { HAZBOX: '1' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /already inside a hazbox box/)
})

test('--here uses exactly this folder, even inside a bigger project', { timeout: 180e3, skip }, () => {
  const sub = path.join(proj, 'sub-here')
  fs.mkdirSync(sub, { recursive: true })
  try {
    const r = hz(['--here', 'sh', '-c', 'ls -A ..; cat ../.git/HEAD 2>&1; echo END'], sub)
    assert.match(r.stdout, /END/, r.stderr)
    assert.doesNotMatch(r.stdout, /^\.git$|ref: refs/m)
  } finally { fs.rmSync(sub, { recursive: true, force: true }) }
})

test('--events-id logs start, blocked sites and exit as JSON lines; refusals too', { timeout: 180e3, skip: skip || (process.env.HAZBOX_NO_NET ? 'no network' : !fs.existsSync('/usr/bin/curl') ? 'needs curl' : false) }, () => {
  const file = evPath('w1')
  hz(['--events-id', 'w1', 'curl', '-sS', '-m', '10', '-o', '/dev/null', 'https://example.com'])
  const ev = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(ev[0].event, 'start')
  assert.equal(ev[0].project, fs.realpathSync(proj))
  assert.ok(ev.some(e => e.event === 'blocked' && e.host === 'example.com' && e.port === 443), JSON.stringify(ev))
  assert.equal(ev.at(-1).event, 'exit')
  assert.notEqual(ev.at(-1).code, 0)
  assert.ok(ev.every(e => !isNaN(Date.parse(e.time)) && Number.isInteger(e.pid) && e.pid === ev[0].pid), JSON.stringify(ev))
  // A refusal is logged, with no start.
  fs.rmSync(file)
  assert.equal(hz(['--events-id', 'w1', 'true'], home).status, 2)
  assert.deepEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l).event), ['error'])
  fs.rmSync(file)
  assert.equal(hz(['--events-id', 'w1', '--allow-only', 'a.com', '--offline', 'true']).status, 2)
  assert.deepEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l).event), ['error'])
  // Names only, and never through a symlink.
  for (const bad of ['../x', 'a/b', '.hidden', '']) assert.equal(hz(['--events-id', bad, 'true']).status, 2, bad)
  const target = path.join(tmp, 'events-target.txt')
  fs.writeFileSync(target, 'keep')
  fs.symlinkSync(target, evPath('linked'))
  const r = hz(['--events-id', 'linked', 'true'])
  assert.equal(r.status, 2)
  assert.match(r.stderr, /symlink/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep')
})

test('--events-fd writes to the fd it is given; the box never gets that fd', { timeout: 180e3, skip }, async () => {
  const file = path.join(tmp, 'events-fd.jsonl')
  fs.rmSync(file, { force: true })
  const fd = fs.openSync(file, 'a')
  try {
    // fd 4 here: the box gets /dev/null there, so its write goes nowhere.
    const r = spawnSync(process.execPath, [BIN, '--events-fd', '4', 'sh', '-c', 'echo \'{"event":"exit","code":0,"forged":true}\' >&4; exit 3'], { cwd: proj, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'ignore', fd] })
    assert.equal(r.status, 3, r.stderr)
  } finally { fs.closeSync(fd) }
  const ev = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(ev.map(e => e.event), ['start', 'exit'])
  assert.equal(ev.at(-1).code, 3)
  assert.ok(!ev.some(e => e.forged))
  // A shell pipe (bash leaves a second copy of its write end open) is fine.
  const piped = path.join(tmp, 'events-pipe.jsonl')
  const b = spawnSync('bash', ['-c', `"$0" "$1" --events-fd 3 sh -c 'exit 4' 3> >(cat > "$2"); s=$?; sleep 0.3; exit $s`, process.execPath, BIN, piped], { cwd: proj, env, encoding: 'utf8' })
  assert.equal(b.status, 4, b.stderr)
  assert.deepEqual(fs.readFileSync(piped, 'utf8').trim().split('\n').map(l => JSON.parse(l).event), ['start', 'exit'])
  assert.equal(hz(['--events-fd', '200', 'true']).status, 2)
  assert.equal(hz(['--events-fd', '2', 'true']).status, 2)
})

test('hazbox says which folder it boxes when it is not the current one; -- x runs a command named x', { timeout: 60e3, skip }, () => {
  const sub = path.join(proj, 'sub-note')
  fs.mkdirSync(sub, { recursive: true })
  try {
    assert.match(hz(['true'], sub).stderr, new RegExp(`boxing ${fs.realpathSync(proj).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, the project this folder is in`))
    assert.doesNotMatch(hz(['true']).stderr, /boxing/)
    assert.doesNotMatch(hz(['--', 'x']).stderr, /usage: hazbox x/)
  } finally { fs.rmSync(sub, { recursive: true, force: true }) }
})
test('--allow-only replaces the default list', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : process.env.HAZBOX_NO_NET ? 'no network' : !fs.existsSync('/usr/bin/curl') ? 'needs curl' : false) }, () => {
  const code = (...a) => hz([...a.slice(0, -1), 'curl', '-sS', '-m', '15', '-o', '/dev/null', '-w', '%{http_code}', a.at(-1)]).stdout
  assert.notEqual(code('--allow-only', 'example.com', 'https://registry.npmjs.org/is-number'), '200')
  assert.equal(code('--allow-only', 'example.com', 'https://example.com'), '200')
})

test('a git dir, or a folder inside one, is never the project', { timeout: 60e3, skip }, () => {
  const bare = path.join(home, 'code/bare-repo')
  spawnSync('git', ['init', '-q', '--bare', bare])
  // (Without --here, a folder in .git finds the project above it, which is fine.)
  for (const [cwd, args] of [[path.join(proj, '.git'), ['--here']], [path.join(proj, '.git/hooks'), ['--here']], [bare, ['--here']]]) {
    const r = hz([...args, 'true'], cwd)
    assert.equal(r.status, 2, `${cwd} ${args}: ${r.stderr}`)
    assert.match(r.stderr, /a git dir, whose hooks and config git runs outside/)
  }
})

test('--offline: a server in the box is not forwarded to this machine', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : false) }, async () => {
  const free = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
  const lp = await free(), q = await free()
  const inBox = `require('net').createServer(c=>c.end('box')).listen(${q},'127.0.0.1',()=>console.log('READY'));setTimeout(()=>process.exit(),6000)`
  const reachable = async args => {
    const c = spawn(process.execPath, [BIN, ...args, 'node', '-e', inBox], { cwd: proj, env })
    let out = ''
    c.stdout.on('data', d => out += d)
    const closed = new Promise(r => c.on('close', r))
    for (let i = 0; i < 100 && !out.includes('READY'); i++) await new Promise(r => setTimeout(r, 100))
    assert.match(out, /READY/)
    // pasta picks up new listeners in the box about once a second.
    await new Promise(r => setTimeout(r, 2500))
    const ok = await new Promise(r => { const s = net.connect(q, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true) }); s.on('error', () => r(false)) })
    c.kill('SIGTERM')
    await closed
    return ok
  }
  assert.equal(await reachable(['--offline', '--localhost', String(lp)]), false)
  // Control: the default network forwards it, so the check above can see one.
  if (pastaOn()) assert.equal(await reachable([]), true)
})

test('--allow-only refuses to run where it can\'t be enforced', { timeout: 180e3, skip }, () => {
  const info = path.join(home, '.local/share/hazbox/bwrap.json')
  hz(['true'])
  const saved = fs.readFileSync(info, 'utf8')
  try {
    fs.writeFileSync(info, JSON.stringify({ ...JSON.parse(saved), pasta: false, pastaError: '' }))
    const r = hz(['--allow-only', 'example.com', 'sh', '-c', 'echo RAN'])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /--allow-only needs pasta/)
    assert.doesNotMatch(r.stdout, /RAN/)
  } finally { fs.writeFileSync(info, saved) }
})

test('--offline --localhost tells the box and the events file which ports it has', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : false) }, () => {
  const file = evPath('localhost')
  const r = hz(['--offline', '--localhost', '5999', '--events-id', 'localhost', 'node', '-e', 'console.log(process.env.HAZBOX_NET)'])
  assert.equal(r.stdout.trim(), 'localhost', r.stderr)
  const start = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0])
  assert.equal(start.network, 'localhost')
  assert.deepEqual(start.localhost.map(Number), [5999])
  assert.equal(hz(['--offline', 'node', '-e', 'console.log(process.env.HAZBOX_NET)']).stdout.trim(), 'none')
})

test('hazbox inside a box refuses even with HAZBOX unset, and the marker can\'t be removed', { timeout: 180e3, skip }, () => {
  fs.writeFileSync(path.join(proj, '.probe/nested.mjs'), "delete process.env.HAZBOX\nconst { run } = await import('./src/run.mjs')\ntry { await run(['true']); console.log('RAN') } catch (e) { console.log('REFUSED', e.message) }\n")
  const r = hz(['sh', '-c', `node ${path.join(proj, '.probe/nested.mjs')}; rm -f /run/hazbox-box 2>/dev/null && echo REMOVED; true`])
  assert.match(r.stdout, /REFUSED this is already inside a hazbox box/, r.stderr)
  assert.doesNotMatch(r.stdout, /RAN|REMOVED/)
})

test('repeated --localhost ports work; check survives a socket path of digits', { timeout: 180e3, skip: skip || (!hasPastaBin ? 'needs pasta (passt)' : false) }, () => {
  const r = hz(['--offline', '--localhost', '5998', '--localhost', '5998,5998', 'sh', '-c', 'echo RAN'])
  assert.match(r.stdout, /RAN/, r.stderr)
  const c = spawnSync(process.execPath, [BIN, 'check', '--json'], { cwd: proj, env: { ...env, DBUS_SESSION_BUS_ADDRESS: 'unix:path=99999', SSH_AUTH_SOCK: '99999' }, encoding: 'utf8' })
  assert.ok(JSON.parse(c.stdout).items.length > 0, c.stderr)
})

test('a credential folder that links into a project, or a toolchain folder, is never the project', { timeout: 60e3, skip }, () => {
  const dots = path.join(home, 'code/dots')
  fs.mkdirSync(path.join(dots, 'kube'), { recursive: true })
  fs.writeFileSync(path.join(dots, 'package.json'), '{}')
  const kube = path.join(home, '.kube')
  fs.rmSync(kube, { recursive: true, force: true })
  fs.symlinkSync(path.join(dots, 'kube'), kube)
  const oc = path.join(home, '.opencode')
  fs.mkdirSync(path.join(oc, 'bin'), { recursive: true })
  try {
    for (const [cwd, args] of [[dots, []], [path.join(dots, 'kube'), ['--here']], [oc, ['--here']]]) {
      const r = hz([...args, 'sh', '-c', 'echo RAN'], cwd)
      assert.equal(r.status, 2, `${cwd}: ${r.stderr}`)
      assert.match(r.stderr, /holds (credentials|programs you run outside)/)
      assert.doesNotMatch(r.stdout, /RAN/)
    }
  } finally { fs.rmSync(kube, { force: true }); fs.rmSync(dots, { recursive: true, force: true }) }
})

test('--events-fd refuses fds hazbox did not get from you, and read-only ones', { timeout: 120e3, skip }, () => {
  // With only stdio passed, every fd from 3 up is either closed or Node's own.
  for (let n = 3; n <= 24; n++) {
    const r = hz(['--events-fd', String(n), 'sh', '-c', 'echo RAN'])
    assert.equal(r.status, 2, `fd ${n}: ${r.status} ${r.signal ?? ''} ${r.stderr}`)
    assert.doesNotMatch(r.stdout, /RAN/)
  }
  const file = path.join(tmp, 'events-ro.jsonl')
  fs.writeFileSync(file, '')
  const fd = fs.openSync(file, 'r')
  try {
    const r = spawnSync(process.execPath, [BIN, '--events-fd', '3', 'true'], { cwd: proj, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', fd] })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /isn't open for writing/)
  } finally { fs.closeSync(fd) }
})

test('--events-id refuses when hazbox state sits behind a symlink', { timeout: 60e3, skip }, () => {
  const h2 = path.join(tmp, 'home-linked-share')
  const target = path.join(proj, 'share-target')
  fs.mkdirSync(path.join(h2, '.local'), { recursive: true })
  fs.mkdirSync(target, { recursive: true })
  fs.rmSync(path.join(h2, '.local/share'), { force: true })
  fs.symlinkSync(target, path.join(h2, '.local/share'))
  try {
    const r = hz(['--events-id', 'w1', 'true'], proj, { HOME: h2 })
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /symlink/)
    assert.deepEqual(fs.readdirSync(target), [])
  } finally { fs.rmSync(h2, { recursive: true, force: true }); fs.rmSync(target, { recursive: true, force: true }) }
})

test('check inside: a project directly in /tmp has the box\'s own /tmp around it, not other projects', { timeout: 180e3, skip }, () => {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'hazbox-tmp-proj-'))
  const neighbour = fs.mkdtempSync(path.join(os.tmpdir(), 'hazbox-tmp-neighbour-'))
  try {
    spawnSync('git', ['init', '-q', p])
    fs.cpSync(path.join(proj, '.probe'), path.join(p, '.probe'), { recursive: true })
    const r = hz(['node', path.join(p, '.probe/run-check.mjs')], p)
    const reach = JSON.parse(r.stdout).items.find(i => i.name.startsWith('other projects next to this one'))
    assert.equal(reach.exposed, false, `${reach.detail} ${r.stderr}`)
  } finally { fs.rmSync(p, { recursive: true, force: true }); fs.rmSync(neighbour, { recursive: true, force: true }) }
})
