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

test('blood: ~/.blood toolchains run inside, read-only; the rest of ~/.blood stays hidden', { skip }, () => {
  const root = path.join(home, '.blood'), tc = path.join(root, 'toolchains/v9.9.9')
  fs.mkdirSync(tc, { recursive: true })
  fs.mkdirSync(path.join(root, 'bin'))
  fs.writeFileSync(path.join(tc, 'blood'), '#!/bin/sh\necho blood-ran\n', { mode: 0o755 })
  fs.symlinkSync('toolchains/v9.9.9', path.join(root, 'default'))
  fs.symlinkSync('../default/blood', path.join(root, 'bin/blood'))
  fs.writeFileSync(path.join(root, 'token'), CANARY)
  const r = hz(['sh', '-c', `"${root}/bin/blood"; cat "${root}/token" 2>/dev/null || echo hidden; for f in bin/x default/blood; do (echo x >> "${root}/$f") 2>/dev/null && echo WROTE || echo blocked; done`])
  assert.deepEqual(r.stdout.trim().split('\n'), ['blood-ran', 'hidden', 'blocked', 'blocked'], r.stderr)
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
  assert.match(no.stderr, /blocked a connection to example\.com:443[^]*hazbox --allow example\.com /)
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

test('a missing command says so, and suggests the hazbox command you meant', { skip }, () => {
  const r = hz(['chekc'])
  assert.equal(r.status, 127)
  assert.match(r.stderr, /no command called chekc in the box[^]*Did you mean: hazbox check/)
})

test('--git-write refuses hooks or config that link elsewhere', { skip }, () => {
  const p = path.join(home, 'code/linked')
  fs.mkdirSync(path.join(p, 'elsewhere'), { recursive: true })
  sh(p, 'init', '-q')
  fs.rmSync(path.join(p, '.git/hooks'), { recursive: true, force: true })
  fs.symlinkSync('../elsewhere', path.join(p, '.git/hooks'))
  const r = spawnSync(process.execPath, [BIN, '--git-write', 'sh', '-c', 'echo x > .git/hooks/post-checkout'], { cwd: p, env, encoding: 'utf8', timeout: 60000 })
  assert.equal(r.status, 2, r.stderr)
  assert.equal(fs.existsSync(path.join(p, 'elsewhere/post-checkout')), false)
})

test('prune --all keeps the state of a box that is running', { skip }, async () => {
  const b = spawn(process.execPath, [BIN, 'sleep', '6'], { cwd: proj, env, stdio: 'ignore' })
  await new Promise(r => setTimeout(r, 2000))
  const r = spawnSync(process.execPath, [BIN, 'prune', '--all', '--dry-run'], { env, encoding: 'utf8' })
  b.kill('SIGTERM')
  await new Promise(r => b.on('exit', r))
  assert.doesNotMatch(r.stdout, /code\/proj$/m)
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
  for (const cwd of [home, `${home}/.ssh`, `${home}/Library/Keychains`, '/usr/bin', '/Library', '/Users/Shared'])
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

test('preferences outside the box can be neither read nor written', { skip }, () => {
  spawnSync('defaults', ['write', 'com.hazbox.test-secret', 'v', CANARY])
  const r = hz(['sh', '-c', 'defaults read com.hazbox.test-secret v 2>&1; defaults write com.hazbox.test-planted v 1 2>&1; echo END'])
  const planted = spawnSync('defaults', ['read', 'com.hazbox.test-planted', 'v'], { encoding: 'utf8' }).stdout.trim()
  spawnSync('defaults', ['delete', 'com.hazbox.test-secret']); spawnSync('defaults', ['delete', 'com.hazbox.test-planted'])
  assert.match(r.stdout, /END/)
  assert.doesNotMatch(r.stdout, new RegExp(CANARY))
  assert.equal(planted, '')
})

test('launchctl cannot start programs outside the box', { skip }, () => {
  const mark = path.join(tmp, 'launched')
  const ctl = spawnSync('launchctl', ['submit', '-l', 'com.hazbox.test-ctl', '--', '/bin/sh', '-c', `touch ${mark}`])
  for (let i = 0; i < 30 && !fs.existsSync(mark); i++) spawnSync('sleep', ['0.2'])
  spawnSync('launchctl', ['remove', 'com.hazbox.test-ctl'])
  if (ctl.status !== 0 || !fs.existsSync(mark)) return // launchd takes no jobs here, so there's nothing to compare
  fs.rmSync(mark)
  hz(['sh', '-c', `launchctl submit -l com.hazbox.test-box -- /bin/sh -c 'touch ${mark}'`])
  for (let i = 0; i < 15; i++) spawnSync('sleep', ['0.2'])
  spawnSync('launchctl', ['remove', 'com.hazbox.test-box'])
  assert.equal(fs.existsSync(mark), false)
})

test('Spotlight cannot be asked about files outside the box', { skip }, () => {
  const q = ['mdfind', '-name', 'identityservicesd']
  const ctl = spawnSync(q[0], q.slice(1), { encoding: 'utf8' }).stdout
  if (!/identityservicesd/.test(ctl)) return // Spotlight is off here
  assert.doesNotMatch(hz(q).stdout, /identityservicesd/)
})

test('the box cannot type into your terminal or open it', { skip }, () => {
  const inject = 'my $ok = 1; for (split //, "x") { ioctl(STDIN, 0x80017472, $_) or do { print "inject failed: $!\\n"; $ok = 0; last } } print "injected\\n" if $ok; open(T, "<", "/dev/tty") ? print "tty opened\\n" : print "no tty\\n"'
  // script gives a shell a terminal of its own, as a terminal window would;
  // the command runs under that shell.
  const viaScript = (...cmd) => spawnSync('/bin/sh', ['-c', 'script -q /dev/null /bin/sh -c \'"$@"; sleep 1\' sh "$@" < /dev/null', 'sh', ...cmd], { cwd: proj, encoding: 'utf8', env: { ...env, TERM: 'xterm' } })
  const ctl = viaScript('perl', '-e', inject)
  assert.match(ctl.stdout, /injected/, `control: TIOCSTI works on a terminal you control: ${JSON.stringify(ctl)}`)
  const r = viaScript(process.execPath, BIN, 'perl', '-e', inject)
  assert.match(r.stdout, /inject failed/, r.stdout)
  assert.match(r.stdout, /no tty/, r.stdout)
})

test('the box ends when hazbox is killed, even with SIGKILL', { skip }, async () => {
  const h = hzAsync(['node', '-e', 'console.log("PID " + process.pid); setInterval(() => {}, 1000)'])
  let pid
  for (let i = 0; i < 100 && !(pid = h.out().match(/PID (\d+)/)?.[1]); i++) await new Promise(r => setTimeout(r, 100))
  assert.ok(pid, 'the command started')
  h.child.kill('SIGKILL')
  const alive = () => { try { process.kill(+pid, 0); return true } catch { return false } }
  for (let i = 0; i < 50 && alive(); i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(alive(), false)
})

test('the clipboard is out of reach', { skip }, () => {
  if (spawnSync('sh', ['-c', `printf %s ${CANARY} | pbcopy && pbpaste`], { encoding: 'utf8' }).stdout !== CANARY) return // no clipboard here
  assert.doesNotMatch(hz(['sh', '-c', 'pbpaste 2>&1; echo END']).stdout, new RegExp(CANARY))
})

test('--git-write keeps commondir read-only too', { skip }, () => {
  const r = hz(['--git-write', 'sh', '-c', 'echo /tmp > .git/commondir 2>/dev/null && echo WROTE; echo END'])
  assert.match(r.stdout, /END/)
  assert.doesNotMatch(r.stdout, /WROTE/)
  assert.equal(fs.existsSync(path.join(proj, '.git/commondir')), false)
})

test('a node binary loose in your home does not expose your home', { skip }, () => {
  const node = path.join(home, 'bin/node')
  fs.mkdirSync(path.dirname(node), { recursive: true })
  fs.copyFileSync(process.execPath, node)
  fs.chmodSync(node, 0o755)
  const r = spawnSync(node, [BIN, 'sh', '-c', `cat "${home}/.ssh/id_ed25519" "${home}/.npmrc" 2>&1; echo END`], { cwd: proj, env, encoding: 'utf8', timeout: 60e3 })
  fs.rmSync(node)
  assert.match(r.stdout, /END/, r.stderr)
  assert.doesNotMatch(r.stdout, new RegExp(CANARY))
})

test('a command that ignores SIGTERM is killed 5 s later', { skip }, async () => {
  const h = hzAsync(['sh', '-c', 'trap "" TERM; echo started; sleep 60'])
  for (let i = 0; i < 100 && !/started/.test(h.out()); i++) await new Promise(r => setTimeout(r, 100))
  const t0 = Date.now()
  h.child.kill('SIGTERM')
  const { status } = await h.done
  assert.ok(Date.now() - t0 < 9000, `took ${Date.now() - t0} ms`)
  assert.notEqual(status, 0)
})

test('--offline --localhost reaches only that port; --allow-only and --events-id work', { skip }, async () => {
  const s = await listen(0)
  const port = s.address().port
  assert.match(hz(['--offline', '--localhost', String(port), 'node', '-e', connectJs({ port, host: '127.0.0.1' })]).stdout, /CONNECTED/)
  assert.match(hz(['--offline', '--localhost', String(port), 'node', '-e', connectJs({ port: 443, host: '1.1.1.1' })]).stdout, /BLOCKED/)
  assert.equal(hz(['--offline', '--localhost', String(port), 'node', '-e', 'console.log(process.env.HAZBOX_NET)']).stdout.trim(), 'localhost')
  if (process.env.HAZBOX_NO_NET) return
  const code = (...a) => hz([...a.slice(0, -1), 'curl', '-sS', '-m', '15', '-o', '/dev/null', '-w', '%{http_code}', a.at(-1)]).stdout
  assert.notEqual(code('--allow-only', 'example.com', 'https://registry.npmjs.org/is-number'), '200')
  assert.equal(code('--allow-only', 'example.com', 'https://example.com'), '200')
  const file = path.join(home, '.local/share/hazbox/events/w1.jsonl')
  fs.rmSync(file, { force: true })
  hz(['--events-id', 'w1', 'curl', '-sS', '-m', '10', '-o', '/dev/null', 'https://example.com'])
  const ev = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(ev[0].event, 'start')
  assert.ok(ev.some(e => e.event === 'blocked' && e.host === 'example.com'), JSON.stringify(ev))
  assert.equal(ev.at(-1).event, 'exit')
})

test('a credential folder typed in other letter case is still refused', { skip }, () => {
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true })
  const r = hz(['--here', 'true'], path.join(home, '.SSH'))
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /holds credentials/)
})

test('a hard link from the project to a file outside it can\'t be made or written through', { skip }, () => {
  const outside = path.join(home, '.zshrc-hazbox-test')
  fs.writeFileSync(outside, 'keep\n')
  try {
    hz(['sh', '-c', `ln "${outside}" linked 2>/dev/null; echo changed >> linked 2>/dev/null; true`])
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep\n')
  } finally { fs.rmSync(outside, { force: true }); fs.rmSync(path.join(proj, 'linked'), { force: true }) }
})
