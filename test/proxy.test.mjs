// The proxy's rules, without a box: which names pass, which addresses are
// refused, and that a blocked CONNECT gets a 403. Runs everywhere.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import { Duplex } from 'node:stream'
import { allowed, allowList, DEFAULT_ALLOW, localAddress, validDomain, domainOf, startProxy, clientHello, tlsMismatch } from '../src/proxy.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const BIN = fileURLToPath(new URL('../bin/hazbox.mjs', import.meta.url))

test('allowed: exact names, and subdomains only with a leading dot', () => {
  const list = ['registry.npmjs.org', '.example.com']
  assert.equal(allowed('registry.npmjs.org', list), true)
  assert.equal(allowed('REGISTRY.npmjs.org.', list), true)
  assert.equal(allowed('evil.registry.npmjs.org', list), false)
  assert.equal(allowed('registry.npmjs.org.evil.com', list), false)
  assert.equal(allowed('a.example.com', list), true)
  assert.equal(allowed('example.com', list), true)
  assert.equal(allowed('notexample.com', list), false)
})

test('local and private addresses are refused, public ones are not', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1',
    'fec0::1', '64:ff9b::7f00:1', '2002:7f00:1::1', '::ffff:7f00:1', '::ffff:a00:1', 'ff02::1', '2001::1', '2001:db8::1'])
    assert.equal(localAddress(ip), true, ip)
  for (const ip of ['1.1.1.1', '104.16.0.1', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8'])
    assert.equal(localAddress(ip), false, ip)
})

test('--allow takes a URL too, and keeps only its domain', () => {
  assert.equal(domainOf('https://API.stripe.com/v1/charges'), 'api.stripe.com')
  assert.equal(domainOf('api.stripe.com'), 'api.stripe.com')
})

test('CLI: --env NAME=value explains why not; x --help works; run options before x reach it', () => {
  const env = spawnSync(process.execPath, [BIN, '--env', 'FOO=bar', 'true'], { encoding: 'utf8' })
  assert.equal(env.status, 2)
  assert.match(env.stderr, /FOO=\.\.\. hazbox --env FOO/)
  assert.match(spawnSync(process.execPath, [BIN, 'x', '--help'], { encoding: 'utf8' }).stdout, /hazbox x \[-y\]/)
  const x = spawnSync(process.execPath, [BIN, '--offline', 'x', '--help'], { encoding: 'utf8' })
  assert.equal(x.status, 0, x.stderr)
})

test('--allow takes domains only', () => {
  for (const d of ['api.stripe.com', '.example.com', 'localhost']) assert.equal(validDomain(d), true, d)
  for (const d of ['', 'a b', 'http://x.com', 'x.com/path', 'x.com:443', '*.x.com']) assert.equal(validDomain(d), false, d)
})

function connect(port, target) {
  return new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`))
    let buf = ''
    s.on('data', d => { buf += d; if (buf.includes('\r\n\r\n')) { s.destroy(); resolve(buf.split('\r\n')[0]) } })
    s.on('error', e => resolve(`error ${e.code}`))
    setTimeout(() => { s.destroy(); resolve('timeout') }, 5000)
  })
}

test('the proxy refuses names off the list, other ports, and names that resolve to this machine', async () => {
  const blocked = []
  const p = await startProxy({ allow: ['localhost', 'registry.npmjs.org'], onBlock: (h, port, why) => blocked.push(`${h}:${port} ${why}`) })
  try {
    assert.match(await connect(p.port, 'example.com:443'), /403/)
    assert.match(await connect(p.port, 'registry.npmjs.org:22'), /403/)
    assert.match(await connect(p.port, 'localhost:443'), /403/)
    assert.match(await connect(p.port, '127.0.0.1:443'), /403/)
    assert.equal(blocked.length, 4, blocked.join('\n'))
    assert.match(blocked[2], /public address/)
  } finally { p.close() }
})

test('allowList: defaults plus --allow; --allow-only replaces them', () => {
  assert.ok(allowList({ allow: ['a.com'] }).includes('registry.npmjs.org'))
  assert.ok(allowList({ allow: ['a.com'] }).includes('a.com'))
  assert.deepEqual(allowList({ allow: ['a.com'], allowOnly: true }), ['a.com'])
  assert.ok(DEFAULT_ALLOW.length > 10)
})

test('blockReporter logs each site once, and past 50 says so once', async () => {
  const { blockReporter } = await import('../src/proxy.mjs')
  const ev = [], w = process.stderr.write
  process.stderr.write = () => true
  try {
    const r = blockReporter(e => ev.push(e))
    for (let i = 0; i < 3; i++) r('a.com', 443, 'not on the allowed list')
    for (let i = 0; i < 60; i++) r(`h${i}.com`, 443, 'not on the allowed list')
    r('z.com', 443, 'not on the allowed list')
  } finally { process.stderr.write = w }
  assert.equal(ev.filter(e => e.host === 'a.com').length, 1)
  assert.equal(ev.filter(e => e.host).length, 50)
  assert.equal(ev.filter(e => e.more).length, 1)
})

test('CLI: contradicting network flags are refused, for x too, before any fetch', () => {
  for (const f of [['--allow-only', 'a.com', '--open-net'], ['--allow-only', 'a.com', '--offline'], ['--offline', '--open-net'], ['--allow-only', 'a.com', 'x', '--offline']]) {
    const r = spawnSync(process.execPath, [BIN, ...f, f.includes('x') ? 'no-such-package-hazbox-test' : 'true'], { encoding: 'utf8', env: { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:9' } })
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /contradict each other/)
  }
})

test('a CONNECT without a port gets a 400 and is not reported as a blocked site', async () => {
  const blocked = []
  const p = await startProxy({ allow: ['example.com'], onBlock: (...a) => blocked.push(a) })
  try {
    assert.match(await connect(p.port, 'foo'), /400/)
    assert.equal(blocked.length, 0)
  } finally { p.close() }
})

test('CLI: --allow with --allow-only is refused; x checks nesting and --allow-only before any fetch', () => {
  const dead = { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:9', HAZBOX: '' }
  const r = spawnSync(process.execPath, [BIN, '--allow', 'b.com', '--allow-only', 'a.com', 'true'], { encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /--allow-only and --allow contradict/)
  if (!['linux', 'darwin'].includes(process.platform)) return
  // A package that isn't on npm: a fetch would fail with "not found" instead.
  const nested = spawnSync(process.execPath, [BIN, 'x', '-y', 'no-such-package-hazbox-test'], { encoding: 'utf8', env: { ...dead, HAZBOX: '1' } })
  assert.equal(nested.status, 2)
  assert.match(nested.stderr, /already inside a hazbox box/)
  const only = spawnSync(process.execPath, [BIN, '--allow-only', 'a.com', 'x', '-y', 'no-such-package-hazbox-test'], { encoding: 'utf8', env: dead })
  assert.equal(only.status, 2)
  assert.match(only.stderr, /registry\.npmjs\.org|needs pasta/)
})

test('a CONNECT to something that is not a host name or IP gets a 400 and is not reported', async () => {
  const blocked = []
  const p = await startProxy({ allow: ['example.com'], onBlock: (...a) => blocked.push(a) })
  try {
    for (const t of ['$(whoami).com:443', 'foo;id:443', `${'a'.repeat(300)}.com:443`]) assert.match(await connect(p.port, t), /400/, t)
    assert.match(await connect(p.port, 'not-allowed.example:443'), /403/)
    assert.equal(blocked.length, 1)
  } finally { p.close() }
})

// The first bytes a real TLS client sends.
function realHello(servername) {
  return new Promise(resolve => {
    const wire = new Duplex({ read() {}, write(d, _, cb) { resolve(d); cb() } })
    tls.connect({ socket: wire, servername }).on('error', () => {})
  })
}
// The same handshake message, cut into TLS records of n bytes.
function resplit(hello, n) {
  const out = []
  for (let b = hello.subarray(5); b.length; b = b.subarray(n)) {
    const part = b.subarray(0, n), h = Buffer.from([22, 3, 1, 0, 0])
    h.writeUInt16BE(part.length, 3)
    out.push(h, part)
  }
  return Buffer.concat(out)
}
// The hello with one more extension at the end.
function addExtension(hello, type, body) {
  const b = Buffer.from(hello), ext = Buffer.alloc(4)
  ext.writeUInt16BE(type, 0)
  ext.writeUInt16BE(body.length, 2)
  let p = 5 + 38
  p += 1 + b[p]
  p += 2 + b.readUInt16BE(p)
  p += 1 + b[p]
  const add = 4 + body.length
  b.writeUInt16BE(b.readUInt16BE(p) + add, p)
  b.writeUIntBE(b.readUIntBE(6, 3) + add, 6, 3)
  b.writeUInt16BE(b.readUInt16BE(3) + add, 3)
  return Buffer.concat([b, ext, body])
}

test('clientHello reads the site from a real hello, however it is split', async () => {
  const h = await realHello('registry.npmjs.org')
  assert.deepEqual(clientHello(h), { name: 'registry.npmjs.org', ech: false })
  for (let i = 0; i < h.length; i++) assert.equal(clientHello(h.subarray(0, i)), null, `${i} bytes`)
  for (const n of [1, 3, 50]) assert.equal(clientHello(resplit(h, n)).name, 'registry.npmjs.org', `records of ${n}`)
  assert.equal(clientHello(await realHello('')).name, '')
})

test('clientHello refuses what it cannot read for certain', async () => {
  const h = await realHello('a.example.com')
  assert.ok(clientHello(Buffer.from('GET / HTTP/1.1\r\n')).error)
  assert.ok(clientHello(Buffer.from('SSH-2.0-x\r\n')).error)
  // A second server name: the site might read that one.
  const name = Buffer.from('evil.example'), sni = Buffer.concat([Buffer.from([0, name.length + 3, 0, 0, name.length]), name])
  assert.ok(clientHello(addExtension(h, 0, sni)).error)
  assert.equal(clientHello(addExtension(h, 0xfe0d, Buffer.alloc(8))).ech, true)
  // Damaged anywhere, it answers rather than throws.
  for (let i = 0; i < h.length; i++) { const b = Buffer.from(h); b[i] ^= 0xff; clientHello(b) }
})

test('tlsMismatch: the TLS name must be the host the tunnel was opened for', () => {
  const ok = (host, name, more) => tlsMismatch(host, { name, ech: false, ...more }) === ''
  assert.ok(ok('a.com', 'A.com'))
  assert.ok(ok('a.com.', 'a.com'))
  assert.ok(ok('1.1.1.1', ''))
  assert.ok(!ok('1.1.1.1', 'evil.com'))
  assert.ok(!ok('a.com', 'evil.com'))
  assert.ok(!ok('a.com', ''))
  assert.ok(!ok('a.com', 'a.com', { ech: true }))
  assert.doesNotMatch(tlsMismatch('a.com', { name: '\x1b[2J', ech: false }), /\x1b/)
})

test('a tunnel to an allowed site reaches that site only', { timeout: 60e3, skip: process.env.HAZBOX_NO_NET ? 'no network' : false }, async () => {
  const blocked = []
  const p = await startProxy({ allow: ['registry.npmjs.org', 'example.com'], onBlock: (h, port, why) => blocked.push(why) })
  const tunnel = target => new Promise((resolve, reject) => {
    http.request({ port: p.port, host: '127.0.0.1', method: 'CONNECT', path: target }).on('connect', (res, s) => resolve(s)).on('error', reject).end()
  })
  const secure = async servername => {
    const socket = await tunnel('registry.npmjs.org:443')
    return new Promise(resolve => {
      const s = tls.connect({ socket, servername }, () => { s.destroy(); resolve('open') })
      s.on('error', () => resolve('closed'))
      s.on('close', () => resolve('closed'))
    })
  }
  try {
    assert.equal(await secure('registry.npmjs.org'), 'open')
    assert.equal(await secure('www.cloudflare.com'), 'closed')
    assert.match(blocked.join(), /asked for www\.cloudflare\.com/)
    // Plain http: the Host header is the tunnel's host, whatever is sent.
    const s = await tunnel('example.com:80')
    const reply = await new Promise(resolve => {
      let b = ''
      s.on('data', d => { b += d })
      s.on('close', () => resolve(b))
      s.write('GET / HTTP/1.1\r\nHost: www.cloudflare.com\r\nConnection: close\r\n\r\n')
    })
    assert.match(reply, /^HTTP\/1\.1 200/)
    assert.match(reply, /Example Domain/)
  } finally { p.close() }
})

test('port 443 takes no plain http, a tunnel takes no second CONNECT, and local addresses are named as such', async () => {
  const blocked = []
  const p = await startProxy({ allow: ['example.com', '192.168.1.5'], onBlock: (h, port, why) => blocked.push(why) })
  try {
    const say = (first, then) => new Promise(resolve => {
      let b = ''
      const s = net.connect(p.port, '127.0.0.1', () => s.write(first))
      s.on('data', d => { b += d; if (then) { s.write(then); then = '' } })
      s.on('close', () => resolve(b))
      setTimeout(() => s.destroy(), 5000).unref()
    })
    assert.match(await say('GET http://example.com:443/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 403/)
    assert.match(blocked[0], /only TLS/)
    assert.match(await connect(p.port, '192.168.1.5:443'), /403/)
    assert.match(blocked[1], /your own network/)
    if (process.env.HAZBOX_NO_NET) return
    const c = 'CONNECT example.com:80 HTTP/1.1\r\nHost: example.com\r\n\r\n'
    assert.match(await say(c, c), /^HTTP\/1\.1 200[^]*HTTP\/1\.1 400/)
  } finally { p.close() }
})
