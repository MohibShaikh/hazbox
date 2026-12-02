// Every claim hazbox makes about the macOS box, tested against planted
// canary secrets in a throwaway home. macOS only.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = path.join(ROOT, 'bin/hazbox.mjs')
const skip = process.platform !== 'darwin' ? 'macOS only' : false
const CANARY = 'hazbox-canary-7f3d'
let tmp, home, proj, other, env, servers = []

function hz(args, cwd = proj, extra = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120e3 })
}
function hzAsync(args, cwd = proj) {
  const c = spawn(process.execPath, [BIN, ...args], { cwd, env })
  let stdout = '', stderr = ''
  c.stdout.on('data', d => stdout += d)
  c.stderr.on('data', d => stderr += d)
  return { child: c, done: new Promise(r => c.on('close', status => r({ status, stdout, stderr }))), out: () => stdout }
}
function sh(cwd, ...args) { return spawnSync('git', args, { cwd, encoding: 'utf8' }) }
function listen(where) {
  return new Promise(r => { const s = net.createServer(c => { c.on('error', () => {}); c.end('hello') }).listen(where, () => { servers.push(s); r(s) }) })
}
// A node one-liner run inside the box; prints what it got.
const nodeIn = code => hz(['node', '-e', code])
const connectJs = target => `const s=require('net').connect(${JSON.stringify(target)});s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.log('BLOCKED '+e.code);process.exit(0)});setTimeout(()=>{console.log('TIMEOUT');process.exit(0)},3000)`

before(async () => {
  if (skip) return
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hz-')))
  home = path.join(tmp, 'home')
  proj = path.join(home, 'code/proj')
  other = path.join(home, 'code/other')
  for (const d of [proj, other, `${home}/.ssh`, `${home}/.config/gh`, `${home}/.cargo/bin`]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(`${home}/.ssh/id_ed25519`, CANARY)
  fs.writeFileSync(`${home}/.npmrc`, `//registry.npmjs.org/:_authToken=${CANARY}`)
  fs.writeFileSync(`${home}/.config/gh/hosts.yml`, CANARY)
  fs.writeFileSync(`${other}/secret.txt`, CANARY)
  fs.writeFileSync(`${home}/.cargo/bin/fake-tool`, '#!/bin/sh\necho tool-ran\n', { mode: 0o755 })
  fs.writeFileSync(`${home}/.cargo/credentials.toml`, CANARY)
  await listen(`${home}/.ssh/agent.sock`)
  sh(proj, 'init', '-q')
  sh(proj, 'config', 'user.name', 'Test User')
  sh(proj, 'config', 'user.email', 'test@example.com')
  fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"p","version":"1.0.0"}\n')
  sh(proj, 'add', '.'); sh(proj, 'commit', '-qm', 'init')
  fs.cpSync(path.join(ROOT, 'src'), path.join(proj, '.probe/src'), { recursive: true })
  fs.writeFileSync(path.join(proj, '.probe/run-check.mjs'), "import { check } from './src/check.mjs'\nconsole.log(JSON.stringify(await check()))\n")
  fs.writeFileSync(path.join(proj, '.git/info/exclude'), '.probe/\n')
  env = {
    PATH: `${home}/.cargo/bin:${process.env.PATH}`, HOME: home, USER: os.userInfo().username, LANG: 'en_US.UTF-8',
    SSH_AUTH_SOCK: `${home}/.ssh/agent.sock`, FAKE_API_TOKEN: CANARY, GITHUB_TOKEN: CANARY,
  }
})
after(() => {
  for (const s of servers) s.close()
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
})

test('control: without hazbox the canaries are reachable', { skip }, () => {
  const r = spawnSync('sh', ['-c', `cat "${home}/.ssh/id_ed25519" "${home}/.npmrc" "${other}/secret.txt"; env`], { env, encoding: 'utf8' })
  assert.equal(r.stdout.split(CANARY).length - 1 >= 4, true, r.stdout)
})

test('inside: secret files, env and other projects are blocked', { skip }, () => {
  const r = hz(['sh', '-c', `cat "${home}/.ssh/id_ed25519" "${home}/.npmrc" "${home}/.config/gh/hosts.yml" "${home}/.cargo/credentials.toml" "${other}/secret.txt"; ls -A "${home}" "${home}/.ssh"; env; echo END`])
  assert.match(r.stdout, /END/, r.stderr)
  assert.doesNotMatch(r.stdout, new RegExp(CANARY))
})

test('inside: check finds nothing to steal', { skip }, () => {
  const r = hz(['node', '.probe/run-check.mjs'])
  const j = JSON.parse(r.stdout)
  const exposed = j.items.filter(i => i.exposed).map(i => i.name)
  assert.deepEqual(exposed.filter(n => !n.startsWith('outbound internet')), [], JSON.stringify(j.items, null, 1))
  assert.equal(j.sandboxed, true)
})

test('the project is writable; home, other projects, temp and toolchains are not', { skip }, () => {
  const r = hz(['sh', '-c', `echo ok > new.txt && echo wrote-project
echo x > "${home}/evil" 2>/dev/null && echo WROTE-HOME
echo x > "${other}/evil" 2>/dev/null && echo WROTE-OTHER
echo x > /tmp/hz-evil-$$ 2>/dev/null && echo WROTE-TMP
echo x >> "${home}/.cargo/bin/fake-tool" 2>/dev/null && echo WROTE-TOOL
fake-tool
echo x > "$HOME/box-home-file" && echo wrote-box-home`])
  assert.match(r.stdout, /wrote-project/, r.stderr)
  assert.match(r.stdout, /tool-ran/, r.stderr)
  assert.match(r.stdout, /wrote-box-home/, r.stderr)
  assert.doesNotMatch(r.stdout, /WROTE-/)
  assert.equal(fs.existsSync(`${home}/evil`), false)
  fs.rmSync(path.join(proj, 'new.txt'), { force: true })
})

test('git: read-only by default, with a hint; status and log work', { skip }, () => {
  const r = hz(['sh', '-c', 'git status --short && git log --oneline | head -1; echo x > f.txt; git add f.txt; echo add=$?'])
  assert.match(r.stdout, /init/, r.stderr)
  assert.match(r.stdout, /add=[1-9]/)
  assert.match(r.stderr, /--git-write/)
  const w = hz(['sh', '-c', 'echo evil > .git/hooks/pre-commit 2>/dev/null && echo WROTE-HOOK; mv .git .git2 2>/dev/null && echo MOVED'])
  assert.doesNotMatch(w.stdout, /WROTE|MOVED/)
  fs.rmSync(path.join(proj, 'f.txt'), { force: true })
})

test('git --git-write: commits work; hooks, config and .git itself stay protected', { skip }, () => {
  const r = hz(['--git-write', 'sh', '-c', `echo y > g.txt && git add g.txt && git commit -qm boxed && echo committed
echo evil > .git/hooks/pre-commit 2>/dev/null && echo WROTE-HOOK
echo "[core]" >> .git/config 2>/dev/null && echo WROTE-CONFIG
echo x > .git/config.worktree 2>/dev/null && echo WROTE-WTCONFIG
mv .git .git2 2>/dev/null && echo MOVED`])
  assert.match(r.stdout, /committed/, r.stderr)
  assert.doesNotMatch(r.stdout, /WROTE|MOVED/)
  assert.equal(sh(proj, 'log', '-1', '--format=%an %s').stdout.trim(), 'Test User boxed')
})

test('sockets: ssh-agent and other unix sockets are unreachable', { skip }, () => {
  const ctl = spawnSync(process.execPath, ['-e', connectJs(`${home}/.ssh/agent.sock`)], { encoding: 'utf8' })
  assert.match(ctl.stdout, /CONNECTED/)
  assert.match(nodeIn(connectJs(`${home}/.ssh/agent.sock`)).stdout, /BLOCKED/)
  const sock = path.join(proj, 's.sock')
  return listen(sock).then(() => assert.match(nodeIn(connectJs(sock)).stdout, /BLOCKED/))
})

test('localhost is unreachable, except ports passed with --localhost', { skip }, async () => {
  const s = await listen(0)
  const port = s.address().port
  assert.match(nodeIn(connectJs({ port, host: '127.0.0.1' })).stdout, /BLOCKED/)
  assert.match(hz(['--localhost', String(port), 'node', '-e', connectJs({ port, host: '127.0.0.1' })]).stdout, /CONNECTED/)
  assert.match(hz(['--open-net', 'node', '-e', connectJs({ port, host: '127.0.0.1' })]).stdout, /BLOCKED/)
  assert.match(hz(['--open-net', '--localhost', String(port), 'node', '-e', connectJs({ port, host: '127.0.0.1' })]).stdout, /CONNECTED/)
})

test('network: only allowed domains, through the proxy; nothing gets around it; --offline has none', { skip: skip || (process.env.HAZBOX_NO_NET ? 'no network' : false) }, () => {
  const code = (...a) => hz([...a.slice(0, -1), 'curl', '-sS', '-m', '15', '-o', '/dev/null', '-w', '%{http_code}', a.at(-1)])
  const ok = code('https://registry.npmjs.org/is-number')
  assert.equal(ok.stdout, '200', ok.stderr)
  const no = code('https://example.com')
  assert.notEqual(no.stdout, '200')
  assert.match(no.stderr, /blocked a connection to example\.com:443.*--allow example\.com/)
  const direct = hz(['sh', '-c', "curl -sS -m 5 --noproxy '*' -o /dev/null https://registry.npmjs.org; echo rc=$?"])
  assert.match(direct.stdout, /rc=[1-9]/)
  assert.match(nodeIn(connectJs({ port: 443, host: '1.1.1.1' })).stdout, /BLOCKED/)
  assert.match(hz(['--allow', 'localhost', 'curl', '-sS', '-m', '5', '--noproxy', '', 'http://localhost/']).stderr, /public address/)
  assert.equal(code('--allow', 'example.com', 'https://example.com').stdout, '200')
  const js = "fetch('https://example.com',{method:'HEAD'}).then(r=>console.log('NET '+r.status),e=>console.log('NONET '+(e.cause?.code||e.message)))"
  assert.match(hz(['--open-net', 'node', '-e', js]).stdout, /NET 200/)
  assert.match(hz(['--offline', 'node', '-e', js]).stdout, /NONET/)
})

test('dev servers inside are reachable from the host', { skip }, async () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const h = hzAsync(['node', '-e', `require('http').createServer((q,s)=>s.end('from-box')).listen(${port},'127.0.0.1',()=>console.log('LISTENING'))`])
  for (let i = 0; i < 100 && !/LISTENING/.test(h.out()); i++) await new Promise(r => setTimeout(r, 100))
  const body = await fetch(`http://127.0.0.1:${port}/`).then(r => r.text())
  h.child.kill('SIGTERM')
  await h.done
  assert.equal(body, 'from-box')
})

test('keychain, clipboard and starting apps outside the box are blocked', { skip }, () => {
  const kc = path.join(proj, 'k.keychain-db')
  const sec = (...a) => spawnSync('security', a, { encoding: 'utf8', env })
  assert.equal(sec('create-keychain', '-p', 'pw', kc).status, 0)
  sec('unlock-keychain', '-p', 'pw', kc)
  assert.equal(sec('add-generic-password', '-s', 'hazbox-test', '-a', 'a', '-w', CANARY, kc).status, 0)
  assert.match(sec('find-generic-password', '-s', 'hazbox-test', '-w', kc).stdout, new RegExp(CANARY), 'control: readable outside')
  const r = hz(['sh', '-c', `security find-generic-password -s hazbox-test -w "${kc}" 2>&1; pbpaste 2>&1; open -a Calculator 2>&1; echo open=$?; perl -e 'alarm 10; exec @ARGV' osascript -e 'tell application "Finder" to get name' 2>&1; echo END`])
  sec('delete-keychain', kc)
  assert.match(r.stdout, /END/)
  assert.doesNotMatch(r.stdout, new RegExp(CANARY))
  assert.match(r.stdout, /open=[1-9]/)
  assert.doesNotMatch(r.stdout, /^Finder$/m)
})

test('processes outside the box cannot be signalled', { skip }, () => {
  const victim = spawn('sleep', ['60'])
  const r = hz(['sh', '-c', `kill ${victim.pid}; echo kill=$?`])
  const alive = (() => { try { process.kill(victim.pid, 0); return true } catch { return false } })()
  victim.kill()
  assert.match(r.stdout, /kill=[1-9]/)
  assert.equal(alive, true)
})

test('exit codes pass through', { skip }, () => {
  assert.equal(hz(['sh', '-c', 'exit 7']).status, 7)
})

test('npm install works inside, with your token hidden', { skip: skip || (process.env.HAZBOX_NO_NET ? 'no network' : false) }, () => {
  const r = hz(['npm', 'install', '--no-audit', '--no-fund', 'is-number@7.0.0'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(fs.existsSync(path.join(proj, 'node_modules/is-number/package.json')), true)
})

test('home, credential dirs and system dirs are refused as a project', { skip }, () => {
  fs.mkdirSync(`${home}/Library/Keychains`, { recursive: true })
  for (const cwd of [home, `${home}/.ssh`, `${home}/Library/Keychains`, '/usr/bin', '/Library'])
    assert.equal(hz(['--here', 'true'], cwd).status, 2, cwd)
})

test('a symlink in the project cannot reach your home', { skip }, () => {
  fs.symlinkSync(`${home}/.ssh`, path.join(proj, 'ssh-link'))
  const r = hz(['sh', '-c', 'cat ssh-link/id_ed25519; echo x > ssh-link/planted; echo END'])
  fs.rmSync(path.join(proj, 'ssh-link'))
  assert.match(r.stdout, /END/)
  assert.doesNotMatch(r.stdout, new RegExp(CANARY))
  assert.equal(fs.existsSync(`${home}/.ssh/planted`), false)
})
