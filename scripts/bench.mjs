// Wrapper overhead: the same command bare and inside hazbox, alternating,
// median of N runs each. Usage: node scripts/bench.mjs [runs] [-- cmd...]
// Run it from a project. Default command: `node -e 0`.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/hazbox.mjs')
const argv = process.argv.slice(2)
const sep = argv.indexOf('--')
const runs = Number(argv[0] && sep !== 0 ? argv[0] : 15)
const cmd = sep >= 0 ? argv.slice(sep + 1) : ['node', '-e', '0']

const time = (file, args) => {
  const t = process.hrtime.bigint()
  const r = spawnSync(file, args, { stdio: 'ignore' })
  if (r.status !== 0) throw new Error(`${file} ${args.join(' ')} exited ${r.status}`)
  return Number(process.hrtime.bigint() - t) / 1e6
}
const median = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1] }

time(cmd[0], cmd.slice(1)); time(process.execPath, [BIN, ...cmd]) // warm caches
const bare = [], boxed = []
for (let i = 0; i < runs; i++) {
  bare.push(time(cmd[0], cmd.slice(1)))
  boxed.push(time(process.execPath, [BIN, ...cmd]))
}
const b = median(bare), h = median(boxed)
console.log(JSON.stringify({ cmd: cmd.join(' '), runs, bareMs: +b.toFixed(1), hazboxMs: +h.toFixed(1), overheadMs: +(h - b).toFixed(1), overheadPct: +((h / b - 1) * 100).toFixed(1) }))
