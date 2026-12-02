// The proxy's rules, without a box: which names pass, which addresses are
// refused, and that a blocked CONNECT gets a 403. Runs everywhere.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { allowed, localAddress, validDomain, startProxy } from '../src/proxy.mjs'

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
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1'])
    assert.equal(localAddress(ip), true, ip)
  for (const ip of ['1.1.1.1', '104.16.0.1', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8'])
    assert.equal(localAddress(ip), false, ip)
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
