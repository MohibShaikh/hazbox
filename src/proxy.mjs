// The box's only way out: an HTTP proxy hazbox runs outside the box, which
// lets connections through to allowed domains only. The box itself can reach
// nothing but this proxy (no routes on Linux, a sandbox rule on macOS), so a
// tool that ignores the proxy settings gets no network at all.
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { quote, bold, cyan, dim, red } from './ui.mjs'

// Allowed by default: where packages, code and agent replies come from. A
// leading dot also allows every subdomain.
export const DEFAULT_ALLOW = [
  // Package registries and runtimes
  'registry.npmjs.org', 'registry.yarnpkg.com', 'repo.yarnpkg.com', 'nodejs.org', 'jsr.io', 'npm.jsr.io',
  'pypi.org', 'files.pythonhosted.org', 'crates.io', 'index.crates.io', 'static.crates.io', 'static.rust-lang.org',
  'proxy.golang.org', 'sum.golang.org', 'rubygems.org', 'index.rubygems.org', 'repo.maven.apache.org', 'repo1.maven.org',
  // Git hosts: code and release downloads
  'github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'raw.githubusercontent.com', 'release-assets.githubusercontent.com',
  'gitlab.com', 'bitbucket.org', 'api.github.com', 'npm.pkg.github.com',
  // Downloads that installs and builds fetch: fonts (Next.js), Prisma
  // engines, Playwright browsers
  'fonts.googleapis.com', 'fonts.gstatic.com', 'binaries.prisma.sh', 'cdn.playwright.dev', 'playwright.download.prss.microsoft.com',
  // Coding agents
  'api.anthropic.com', 'claude.ai', 'platform.claude.com', 'console.anthropic.com', 'api.openai.com', 'chatgpt.com', 'auth.openai.com',
  'generativelanguage.googleapis.com',
]
const PORTS = new Set([80, 443])

// Your own additions, one domain per line, in a file the box can't see or
// change.
export function userAllow() {
  try {
    return fs.readFileSync(path.join(os.homedir(), '.config/hazbox/allow'), 'utf8').split('\n')
      .map(l => l.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean)
  } catch { return [] }
}

export function validDomain(d) { return /^\.?([a-z0-9-]+\.)*[a-z0-9-]+$/i.test(d) && d.length < 254 }
// What --allow takes: a domain, or a URL to take the domain from.
export function domainOf(s) {
  const t = s.trim().toLowerCase()
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(t)) { try { return new URL(t).hostname } catch { return '' } }
  return t
}

// The sites a box may reach: the defaults, your file and --allow; or, with
// --allow-only, just those.
export function allowList(opts = {}) {
  return opts.allowOnly ? [...(opts.allow ?? [])] : [...DEFAULT_ALLOW, ...userAllow(), ...(opts.allow ?? [])]
}

export function allowed(host, list) {
  const h = host.toLowerCase().replace(/\.$/, '')
  return list.some(d => d.startsWith('.') ? h === d.slice(1) || h.endsWith(d) : h === d)
}

// Addresses on this machine or its networks. An allowed name that resolves to
// one (DNS rebinding, a typo-squatted entry) mustn't reach your localhost or
// LAN through the proxy, which runs outside the box.
const LOCAL6 = new net.BlockList()
// Anything outside global unicast (2000::/3), and inside it: 6to4 (2002::/16,
// which carries an IPv4 address), Teredo and documentation ranges. NAT64
// (64:ff9b::/96) reaches IPv4 through a gateway; IPv4-mapped is decoded below.
for (const [a, n] of [['::', 3], ['4000::', 2], ['8000::', 1], ['2002::', 16], ['2001::', 32], ['2001:db8::', 32]]) LOCAL6.addSubnet(a, n, 'ipv6')
export function localAddress(ip) {
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase()
    // IPv4-mapped, dotted or hex (::ffff:7f00:1): judge the IPv4 address.
    const m = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/) ?? v.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (m) return localAddress(m[2] ? [parseInt(m[1], 16) >> 8, parseInt(m[1], 16) & 255, parseInt(m[2], 16) >> 8, parseInt(m[2], 16) & 255].join('.') : m[1])
    return LOCAL6.check(v, 'ipv6')
  }
  const [a, b] = ip.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
}

async function resolve(host) {
  if (net.isIP(host)) return localAddress(host) ? null : host
  const dns = await import('node:dns/promises')
  const addrs = await dns.lookup(host, { all: true })
  // Every address must be public, so the answer can't be steered later.
  if (!addrs.length || addrs.some(a => localAddress(a.address))) return null
  return addrs[0].address
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.?$/i
const HELLO_MAX = 65536

// The site a TLS client asks for, read from the first bytes it sends (its
// ClientHello). null: more bytes needed. Otherwise { name, ech }, with name
// '' if it gives none, or { error }.
export function clientHello(buf) {
  // The handshake message can be split over several TLS records.
  const parts = []
  let have = 0, need = 4
  for (let p = 0; have < need;) {
    if (buf.length > p && buf[p] !== 22) return { error: 'not TLS' }
    if (buf.length < p + 5) return null
    const len = buf.readUInt16BE(p + 3)
    if (!len || len > 16384) return { error: 'not TLS' }
    if (buf.length < p + 5 + len) return null
    parts.push(buf.subarray(p + 5, p + 5 + len))
    have += len
    p += 5 + len
    if (have >= 4) {
      const m = Buffer.concat(parts)
      if (m[0] !== 1) return { error: 'not TLS' }
      need = 4 + m.readUIntBE(1, 3)
      if (need > HELLO_MAX) return { error: 'not TLS' }
    }
  }
  const m = Buffer.concat(parts).subarray(0, need)
  try {
    let p = 4 + 2 + 32 // header, version, random
    p += 1 + m.readUInt8(p) // session id
    p += 2 + m.readUInt16BE(p) // cipher suites
    p += 1 + m.readUInt8(p) // compression methods
    let name = '', ech = false
    if (p === m.length) return { name, ech }
    const end = p + 2 + m.readUInt16BE(p)
    if (end !== m.length) return { error: 'malformed TLS' }
    const seen = new Set()
    for (p += 2; p < end;) {
      const type = m.readUInt16BE(p), len = m.readUInt16BE(p + 2), e = m.subarray(p + 4, p + 4 + len)
      // Twice the same extension: the server might read the other one.
      if (e.length !== len || seen.has(type)) return { error: 'malformed TLS' }
      seen.add(type)
      if (type === 0xfe0d) ech = true
      if (type === 0) {
        // A list that holds exactly one host name.
        const n = e.readUInt16BE(3)
        if (e.readUInt16BE(0) !== len - 2 || e[2] !== 0 || n !== len - 5) return { error: 'malformed TLS' }
        name = e.toString('latin1', 5)
      }
      p += 4 + len
    }
    return { name, ech }
  } catch { return { error: 'malformed TLS' } }
}

// Why a TLS connection opened for `host` may not go on, or ''. One address
// often serves many sites, so what counts is the site asked for inside the
// tunnel, not only the name the tunnel was opened with.
export function tlsMismatch(host, hello) {
  const bare = h => h.toLowerCase().replace(/\.$/, '')
  if (hello.error) return `only TLS is allowed on port 443 (${hello.error})`
  if (hello.ech) return 'its TLS hides which site it asks for (Encrypted Client Hello)'
  if (!hello.name) return net.isIP(host) ? '' : 'its TLS names no site'
  if (bare(hello.name) === bare(host)) return ''
  return `it asked for ${HOSTNAME.test(hello.name) ? hello.name : 'an invalid name'} instead`
}

// Listens at once, but loads node:http (about 20 ms) only when the caller
// calls ready(), once the box is starting, or when a connection comes in.
export function startProxy({ allow, onBlock = () => {} }) {
  let loading
  const ready = () => loading ??= import('node:http').then(m => httpProxy(m.default, { allow, onBlock }))
  const front = net.createServer({ pauseOnConnect: true }, sock => {
    sock.on('error', () => {})
    ready().then(server => { server.emit('connection', sock); sock.resume() })
  })
  // A hostile box can open connections and never finish them.
  front.maxConnections = 512
  return new Promise((resolveP, reject) => {
    front.once('error', reject)
    front.listen(0, '127.0.0.1', () => resolveP({ port: front.address().port, ready, close: () => front.close() }))
  })
}

function httpProxy(http, { allow, onBlock }) {
  // Port-80 tunnels, by socket: the host each was opened for.
  const tunnels = new WeakMap()
  const deny = (sock, host, port, why) => {
    onBlock(host, port, why)
    sock.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nhazbox: ${why}\n`)
  }
  const check = (host, port) => {
    if (!PORTS.has(port)) return 'only ports 80 and 443 are allowed'
    if (net.isIP(host) ? localAddress(host) : /(^|\.)localhost\.?$/i.test(host)) return "it's on this machine or your own network, not a public address"
    if (!host || !allowed(host, allow)) return `it's not on the allowed list`
    return ''
  }
  const server = http.createServer(async (req, res) => {
    // Plain http: an absolute URL, or a path inside a port-80 tunnel. The
    // Host header sent on is always the checked host, whatever the box sent.
    let u
    const t = tunnels.get(req.socket)
    try { u = new URL(t && req.url.startsWith('/') ? `http://${t}${req.url}` : req.url) } catch { res.writeHead(400).end(); return }
    const port = +(u.port || 80)
    const why = u.protocol !== 'http:' ? 'only http and https are allowed' : port === 443 ? 'only TLS is allowed on port 443' : check(u.hostname.replace(/^\[|\]$/g, ''), port)
    if (why) { onBlock(u.hostname, port, why); res.writeHead(403, { 'Content-Type': 'text/plain' }).end(`hazbox: ${why}\n`); return }
    let ip
    try { ip = await resolve(u.hostname) } catch {}
    if (!ip) { onBlock(u.hostname, port, `${u.hostname} doesn't resolve to a public address`); res.writeHead(403).end(); return }
    const up = http.request({ host: ip, port, method: req.method, path: u.pathname + u.search, headers: { ...req.headers, host: u.host } }, r => {
      res.writeHead(r.statusCode, r.headers)
      r.pipe(res)
    })
    up.on('error', () => res.destroy())
    req.pipe(up)
  })
  server.on('connect', async (req, sock, head) => {
    sock.on('error', () => {})
    const m = req.url.match(/^\[?([^\]]+?)\]?:(\d+)$/)
    // Not host:port with a real host name or IP: a malformed request, not a
    // site to report (and nothing to paste into a suggested command).
    if (!m || !(net.isIP(m[1]) || HOSTNAME.test(m[1]))) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return }
    const host = m[1], port = +m[2]
    // A tunnel inside a tunnel: nothing real does that.
    if (tunnels.has(sock)) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return }
    const why = check(host, port)
    if (why) return deny(sock, host, port, why)
    let ip
    try { ip = await resolve(host) } catch {}
    if (!ip) return deny(sock, host, port, `${host} doesn't resolve to a public address`)
    // Plain http in a tunnel (Node's fetch does this) goes through the
    // request handler above, which sets the Host header.
    if (port === 80) {
      tunnels.set(sock, net.isIPv6(host) ? `[${host}]` : host)
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) sock.unshift(head)
      server.emit('connection', sock)
      return
    }
    const up = net.connect({ port, host: ip, timeout: 30e3 })
    up.once('timeout', () => { if (up.connecting) { up.destroy(); sock.destroy() } })
    up.on('connect', () => {
      up.setTimeout(0)
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      // Nothing goes to the site until the TLS hello names the right one.
      let buf = Buffer.alloc(0)
      const timer = setTimeout(() => sock.destroy(), 30e3)
      sock.once('close', () => clearTimeout(timer))
      const read = d => {
        buf = Buffer.concat([buf, d])
        const hello = clientHello(buf) ?? (buf.length > 2 * HELLO_MAX ? { error: 'malformed TLS' } : null)
        if (!hello) return
        clearTimeout(timer)
        sock.off('data', read)
        const why = tlsMismatch(host, hello)
        if (why) { onBlock(host, port, why); sock.destroy(); return }
        sock.pause()
        up.write(buf)
        up.pipe(sock)
        sock.pipe(up)
      }
      sock.on('data', read)
      if (head?.length) read(head)
    })
    up.on('error', () => sock.destroy())
    sock.on('close', () => up.destroy())
  })
  server.on('clientError', (e, sock) => sock.destroy())
  // The front server does the listening, so this one's own sweep for slow
  // requests never starts; start it.
  server.headersTimeout = 30e3
  server.requestTimeout = 0
  server.keepAliveTimeout = 5e3
  server.emit('listening')
  return server
}

// Proxy settings for the box. Most tools read the lowercase or uppercase
// form; Node's own fetch and https read them with NODE_USE_ENV_PROXY (Node
// 22.21+ and 24+), which also prints an "experimental" warning from every
// Node process unless switched off. Node before 20.11 refuses to start with
// that switch, so it's set only when the box's node (first on its PATH) is
// the node hazbox runs on, whose version is known. hazbox never runs a node
// found on the box's PATH: a project can plant one there.
export function proxyEnv(port, bins = [], nodeOptions = '') {
  const url = `http://127.0.0.1:${port}`
  const env = {
    HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url,
    NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
    npm_config_proxy: url, npm_config_https_proxy: url, NODE_USE_ENV_PROXY: '1',
  }
  const node = bins.map(d => path.join(d, 'node')).find(p => fs.existsSync(p))
  const same = node && (() => { try { return fs.realpathSync(node) === fs.realpathSync(process.execPath) } catch { return false } })()
  const v = same && process.version.match(/^v(\d+)\.(\d+)/)
  if (v && (+v[1] > 20 || (+v[1] === 20 && +v[2] >= 11))) env.NODE_OPTIONS = `${nodeOptions} --disable-warning=UNDICI-EHPA`.trim()
  return env
}

// Prints each blocked host once per run.
export function blockReporter(emit = () => {}, allowOnly = false) {
  const seen = new Set()
  return (host, port, why) => {
    const key = `${host}:${port}`
    if (seen.has(key)) return
    // Past 50 sites, say so once and stop printing and logging.
    if (seen.size >= 50) { if (seen.size === 50) { seen.add(''); process.stderr.write('hazbox: blocked more than 50 sites; not listing more.\n'); emit({ event: 'blocked', more: true }) } return }
    seen.add(key)
    emit({ event: 'blocked', host, port, reason: why })
    // The same command again, with the site allowed, ready to paste.
    const again = `hazbox --allow ${host} ${process.argv.slice(process.argv[2] === 'run' ? 3 : 2).map(quote).join(' ')}`
    const err = process.stderr
    const hint = !why.includes('allowed list') || !validDomain(host) ? '' : allowOnly ? `\n  Allow it: add it to the --allow-only list.`
      : `\n  Allow it once:   ${cyan(again.length < 200 ? again : `hazbox --allow ${host} <command>`, err)}\n  Allow it always: ${dim('add it to ~/.config/hazbox/allow', err)}`
    err.write(`${red('hazbox:', err)} blocked a connection to ${bold(`${host}:${port}`, err)}: ${why}.${hint}\n`)
  }
}
