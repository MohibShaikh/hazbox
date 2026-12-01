// hazbox prune: delete the box state (home, caches, tmp) of projects that
// no longer exist, or of every project with --all.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { dataDir } from './run.mjs'

// Code in the box can leave folders without permissions in its box home;
// restore them so removal can't be stopped.
function remove(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {
    spawnSync('chmod', ['-R', 'u+rwx', dir])
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function du(p) {
  let n = 0
  const walk = d => {
    let ents
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) walk(f)
      else try { n += fs.lstatSync(f).blocks * 512 } catch {}
    }
  }
  walk(p)
  return n
}
const mb = n => `${(n / 1e6).toFixed(0)} MB`

export function main(args) {
  const all = args.includes('--all')
  const dry = args.includes('--dry-run')
  const bad = args.filter(a => a !== '--all' && a !== '--dry-run')
  if (bad.length) { console.error(`usage: hazbox prune [--all] [--dry-run]`); return 2 }
  const root = path.join(dataDir(), 'projects')
  let freed = 0, n = 0, kept = 0, unknown = 0, failed = 0
  for (const h of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = path.join(root, h)
    let project = ''
    try { project = fs.readFileSync(path.join(dir, 'project'), 'utf8').trim() } catch {}
    // State from before hazbox recorded its project is kept: it may belong
    // to a project that still exists.
    if (!project) unknown++
    const gone = project && !fs.existsSync(project)
    if (!all && !gone) { kept++; continue }
    // A run of this project is still going (its lock names a live process).
    const lockPid = +(() => { try { return fs.readFileSync(path.join(dir, 'layers.lock'), 'utf8') } catch { return '' } })()
    if (lockPid && (() => { try { process.kill(lockPid, 0); return true } catch (e) { return e.code === 'EPERM' } })()) { kept++; continue }
    const size = du(dir)
    const label = project || `(unknown project) ${h}`
    if (!dry) {
      try { remove(dir) } catch (e) { console.error(`couldn't remove ${dir}: ${e.message}`); failed++; continue }
    }
    console.log(`${dry ? 'would remove' : 'removed'} ${mb(size).padStart(7)}  ${label}`)
    freed += size
    n++
  }
  console.log(`${dry ? 'would free' : 'freed'} ${mb(freed)} from ${n} project${n === 1 ? '' : 's'}${all ? '' : ' that no longer exist'}; kept ${kept}${failed ? `; ${failed} couldn't be removed` : ''}`)
  if (!all && kept) console.log(`kept: projects still on disk${unknown ? `, and ${unknown} from an older hazbox that didn't record its project` : ''}. --all removes every project's box state, agent logins included.`)
  return failed ? 1 : 0
}
