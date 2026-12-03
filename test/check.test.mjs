// check's probes, with net.connect stubbed in a child process: an internet
// probe that never answers doesn't keep a library caller waiting, and
// running out of file descriptors isn't reported as "blocked".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const CHECK = fileURLToPath(new URL('../src/check.mjs', import.meta.url))

function child(script, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hazbox-check-'))
  const file = path.join(dir, 'probe.mjs')
  fs.writeFileSync(file, script.replaceAll('CHECK', JSON.stringify(CHECK)))
  try { return spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...env } }) }
  finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('check: once one internet host answers, the other probe stops and the process can exit', () => {
  const r = child(`
import net from 'node:net'
const real = net.connect
const srv = net.createServer(c => c.end()).listen(0, '127.0.0.1')
await new Promise(r => srv.on('listening', r))
net.connect = (o, ...a) => {
  if (o?.port === 443 && o.host === 'example.com') return real({ port: srv.address().port, host: '127.0.0.1' })
  if (o?.port === 443) return new net.Socket()   // never connects
  return real(o, ...a)
}
const { check } = await import(CHECK)
const r = await check()
srv.close()
const t = Date.now()
process.on('exit', () => console.log(JSON.stringify({ net: r.items.find(i => i.group === 'network').exposed, ms: Date.now() - t })))
`)
  const out = JSON.parse(r.stdout.trim().split('\n').pop())
  assert.equal(out.net, true, r.stderr)
  assert.ok(out.ms < 2000, `exited ${out.ms} ms after check() returned`)
})

test('check: a socket that fails with EMFILE once is tried again, not reported blocked', () => {
  const r = child(`
import net from 'node:net'
import fs from 'node:fs'
const sock = process.env.SSH_AUTH_SOCK
fs.rmSync(sock, { force: true })
const srv = net.createServer(c => c.end()).listen(sock)
await new Promise(r => srv.on('listening', r))
const real = net.connect
let failed = false
net.connect = (o, ...a) => {
  if (o?.path === sock && !failed) {
    failed = true
    const s = new net.Socket()
    setImmediate(() => s.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' })))
    return s
  }
  return real(o, ...a)
}
const { check } = await import(CHECK)
const r = await check()
srv.close()
console.log(JSON.stringify({ failed, ssh: r.items.find(i => i.name.startsWith('ssh-agent')).exposed }))
process.exit()
`, { SSH_AUTH_SOCK: path.join(os.tmpdir(), `hazbox-check-agent-${process.pid}.sock`) })
  const out = JSON.parse(r.stdout.trim().split('\n').pop())
  assert.equal(out.failed, true, r.stderr)
  assert.equal(out.ssh, true)
})
