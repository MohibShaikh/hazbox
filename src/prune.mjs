// hazbox prune: delete the box state (home, caches, tmp) of projects that
// no longer exist, or of every project with --all.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { dataDir, liveProjects, HazboxError } from './run.mjs'
import { count, nearest } from './ui.mjs'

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
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(`Usage: hazbox prune [--all] [--dry-run]

Deletes what hazbox keeps for projects that no longer exist (caches, logins
made inside the box).

  --dry-run  show what would go, delete nothing
  --all      every project, agent logins included
`)
    return 0
  }
  const all = args.includes('--all')
  const dry = args.includes('--dry-run')
  const bad = args.filter(a => a !== '--all' && a !== '--dry-run')
  if (bad.length) throw new HazboxError(`prune has no option ${bad[0]}.${nearest(bad[0], ['--all', '--dry-run', '--help']) ? ` Did you mean ${nearest(bad[0], ['--all', '--dry-run', '--help'])}?` : ''} All options: hazbox prune --help`)
  const root = path.join(dataDir(), 'projects')
  const live = liveProjects()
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
    if (live.has(project)) { kept++; continue }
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
  console.log(`${dry ? 'Would free' : 'Freed'} ${mb(freed)} from ${count(n, all ? 'project' : 'deleted project')}. Kept ${kept}${all ? ' with a box running' : ''}.${failed ? ` Couldn't remove ${failed}.` : ''}`)
  if (!all && kept) console.log(`${unknown ? `${unknown} of those are from an older hazbox that didn't record the project. ` : ''}To clear every project, logins made in the box included: hazbox prune --all`)
  return failed ? 1 : 0
}
