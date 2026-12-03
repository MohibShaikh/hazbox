// The box's only way out: an HTTP proxy hazbox runs outside the box, which
// lets connections through to allowed domains only. The box itself can reach
// nothing but this proxy (no routes on Linux, a sandbox rule on macOS), so a
// tool that ignores the proxy settings gets no network at all.
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import dns from 'node:dns'
import http from 'node:http'
import path from 'node:path'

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
  'api.anthropic.com', 'claude.ai', 'console.anthropic.com', 'statsig.anthropic.com', 'api.openai.com', 'chatgpt.com', 'auth.openai.com',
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
  const addrs = await dns.promises.lookup(host, { all: true })
  // Every address must be public, so the answer can't be steered later.
  if (!addrs.length || addrs.some(a => localAddress(a.address))) return null
  return addrs[0].address
}

export function startProxy({ allow, onBlock = () => {} }) {
  const deny = (sock, host, port, why) => {
    onBlock(host, port, why)
    sock.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nhazbox: ${why}\n`)
  }
  const check = (host, port) => {
    if (!host || !allowed(host, allow)) return `${host} is not on the allowed list`
    if (!PORTS.has(port)) return `only ports 80 and 443 are allowed (asked for ${port})`
    return ''
  }
  const server = http.createServer(async (req, res) => {
    // Plain http, absolute URL.
    let u
    try { u = new URL(req.url) } catch { res.writeHead(400).end(); return }
    const port = +(u.port || 80)
    const why = u.protocol !== 'http:' ? 'only http and https are allowed' : check(u.hostname, port)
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
    if (!m || !(net.isIP(m[1]) || /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.?$/i.test(m[1]))) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return }
    const host = m[1], port = +m[2]
    const why = check(host, port)
    if (why) return deny(sock, host ?? req.url, port, why)
    let ip
    try { ip = await resolve(host) } catch {}
    if (!ip) return deny(sock, host, port, `${host} doesn't resolve to a public address`)
    const up = net.connect({ port, host: ip, timeout: 30e3 })
    up.once('timeout', () => { if (up.connecting) { up.destroy(); sock.destroy() } })
    up.on('connect', () => {
      up.setTimeout(0)
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) up.write(head)
      up.pipe(sock)
      sock.pipe(up)
    })
    up.on('error', () => sock.destroy())
    sock.on('close', () => up.destroy())
  })
  server.on('clientError', (e, sock) => sock.destroy())
  // A hostile box can open connections and never finish them.
  server.maxConnections = 512
  server.headersTimeout = 30e3
  server.requestTimeout = 0
  server.keepAliveTimeout = 5e3
  return new Promise((resolveP, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolveP({ port: server.address().port, close: () => server.close() }))
  })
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
    const hint = !why.includes('allowed list') ? '' : allowOnly ? ` To allow it, add it to the --allow-only list.` : ` To allow it: hazbox --allow ${host} <command>, or add it to ~/.config/hazbox/allow.`
    process.stderr.write(`hazbox: blocked a connection to ${host}:${port}: ${why}.${hint}\n`)
  }
}
