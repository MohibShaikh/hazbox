// hazbox x: npx with a card. Shows who published what you're about to run,
// then runs that exact version inside the box.
import readline from 'node:readline/promises'
import os from 'node:os'
import { run as runBox, findProject, HazboxError, netLimitEnforced, checkOptions, preflight } from './run.mjs'
import { allowed } from './proxy.mjs'
import { ago, count, bold, dim, green, yellow, quote } from './ui.mjs'

const DAY = 86400e3

// The registry document is parsed before anything is boxed; cap its size
// so a huge or hostile response can't exhaust memory. The largest real
// packages' documents are tens of MB.
async function readCapped(res, max) {
  if (+res.headers.get('content-length') > max) throw new HazboxError(`the registry sent more than ${max / 1e6} MB; refusing to read it`)
  const chunks = []
  let n = 0
  for await (const chunk of res.body) {
    n += chunk.length
    if (n > max) throw new HazboxError(`the registry sent more than ${max / 1e6} MB; refusing to read it`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function card(spec) {
  const at = spec.lastIndexOf('@')
  const name = at > 0 ? spec.slice(0, at) : spec
  const want = at > 0 ? spec.slice(at + 1) : 'latest'
  // The download count doesn't depend on the registry document; fetch both
  // at once. Once the document is in, the count gets 5 s more; it is dropped
  // (shown as ?) after that, or if the registry lookup fails.
  const stop = new AbortController()
  const fetched = fetch(`https://api.npmjs.org/downloads/point/last-week/${name}`, { signal: stop.signal })
    .then(r => r.json()).catch(() => ({}))
  const downloads = () => new Promise(resolve => {
    const t = setTimeout(() => resolve({}), 5000)
    t.unref()
    fetched.then(v => { clearTimeout(t); resolve(v) })
  })
  try { return await cardFrom(name, want, downloads) } finally { stop.abort() }
}

async function cardFrom(name, want, downloads) {
  const res = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2f')}`, { signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new HazboxError(`${name} not found on npm (HTTP ${res.status})`)
  const doc = JSON.parse(await readCapped(res, 100e6))
  const version = doc['dist-tags']?.[want] ?? want
  const v = doc.versions?.[version]
  if (!v) throw new HazboxError(`${name}@${want} not found`)

  const now = Date.now()
  const ordered = Object.keys(doc.versions).filter(k => doc.time?.[k]).sort((a, b) => new Date(doc.time[a]) - new Date(doc.time[b]))
  const prev = doc.versions[ordered[ordered.indexOf(version) - 1]]
  const scripts = ['preinstall', 'install', 'postinstall'].filter(s => v.scripts?.[s])
  const dl = await downloads()

  const c = {
    package: name, version,
    published: doc.time?.[version]?.slice(0, 10) ?? null,
    ageDays: doc.time?.[version] ? Math.floor((now - new Date(doc.time[version])) / DAY) : null,
    packageAgeDays: doc.time?.created ? Math.floor((now - new Date(doc.time.created)) / DAY) : null,
    publisher: v._npmUser?.name ?? null,
    previousPublisher: prev?._npmUser?.name ?? null,
    weeklyDownloads: dl.downloads ?? null,
    unpackedSize: v.dist?.unpackedSize ?? null,
    dependencies: Object.keys(v.dependencies ?? {}).length,
    installScripts: scripts,
    provenance: Boolean(v.dist?.attestations?.provenance),
    trustedPublisher: v._npmUser?.trustedPublisher?.id ?? null,
    deprecated: v.deprecated ?? null,
    repository: typeof v.repository === 'string' ? v.repository : v.repository?.url ?? null,
  }
  const w = []
  if (c.ageDays !== null && c.ageDays < 7) w.push(`this version came out ${ago(c.ageDays)}; brand-new releases carry the most risk`)
  if (c.packageAgeDays !== null && c.packageAgeDays < 30) w.push(`the package is new: first published ${ago(c.packageAgeDays)}`)
  if (c.previousPublisher && c.publisher && c.previousPublisher !== c.publisher) w.push(`published by ${c.publisher}; the previous version was published by ${c.previousPublisher}`)
  if (scripts.length) w.push(`runs install scripts: ${scripts.join(', ')}`)
  if (!c.provenance && !c.trustedPublisher) w.push('nothing ties it to its source code (no provenance)')
  if (c.weeklyDownloads !== null && c.weeklyDownloads < 1000) w.push(`few people use it: ${count(c.weeklyDownloads, 'download')} last week`)
  if (c.deprecated) w.push(`deprecated: ${c.deprecated}`)
  c.warnings = w
  return c
}

// Every string here comes from the registry, where anyone can publish
// anything. Strip control characters so text can't move the cursor and
// overwrite the warnings above the prompt.
// Also bidi overrides and zero-width characters, which can reorder or hide
// text on screen.
export const clean = v => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\u2028\u2029\ufeff]/g, ' ')
  : Array.isArray(v) ? v.map(clean)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]))
  : v

const size = n => n == null ? '?' : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} kB`

const X_HELP = `Usage: hazbox x [-y] [--json] [--offline] [--here] <package>[@version] [args...]

Shows who published a package, when, and its size. If you say yes, runs it
with npx in the box.

  -y, --yes  run without asking
  --json     print the card as JSON and stop
  --offline  no internet: only what npm already has
  --here     use exactly this folder as the project

Other options go before x: hazbox --allow api.example.com x some-cli
`

export async function main(argv, run = {}) {
  // The command as typed, for the -y hint; at: where x's own arguments start.
  const typed = process.argv.slice(2), at = typed.length - argv.length
  const f = { yes: false, json: false, offline: !!run.offline, here: !!run.here }
  while (argv[0]?.startsWith('-')) {
    const a = argv.shift()
    if (a === '-h' || a === '--help') { process.stdout.write(X_HELP); return 0 }
    if (a === '-y' || a === '--yes') f.yes = true
    else if (a === '--json') f.json = true
    else if (a === '--offline') f.offline = true
    else if (a === '--here') f.here = true
    else throw new HazboxError(`x has no option ${a}. All options: hazbox x --help`)
  }
  const spec = argv.shift()
  if (!spec) throw new HazboxError('usage: hazbox x [-y] [--json] [--offline] [--here] <package>[@version] [args...]')
  // Check the flags and the folder before fetching anything, so a refusal comes first.
  const boxOpts = { ...run, offline: f.offline, here: f.here }
  if (f.json) checkOptions(boxOpts)
  else if (['linux', 'darwin'].includes(process.platform)) {
    preflight(boxOpts)
    // npx in the box downloads the package from the registry.
    if (boxOpts.allowOnly && !f.offline && !allowed('registry.npmjs.org', boxOpts.allow ?? [])) throw new HazboxError('npx in the box needs registry.npmjs.org, which isn\'t in your --allow-only list. Add it. Nothing was run.')
  }
  if (!f.json && ['linux', 'darwin'].includes(process.platform)) findProject(process.cwd(), os.homedir(), f.here)
  const c = clean(await card(spec))
  if (f.json) { console.log(JSON.stringify(c, null, 2)); return 0 }

  const err = process.stderr
  const src = c.provenance ? 'built in public, with provenance' : c.trustedPublisher ? `trusted publishing (${c.trustedPublisher})` : 'published by hand'
  const boxed = ['linux', 'darwin'].includes(process.platform)
  const net = f.offline ? (run.localhost?.length ? `only localhost:${run.localhost.join(',')}` : 'no internet') : run.openNet ? 'the whole internet'
    : !boxed || netLimitEnforced() ? (run.allowOnly ? `only ${run.allow.join(', ')}` : ['allowed sites', ...(run.allow ?? [])].join(', ')) : 'the whole internet (pasta is missing or broken, so it can\'t be limited)'
  // What you opened up with options, so the card never says less than is true.
  const extra = [...(!f.offline ? (run.localhost ?? []).map(p => `localhost:${p}`) : []), ...(run.extraEnv ?? []).map(n => `$${n}`)]
  const row = (k, v) => `  ${dim(k.padEnd(10), err)} ${v}\n`
  err.write(`\n  ${bold(`${c.package}@${c.version}`, err)}\n\n`
    + row('Published', `${c.ageDays !== null ? `${ago(c.ageDays)}, ` : ''}by ${c.publisher ?? 'unknown'}${c.published ? dim(`  ${c.published}`, err) : ''}`)
    + row('Used', `${c.weeklyDownloads != null ? count(c.weeklyDownloads, 'download') : 'unknown downloads'} a week`)
    + row('Size', `${size(c.unpackedSize)}, ${count(c.dependencies, 'dependency', 'dependencies')}`)
    + row('Source', `${src}${c.repository ? dim(`  ${c.repository.replace(/^git\+/, '').replace(/\.git$/, '')}`, err) : ', no repo listed'}`)
    + row('Can reach', boxed ? `this project, ${[net, ...extra].join(', ')}\n${' '.repeat(13)}(not your keys or logins)` : 'EVERYTHING: hazbox can only box commands on Linux and macOS')
    + '\n' + (c.warnings.length ? c.warnings.map(x => `  ${yellow('!', err)} ${x}\n`).join('') : `  ${green('✓', err)} No warnings\n`) + '\n')
  if (!boxed) return 0
  if (!f.yes) {
    if (!process.stdin.isTTY) throw new HazboxError(`nobody is here to answer, so nothing was run. If the card looks right, add -y:\n  ${['hazbox', ...typed.slice(0, at), '-y', ...typed.slice(at)].map(quote).join(' ')}`)
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr })
    const ans = (await rl.question('  Run it in the box? [y/N] ')).trim().toLowerCase()
    rl.close()
    if (ans !== 'y' && ans !== 'yes') { run.emit?.({ event: 'error', message: 'you said no at the prompt; nothing was run' }); err.write('  Nothing was run.\n'); return 1 }
  }
  // npx --offline: use the cache only, instead of retrying the network.
  return runBox(['npx', '--yes', ...(f.offline ? ['--offline'] : []), `${c.package}@${c.version}`, ...argv], boxOpts)
}
