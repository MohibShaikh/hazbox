// hazbox run: run a command where only the current project is visible.
// Linux, via bubblewrap.
//
// Hidden: the real home, all of /run (ssh-agent, D-Bus system and session
// buses, docker, snapd, CUPS and every other daemon socket), /tmp, /var/tmp,
// /dev/shm, other processes, and every env var not on a short allowlist.
// Mounted back: the project (read-write), its .git (read-only unless
// --git-write), toolchains (read-only), DNS config.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { seccompFilter } from './seccomp.mjs'
import { allowList, startProxy, proxyEnv, blockReporter } from './proxy.mjs'
import { openEvents, eventWriter } from './events.mjs'
import { nearest } from './ui.mjs'

// Agents' own instructions and skills, mounted read-only when the command
// is that agent, so it behaves as it does outside. Never their logins,
// settings (hooks) or MCP config.
export const AGENT_FILES = {
  claude: ['.claude/CLAUDE.md', '.claude/skills', '.claude/agents', '.claude/commands', '.codex/AGENTS.md'],
  codex: ['.codex/AGENTS.md', '.codex/prompts', '.codex/skills'],
}
export const ENV_ALLOW = ['USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'TZ', 'NODE_ENV', 'CI', 'EDITOR']
// Toolchains that live in $HOME. Read-only, so code inside can't replace a
// CLI you later run outside. Only these dirs, never their parents
// (~/.cargo also holds credentials.toml).
export const TOOL_DIRS = ['.opencode/bin', '.local/bin', '.local/share/fnm', '.nvm/versions', '.volta', '.local/share/pnpm', '.bun/bin', '.deno/bin',
  '.blood/bin', '.blood/default', '.blood/toolchains',
  '.pyenv', '.local/share/uv/python', '.local/share/uv/tools', '.local/share/claude/versions', '.local/share/fastshim', '.cargo/bin', '.rustup', 'go/bin', '.local/go', '.sdkman/candidates']
// Never treat these as a project: mounting them read-write would hand the
// box the secrets they hold.
const HOME_DENY = ['.ssh', '.gnupg', '.aws', '.azure', '.config', '.kube', '.docker', '.npm', '.cargo', '.codex', '.claude',
  '.local', '.password-store', '.mozilla', '.pki', '.var', '.cache', 'Library']
const MAC = process.platform === 'darwin'
const SYSTEM_DENY = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/boot', '/proc', '/sys', '/dev', '/run', '/var', '/root', '/snap',
  ...(MAC ? ['/System', '/Library', '/Applications', '/private', '/opt', '/cores'] : [])]
// Temp folders where a project of its own is fine (the folder itself isn't).
const TEMP_OK = ['/var/tmp', '/private/tmp', '/private/var/tmp', '/private/var/folders']
const MARKERS = ['package.json', 'Cargo.toml', 'pyproject.toml', 'go.mod', 'deno.json', 'deno.jsonc', 'requirements.txt', 'package.blood',
  'Gemfile', 'composer.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'CMakeLists.txt', 'Makefile', 'flake.nix']

export class HazboxError extends Error {}

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : ''
}

// Runs a helper without waiting for it: resolves to its exit status (null if
// it couldn't start) and stdout. Helpers that don't depend on each other run
// side by side.
function capture(file, args, opts) {
  return new Promise(resolve => {
    const c = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], ...opts })
    let stdout = ''
    c.stdout?.setEncoding('utf8').on('data', d => { stdout += d })
    c.on('error', () => resolve({ status: null, stdout: '' }))
    c.on('close', status => resolve({ status, stdout }))
  })
}

// user.name and user.email in one git call.
const IDENTITY = ['config', '--get-regexp', '^user\\.(name|email)$']
export const gitIdentity = cwd => parseIdentity(git(IDENTITY, cwd))
function parseIdentity(out) {
  const get = k => out.split('\n').filter(l => l.startsWith(`user.${k} `)).pop()?.slice(k.length + 6) ?? ''
  return { name: get('name'), email: get('email') }
}

export function within(p, dir) { return p === dir || p.startsWith(dir + path.sep) }
export function exists(p) { try { fs.lstatSync(p); return true } catch { return false } }
export function readTrim(p) { try { return fs.readFileSync(p, 'utf8').trim() } catch { return '' } }
// The native call also gives macOS's stored letter case.
export function real(p) { try { return fs.realpathSync.native(p) } catch { return '' } }
function isEmptyDir(p) { try { return fs.readdirSync(p).length === 0 } catch { return false } }

// hazbox's own state, outside anything the box can write. Not
// XDG_DATA_HOME: an env var could put it inside a project, where code in
// the box could swap the box home for a link to the real one.
export function dataDir() { return path.join(os.homedir(), '.local/share/hazbox') }
export function stateDir(project) {
  return path.join(dataDir(), 'projects', crypto.createHash('sha256').update(project).digest('hex').slice(0, 16))
}
// mkdir -p, then refuse anything that isn't a plain directory: hazbox
// mounts these, so a symlink would mount wherever it points.
// Private to you (0700): other users on the machine mustn't plant files in
// a box home or replace the git wrapper.
export function ownDir(p) {
  fs.mkdirSync(p, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(p)
  if (!st.isDirectory()) throw new HazboxError(`${p} is not a plain directory. Refusing to mount it.`)
  if (st.mode & 0o077) fs.chmodSync(p, 0o700)
  return p
}

// The project is the nearest folder above cwd (below home) that holds a .git,
// else the nearest one with a project file. Without either, the caller must
// say --here. This deliberately doesn't ask git: its answer follows
// core.worktree, which code in an earlier run could have written.
// macOS file names ignore letter case: .GIT is .git there.
const fold = p => MAC ? p.toLowerCase() : p
const isGitDir = d => fold(path.basename(d)) === '.git' || (exists(path.join(d, 'HEAD')) && (exists(path.join(d, 'objects')) || exists(path.join(d, 'commondir'))))

// Folders compared by what they are on disk (device and inode), not by how
// their path is spelled: letter case on macOS, Unicode forms, or a symlink
// to the same folder all give the same identity.
const ident = p => { try { const st = fs.statSync(p, { bigint: true }); return `${st.dev}:${st.ino}` } catch { return '' } }
function identChain(p) {
  const ids = new Set()
  for (let d = p; ; d = path.dirname(d)) { const i = ident(d); if (i) ids.add(i); if (d === path.dirname(d)) break }
  return ids
}
// Whether `inner`, wherever it really is, is `outer` or inside it.
export function holds(outer, inner) {
  const o = ident(outer), r = real(inner)
  return !!o && !!r && identChain(r).has(o)
}
const same = (a, b) => { const i = ident(a); return !!i && i === ident(b) }

export function findProject(cwd, HOME, here = false) {
  cwd = fs.realpathSync.native(cwd)
  const home = fs.realpathSync.native(HOME)
  let project = '', marker = ''
  // --here: exactly this folder, even inside a bigger project.
  if (here) project = cwd
  else for (let d = cwd; d !== home && d !== '/'; d = path.dirname(d)) {
    if (exists(path.join(d, '.git'))) { project = d; break }
    if (!marker && MARKERS.some(m => exists(path.join(d, m)))) marker = d
  }
  project ||= marker
  // An empty folder has nothing to expose, so it can be the project as is
  // (scaffolders like create-vite start in one).
  if (!project && isEmptyDir(cwd)) project = cwd
  // A git dir (or a folder in one) is never a project: the box would write
  // the hooks and config that git outside runs.
  for (let d = project; d && d !== '/'; d = path.dirname(d)) {
    if (isGitDir(d))
      throw new HazboxError(`refusing to expose ${project}: it is ${d === project ? '' : 'inside '}a git dir, whose hooks and config git runs outside the box. Run from the project folder instead.`)
  }
  if (!project) {
    throw new HazboxError(`${cwd} doesn't look like a project (no git repo or project file such as package.json). Nothing was run.\n\n  ${holds(cwd, home) ? 'Go to a project folder first:  cd my-project' : 'If this is the right folder, add --here:  hazbox --here <command>'}`)
  }
  // A short list of folders that are never a project, against accidents.
  // Running hazbox in a folder is what picks it; anything a folder holds,
  // including files linked into it from elsewhere, the box gets.
  const tmp = real(os.tmpdir())
  const shared = ['/tmp', '/var/tmp', '/dev/shm', '/private/tmp', '/private/var/tmp', '/Users/Shared', tmp, ...(MAC && tmp ? [path.dirname(tmp)] : [])]
  if (shared.some(d => same(d, project))) throw new HazboxError(`refusing to expose ${project}: it's shared by every program on this machine. Make a folder inside it.`)
  // macOS per-user temp roots: /private/var/folders/xx/<id>/{T,C,0}.
  const folders = ident('/private/var/folders')
  if (MAC && folders && [project, path.dirname(project), path.dirname(path.dirname(project))].some(d => ident(path.dirname(d)) === folders)) throw new HazboxError(`refusing to expose ${project}: it's a temp folder other programs of yours use. Make a folder inside it.`)
  // Where drives get mounted: a drive plugged in later would land inside.
  if (['/mnt', '/media', '/Volumes', path.join('/media', os.userInfo().username)].some(d => same(d, project))) throw new HazboxError(`refusing to expose ${project}: drives get mounted there. Use a folder on the drive instead.`)
  if (same(project, '/') || holds(project, home)) throw new HazboxError(`refusing to expose ${project}: it contains your home directory`)
  // Credential and toolchain folders, wherever they really are (~/.ssh may
  // be a link into a dotfiles repo), either way round.
  for (const [list, what] of [[HOME_DENY, 'holds credentials or app data'], [TOOL_DIRS, 'holds programs you run outside the box']]) {
    for (const d of list) {
      const p = path.join(home, d)
      if (holds(project, p) || holds(p, project)) throw new HazboxError(`refusing to expose ${project}: ~/${d} ${what}`)
    }
  }
  for (const d of SYSTEM_DENY) if (holds(d, project) && !TEMP_OK.some(t => !same(t, project) && holds(t, project))) throw new HazboxError(`refusing to expose system directory ${project}`)
  return project
}

// layers: where this run's cache overlay layers go. Normally the project's
// own, kept between runs; a throwaway dir while another run of the same
// project holds them (overlayfs doesn't allow two mounts on one upper).
export function buildArgs({ cwd = process.cwd(), offline = false, extraEnv = [], env = process.env, here = false, gitWrite = false, overlay = false, layers, pasta = false, agent = '' } = {}) {
  if (process.platform !== 'linux') throw new HazboxError('hazbox run supports Linux and macOS. Nothing was run.')
  const HOME = os.homedir()
  const project = findProject(cwd, HOME, here)

  // Per-project home and /tmp, kept between runs so caches stay warm (Node's
  // compile cache lives in /tmp). Per project, so one project can't plant
  // files another project's runs will load.
  const data = real(ownDir(dataDir()))
  if (holds(data, project) || holds(project, data)) throw new HazboxError(`refusing to run: hazbox keeps its state in ${data}, which overlaps the project ${project}`)
  const state = ownDir(stateDir(project))
  const fakeHome = ownDir(path.join(state, 'home'))
  const fakeTmp = ownDir(path.join(state, 'tmp'))
  const emptyFile = path.join(state, 'empty')
  if (!exists(emptyFile)) fs.writeFileSync(emptyFile, '')
  plain(emptyFile, 'file')
  // So `hazbox prune` knows which project this state belongs to.
  if (readTrim(path.join(state, 'project')) !== project) fs.writeFileSync(path.join(state, 'project'), project)
  layers ??= state

  const a = [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    // Names of the keys in your session keyring (contents are blocked by
    // the seccomp filter).
    '--ro-bind', emptyFile, '/proc/keys', '--ro-bind', emptyFile, '/proc/key-users',
    // Every daemon socket on the machine lives under /run (or /var/run,
    // which points there). A read-only mount doesn't stop connect(), so
    // replace the whole tree and put back only what name lookups need.
    '--tmpfs', '/run',
    // How a hazbox run inside the box knows it's inside one. A mount point,
    // so code in the box can't remove it.
    '--ro-bind', emptyFile, '/run/hazbox-box',
    '--bind', fakeTmp, '/tmp',
    '--tmpfs', '/var/tmp',
    '--tmpfs', '/home',
    // Mounted drives (USB sticks, other disks).
    ...['/media', '/mnt'].filter(d => fs.existsSync(d)).flatMap(d => ['--tmpfs', d]),
    '--bind', fakeHome, HOME,
  ]
  for (const f of ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf']) {
    try {
      const real = fs.realpathSync(f)
      // In pasta's network, your loopback resolver (often 127.0.0.53) isn't
      // reachable; `pasta` is the list of nameservers to use instead.
      if (pasta && f === '/etc/resolv.conf') {
        const own = path.join(state, 'resolv.conf')
        const keep = readTrim(real).split('\n').filter(l => /^\s*(search|domain|options)\b/.test(l))
        fs.writeFileSync(own, [...pasta.map(a => `nameserver ${a}`), ...keep, ''].join('\n'))
        a.push('--ro-bind', own, real)
      } else if (within(real, '/run')) a.push('--ro-bind', real, real)
    } catch {}
  }
  // Normally root-only; hide them in case the host's permissions are wrong.
  for (const f of ['/etc/shadow', '/etc/gshadow', '/etc/shadow-', '/etc/gshadow-']) if (fs.existsSync(f)) a.push('--ro-bind', '/dev/null', f)

  // The node running hazbox, when the box can't see it otherwise: its whole
  // install (npm included) if it sits in a toolchain dir, else the binary
  // alone. Never the folder around a loose binary: for ~/bin/node that
  // would be your home.
  const nodeRoot = path.dirname(path.dirname(process.execPath))
  if ([HOME, '/home', '/tmp', '/run', '/var/tmp'].some(d => within(process.execPath, d))) {
    if (TOOL_DIRS.some(d => within(nodeRoot, path.join(HOME, d)) && nodeRoot !== path.join(HOME, d))) a.push('--ro-bind', nodeRoot, nodeRoot)
    else a.push('--ro-bind', process.execPath, process.execPath)
  }
  const bins = [path.dirname(process.execPath)]
  for (const d of TOOL_DIRS) {
    const p = path.join(HOME, d)
    if (fs.existsSync(p)) a.push('--ro-bind', p, p)
  }
  // Package caches: the box reads your warm cache through an overlay, and
  // its writes go to a per-project layer, so nothing it writes reaches your
  // cache or another project. Needs bwrap 0.10+.
  const cache = (dir, name) => {
    ownDir(layers)
    const upper = ownDir(path.join(ownDir(path.join(layers, name)), 'upper'))
    const work = ownDir(path.join(layers, name, 'work'))
    a.push('--overlay-src', dir, '--overlay', upper, work, dir)
  }
  const npmCache = path.join(HOME, '.npm/_cacache')
  if (overlay && fs.existsSync(npmCache)) cache(npmCache, 'npm-cache')
  // pnpm keeps its store inside its (read-only) home, so it always needs a
  // writable store there: an overlay on yours, else an empty one per project.
  const pnpmStore = path.join(HOME, '.local/share/pnpm/store')
  if (fs.existsSync(path.dirname(pnpmStore))) {
    fs.mkdirSync(pnpmStore, { recursive: true })
    if (overlay) cache(pnpmStore, 'pnpm-cache')
    else {
      const own = ownDir(path.join(state, 'pnpm-store'))
      a.push('--bind', own, pnpmStore)
    }
  }
  // Keep PATH entries that are visible inside: system dirs and the toolchain
  // dirs above. Drop per-shell dirs under /run and anything else in $HOME.
  for (const p of (env.PATH || '').split(':')) {
    // A relative entry (bin, .) names a folder in the project.
    if (!p || !path.isAbsolute(p) || bins.includes(p)) continue
    const tool = TOOL_DIRS.some(d => within(p, path.join(HOME, d)))
    if (!tool && (within(p, HOME) || within(p, '/run') || within(p, '/tmp') || within(p, '/var/tmp'))) continue
    bins.push(p)
  }
  for (const p of ['/usr/local/bin', '/usr/bin', '/bin']) if (!bins.includes(p)) bins.push(p)

  for (const f of AGENT_FILES[agent] ?? []) {
    const p = path.join(HOME, f)
    if (fs.existsSync(p)) a.push('--ro-bind', p, p)
  }

  // Pins: for each mount whose source sits where another box could swap it
  // for a symlink (the project, its git dirs), the device and inode hazbox
  // checked. The box compares them after mounting, before the command runs.
  const pins = []
  // lstat, not stat: a pin must be the folder or file itself. If it was
  // swapped for a symlink since hazbox checked it, refuse.
  const pin = p => {
    const st = fs.lstatSync(p)
    if (st.isSymbolicLink()) throw new HazboxError(`${p} became a symlink while the box was being set up. Something may be tampering with it; nothing was run.`)
    pins.push({ path: p, mount: `${mountinfoEscape(p)} ${mountinfoEscape(mountRoot(p))}`, id: `${st.dev}:${st.ino}` })
  }
  a.push('--bind', project, project)
  pin(project)
  const gm = gitMounts(project, gitWrite, pin)
  a.push(...gm)
  // git refuses to write a read-only .git with a bare "Read-only file
  // system". A wrapper says why and what to do, which agents need most.
  const realGit = !gitWrite && gm.length && findGit(bins, project)
  if (realGit) {
    const dir = ownDir(path.join(state, 'bin'))
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh
${JSON.stringify(realGit)} "$@"; s=$?
if [ $s -ne 0 ]; then for a in "$@"; do case "$a" in
  add|commit|checkout|switch|restore|stash|merge|rebase|reset|pull|fetch|cherry-pick|revert|tag|branch|am|apply|rm|mv|clean|gc|prune|worktree|submodule)
    echo "hazbox: .git is read-only in the box, so git can't change it. To let commands inside commit, run: hazbox --git-write <command>" >&2; break;;
esac; done; fi
exit $s
`, { mode: 0o755 })
    a.push('--ro-bind', dir, '/run/hazbox/bin')
    bins.unshift('/run/hazbox/bin')
  }

  a.push('--chdir', fs.realpathSync(cwd), '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent')
  // The box's environment goes to bwrap as its environment, not as
  // --setenv arguments: a process's arguments are readable by every user
  // on the machine, its environment only by you.
  const boxEnv = { HOME, PATH: bins.join(':'), HAZBOX: '1' }
  for (const k of [...ENV_ALLOW, ...extraEnv]) if (env[k] != null) boxEnv[k] = env[k]
  // A fresh box home has no npm state, so npm would announce updates on
  // every first run.
  if (!extraEnv.includes('NPM_CONFIG_UPDATE_NOTIFIER')) boxEnv.NPM_CONFIG_UPDATE_NOTIFIER = 'false'
  if (offline) a.push('--unshare-net')
  // Inside pasta's namespace we're root; map back to your own uid and gid.
  else if (pasta) a.push('--unshare-user', '--uid', String(process.getuid()), '--gid', String(process.getgid()))
  // bwrap creates missing mount points, following symlinks on the way
  // (CVE-2026-87766, fixed in bwrap 0.12; some distro builds don't carry the
  // fix). Mount points under the box home or /tmp sit in folders the box
  // writes, so a symlink planted there could make bwrap create files on the
  // host. Remove any symlink on the way to a mount point first.
  for (const dest of mountDests(a)) {
    for (const [inside, host] of [[HOME, fakeHome], ['/tmp', fakeTmp]]) {
      if (dest === inside || !within(dest, inside)) continue
      let cur = host
      for (const part of path.relative(inside, dest).split(path.sep)) {
        cur = path.join(cur, part)
        let st
        try { st = fs.lstatSync(cur) } catch { break }
        if (st.isSymbolicLink()) { fs.rmSync(cur); break }
      }
    }
  }
  return { args: a, project, state, env: boxEnv, pins }
}

// Host git later runs whatever .git tells it to: hooks, core.fsmonitor and
// other config commands, or a whole other git dir through `commondir`. So by
// default every git dir the project uses is read-only inside the box, and
// `.git` is a mount point, which also stops it being renamed and replaced.
// git status, diff and log still work; commits need --git-write.
// How /proc/self/mountinfo shows a path: space, tab, newline and backslash
// as octal escapes.
function mountinfoEscape(p) { return p.replace(/[ \t\n\\]/g, c => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0')) }
// The path of p inside its filesystem, as a bind mount of p shows it in
// mountinfo's "root" field: the root of the host mount p is on, plus the
// rest of p.
function mountRoot(p) {
  let best = null
  for (const line of readTrim('/proc/self/mountinfo').split('\n')) {
    const f = line.split(' ')
    const mp = f[4]?.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
    const root = f[3]?.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
    if (mp && within(p, mp) && (!best || mp.length >= best.mp.length)) best = { mp, root }
  }
  if (!best) return p
  return path.posix.join(best.root, path.relative(best.mp, p))
}

// Where bwrap will mount something, from its arguments.
function mountDests(a) {
  const out = []
  for (let i = 0; i < a.length; i++) {
    if (['--bind', '--ro-bind', '--dev-bind'].includes(a[i])) out.push(a[i + 2])
    else if (['--tmpfs', '--dev', '--proc'].includes(a[i])) out.push(a[i + 1])
    else if (a[i] === '--overlay') out.push(a[i + 3])
  }
  return out
}

// Mounts for the project's git dirs. Every mount here gets a pin: its
// device and inode, which the box checks before the command runs (see run).
function gitMounts(project, gitWrite, pin) {
  const m = []
  const found = gitDirs(project)
  if (!found) return m
  const { dotgit, dirs } = found
  const bind = (flag, p) => { m.push(flag, p, p); pin(p) }
  if (!gitWrite) {
    bind('--ro-bind', dotgit)
    for (const g of dirs) if (!within(g, project)) bind('--ro-bind', g)
    return m
  }
  // --git-write: git dirs are writable, but stay mount points (no rename),
  // and what git runs or reads as settings stays read-only: hooks, config,
  // config.worktree, and the git dirs of submodules and of other
  // worktrees. Everything mounted here sits in a folder an earlier run
  // could write, so a symlink is refused: a planted `.git/hooks -> ~` would
  // otherwise mount your real home into the box.
  bind(fs.lstatSync(dotgit).isDirectory() ? '--bind' : '--ro-bind', dotgit)
  // A worktree's own git dir sits inside the main repo's worktrees/ folder:
  // mount the main repo first, then the worktree's own dir on top of it.
  const ordered = [...dirs].sort((x, y) => x.length - y.length)
  for (const g of ordered) {
    if (!within(g, project)) bind('--bind', g)
    const hooks = path.join(g, 'hooks')
    if (!exists(hooks) && !exists(path.join(g, 'commondir'))) fs.mkdirSync(hooks)
    if (exists(hooks)) bind('--ro-bind', plain(hooks, 'dir'))
    const config = path.join(g, 'config')
    if (exists(config)) bind('--ro-bind', plain(config, 'file'))
    // git reads config.worktree when extensions.worktreeConfig is on; an
    // empty one pinned read-only keeps the box from writing one.
    const wtConfig = path.join(g, 'config.worktree')
    if (!exists(wtConfig)) fs.writeFileSync(wtConfig, '', { flag: 'wx' })
    bind('--ro-bind', plain(wtConfig, 'file'))
    // Submodules' git dirs and other worktrees' git dirs stay read-only.
    // To commit inside one, run hazbox from it.
    for (const sub of ['modules', 'worktrees']) {
      const d = path.join(g, sub)
      if (exists(d)) bind('--ro-bind', plain(d, 'dir'))
    }
    const own = ordered.find(x => x !== g && within(x, path.join(g, 'worktrees')))
    if (own) bind('--bind', own)
  }
  return m
}
// A real file or folder at p, not a symlink, and not reached through one.
export function plain(p, kind) {
  const st = fs.lstatSync(p)
  const ok = kind === 'dir' ? st.isDirectory() : st.isFile()
  if (!ok || real(p) !== path.resolve(p)) throw new HazboxError(`${p} should be a plain ${kind === 'dir' ? 'folder' : 'file'} but isn't (a symlink?). Something in the project may have planted it; check it, then rerun.`)
  return p
}

// The git dirs the project uses, read from the files rather than from git,
// and checked: a `.git` file written by an earlier run could point at any
// other repo on the machine.
export function gitDirs(project) {
  const dotgit = path.join(project, '.git')
  let st
  try { st = fs.lstatSync(dotgit) } catch { return null }
  if (st.isDirectory()) {
    if (exists(path.join(dotgit, 'commondir'))) throw new HazboxError(`${dotgit}/commondir exists. git only puts that file in worktree dirs, and it can send git to another repo's config. Check it and remove it, then rerun.`)
    return { dotgit, dirs: [dotgit] }
  }
  if (!st.isFile()) throw new HazboxError(`${dotgit} is a symlink; refusing to guess where it leads.`)
  const ptr = readTrim(dotgit).match(/^gitdir: (.+)$/)?.[1]
  const gd = ptr && real(path.resolve(project, ptr))
  if (!gd) throw new HazboxError(`${dotgit} doesn't point at a git dir.`)
  // A worktree: its git dir names this .git file as its own, and sits in the
  // worktrees/ folder of the repo it names as common.
  const back = readTrim(path.join(gd, 'gitdir'))
  if (back && real(path.resolve(gd, back)) === real(dotgit)) {
    const common = real(path.resolve(gd, readTrim(path.join(gd, 'commondir')) || '..'))
    if (common && within(gd, path.join(common, 'worktrees'))) return { dotgit, dirs: [gd, common] }
  }
  // A submodule: its git dir sits inside the .git/modules of a folder
  // above, and its own config (which git writes when it adds the
  // submodule) names this project as its worktree. A .git file planted by
  // an earlier run can point anywhere, but can't change that config.
  const wt = spawnSync('git', ['config', '--file', path.join(gd, 'config'), 'core.worktree'], { encoding: 'utf8' }).stdout.trim()
  const ownsProject = wt && real(path.resolve(gd, wt)) === real(project)
  for (let d = path.dirname(project); d !== '/'; d = path.dirname(d)) {
    const modules = path.join(real(d), '.git', 'modules')
    if (gd !== modules && within(gd, modules) && ownsProject) return { dotgit, dirs: [gd] }
  }
  throw new HazboxError(`${dotgit} points at ${gd}, which isn't a worktree or submodule of this project. Refusing.`)
}

// The git the box would run anyway, from the PATH entries the box keeps
// (system dirs and read-only toolchains), never one the box can replace.
export function findGit(bins, project) {
  for (const d of bins) {
    const g = path.join(d, 'git')
    if (path.isAbsolute(d) && !within(d, project) && !d.startsWith('/run/') && /^[\w/.+-]+$/.test(g) && fs.existsSync(g)) return g
  }
  return null
}
export function findBin(name, dirs = ['/usr/bin', '/usr/local/bin', '/bin']) {
  for (const d of dirs) if (fs.existsSync(`${d}/${name}`)) return `${d}/${name}`
  return null
}
const findBwrap = () => findBin('bwrap')
// The command that installs what hazbox needs, for this Linux.
export function installHint() {
  if (findBin('pacman')) return 'sudo pacman -S bubblewrap passt'
  if (findBin('dnf')) return 'sudo dnf install bubblewrap passt'
  if (findBin('zypper')) return 'sudo zypper install bubblewrap passt'
  return 'sudo apt install bubblewrap passt'
}

// The box's own network, from pasta (the passt package): the internet works,
// but nothing listening on your localhost is reachable, abstract unix
// sockets are separate, and ports the box listens on (dev servers) are
// forwarded to your localhost. IPv4 only: with IPv6 too, a browser's try on
// ::1 reaches pasta and gets dropped instead of falling back to 127.0.0.1.
const PASTA_DNS = '169.254.1.1'
// Older pasta (Ubuntu 24.04 ships one from 2024-02) lacks --dns-host and
// --host-lo-to-ns-lo; use them only where they exist.
function pastaFeatures(bin) {
  const h = spawnSync(bin, ['--help'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } })
  const text = `${h.stdout}${h.stderr}`
  return { dnsHost: text.includes('--dns-host'), hostLo: text.includes('--host-lo-to-ns-lo') }
}
const nameservers = file => [...readTrim(file).matchAll(/^\s*nameserver\s+(\d+\.\d+\.\d+\.\d+)\s*$/gm)].map(m => m[1])
// DNS inside pasta's network. With --dns-host, queries to PASTA_DNS go to
// your own resolver (often systemd-resolved on 127.0.0.53), which keeps
// per-network DNS working. Without it, the box asks your upstream servers
// directly, since nothing on your loopback is reachable from the box.
function boxNameservers(feat) {
  if (feat.dnsHost) return [PASTA_DNS]
  const direct = nameservers('/etc/resolv.conf').filter(a => !a.startsWith('127.'))
  return direct.length ? direct : nameservers('/run/systemd/resolve/resolv.conf').filter(a => !a.startsWith('127.'))
}
function pastaArgs(feat, localPorts = [], forward = 'auto') {
  const dns = nameservers('/etc/resolv.conf')[0]
  return ['-4', '--config-net', '--quiet', '-t', forward, '-u', 'none', '-T', localPorts.length ? localPorts.join(',') : 'none', '-U', 'none',
    '--no-map-gw', ...(feat.hostLo ? ['--host-lo-to-ns-lo'] : []),
    // Without --dns-host, naming the upstream server also stops pasta
    // printing "Couldn't get any nameserver address" on every run.
    ...(feat.dnsHost ? ['--dns-forward', PASTA_DNS, ...(dns ? ['--dns-host', dns] : [])] : boxNameservers(feat).slice(0, 1).flatMap(a => ['-D', a]))]
}
// Services bound to all interfaces would still answer on this machine's
// other addresses, and containers on its bridges at theirs. Inside pasta's
// namespace, before the box starts, those get routed nowhere: every local
// address, including interfaces that are down, and the whole subnet of
// every interface except the one with the default route (your LAN, which
// stays reachable like the internet). Code in the box can't change routes:
// it has no capabilities in that namespace. Addresses that appear after
// the box starts (a VPN connecting) aren't covered.
async function hostBlocks(ip) {
  if (!ip) return []
  const r = await capture(ip, ['-4', '-o', 'addr', 'show'])
  if (r.status !== 0) throw new HazboxError(`couldn't list this machine's addresses (${ip} addr show failed), so they can't be made unreachable. Nothing was run.`)
  const out = r.stdout
  const def = readTrim('/proc/net/route').split('\n').slice(1).map(l => l.trim().split(/\s+/)).find(f => f[1] === '00000000')?.[0]
  const blocks = new Set()
  for (const line of out.split('\n')) {
    const m = line.match(/^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+)\/(\d+)/)
    if (!m || m[2].startsWith('127.')) continue
    const [, dev, addr, len] = m
    blocks.add(`${addr}/32`)
    if (dev !== def && +len > 0) {
      const n = addr.split('.').reduce((v, o) => v * 256 + +o, 0)
      const net = n - (n % 2 ** (32 - len))
      blocks.add(`${[24, 16, 8, 0].map(sh => Math.floor(net / 2 ** sh) % 256).join('.')}/${len}`)
    }
  }
  return [...blocks]
}

export async function run(cmd, opts = {}) {
  preflight(opts)
  opts.emit ??= openEventsFor(opts)
  if (MAC) return (await import('./mac.mjs')).runMac(cmd, opts)
  if (process.platform !== 'linux') throw new HazboxError(`hazbox run supports Linux and macOS; this is ${process.platform}. Nothing was run.`)
  const bwrap = findBwrap()
  if (!bwrap) throw new HazboxError(`bubblewrap is not installed, and hazbox builds the box with it. Nothing was run.\n\n  Install it, then run the same command again:\n    ${installHint()}`)
  const info = bwrapInfo(bwrap)
  const { overlay } = info
  // pasta also for --offline --localhost: a network with no routes, only
  // the ports passed through.
  const pasta = (!opts.offline || opts.localhost?.length) && info.pasta ? findBin('pasta') : null
  if (opts.allowOnly && !pasta) throw new HazboxError(`--allow-only needs pasta (the passt package) to be enforced, which ${findBin('pasta') ? "can't start here; `hazbox check` shows the fix" : 'is not installed'}. Nothing was run.`)
  if (opts.offline && opts.localhost?.length && !pasta) throw new HazboxError(`--offline with --localhost needs pasta (the passt package), which ${findBin('pasta') ? "can't start here; `hazbox check` shows the fix" : 'is not installed'}. Nothing was run.`)
  // No passt: say so once. passt installed but failing: say so every run
  // (the full fix the first time, and always in `hazbox check`).
  if (!opts.offline && !pasta && !info.pastaError) noticeOnce('no-passt', `hazbox: ${NO_PASST}. This note shows once.`)
  if (!opts.offline && !pasta && info.pastaError) {
    if (!noticeOnce('pasta-failed', `hazbox: pasta is installed but can't start here (${info.pastaError}), so code in the box can reach services on your localhost.${/uid_map|namespace/i.test(info.pastaError) ? userNsHint('pasta', `${findBin('pasta')}{,.avx2}`) : ''}`))
      console.error(`hazbox: pasta can't start here (${info.pastaError}), so the box can reach your localhost. \`hazbox check\` shows the fix.`)
  }
  const projectDir = findProject(opts.cwd ?? process.cwd(), os.homedir(), opts.here)
  noteProject(projectDir, opts)
  const reg = register(projectDir, opts.gitWrite)
  let claim
  try { claim = overlay ? claimLayers(stateDir(projectDir)) : null } catch (e) { reg.release(); throw e }
  const identity = capture('git', IDENTITY, { cwd: projectDir })
  let built
  try { built = buildArgs({ ...opts, offline: opts.offline && !pasta, overlay, layers: claim?.layers, pasta: pasta ? boxNameservers(info.pastaFeat) : false, agent: path.basename(cmd[0]) }) } catch (e) { claim?.release(); reg.release(); throw e }
  const { args, state, env: boxEnv, pins } = built
  // Only --open-net keeps routes, so only it needs this machine's addresses.
  const ip = pasta ? findBin('ip', ['/usr/sbin', '/sbin', '/usr/bin', '/bin']) : null
  const watch = pasta ? path.join(state, `watch.${process.pid}`) : null
  if (watch) fs.rmSync(watch, { force: true })
  let blocks, fifo, who
  try {
    [blocks, fifo, who] = await Promise.all([
      pasta && opts.openNet ? hostBlocks(ip) : [],
      watch && capture('mkfifo', ['-m', '600', watch]),
      identity,
    ])
    if (watch && fifo.status !== 0) throw new HazboxError(`couldn't create ${watch}. Nothing was run.`)
  } catch (e) { claim?.release(); reg.release(); throw e }
  // Commits made inside keep your identity without exposing ~/.gitconfig
  // (which can hold credential helpers and include other files).
  const { name, email } = parseIdentity(who.status === 0 ? who.stdout.trim() : '')
  if (name) Object.assign(boxEnv, { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name })
  if (email) Object.assign(boxEnv, { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email })
  // The network: only the allowed domains, through hazbox's proxy, unless
  // --open-net. Enforced by pasta's network having no routes; without
  // pasta, the box shares your network and the limit can't be enforced.
  let proxy = null
  if (!opts.offline && !opts.openNet) {
    try { proxy = await startProxy({ allow: allowList(opts), onBlock: blockReporter(opts.emit, opts.allowOnly) }) } catch (e) { claim?.release(); reg.release(); throw e }
    Object.assign(boxEnv, proxyEnv(proxy.port, boxEnv.PATH.split(':').filter(d => !d.startsWith('/run/')), boxEnv.NODE_OPTIONS))
    if (!pasta) console.error(`hazbox: without pasta, the box's network can't be limited to the allowed sites; only programs that use the proxy settings are. ${info.pastaError ? '`hazbox check` shows how to fix pasta here.' : NO_PASST.split('\n')[1] ?? ''}`)
  }
  // Which network the box has, for `hazbox check` inside.
  boxEnv.HAZBOX_NET = opts.offline ? (opts.localhost?.length ? 'localhost' : 'none') : !proxy ? 'open' : pasta ? 'allowed' : 'unenforced'

  // fd 3: the seccomp filter, which bwrap reads before running cmd.
  // Every other fd this process inherited (from a terminal multiplexer, an
  // editor, an agent or CI) is pointed at /dev/null, so none reach the box.
  const devnull = fs.openSync('/dev/null', 'r')
  const stdio = ['inherit', 'inherit', 'inherit', devnull]
  const filter = seccompFilter()
  if (!filter) throw new HazboxError(`hazbox's syscall filter (which blocks typing into your terminal and reading your keyring) supports x86-64 and arm64; this machine is ${process.arch}. Nothing was run.`)
  // A file per run, so parallel runs can't truncate it under each other.
  const seccompFile = path.join(state, `seccomp.${process.pid}.bpf`)
  if (filter) {
    fs.writeFileSync(seccompFile, filter)
    stdio[3] = fs.openSync(seccompFile, 'r')
    args.push('--seccomp', '3')
  }
  // Only fds without close-on-exec would cross into bwrap; Node's own have it.
  const O_CLOEXEC = 0o2000000
  const inherited = fs.readdirSync('/proc/self/fd').map(Number).filter(n => n > 3 && n !== devnull && n !== stdio[3]).filter(n => {
    const flags = readTrim(`/proc/self/fdinfo/${n}`).match(/^flags:\s+([0-7]+)/m)?.[1]
    return flags !== undefined && !(parseInt(flags, 8) & O_CLOEXEC)
  })
  for (let n = stdio.length; n <= Math.max(0, ...inherited); n++) stdio.push(inherited.includes(n) ? devnull : 'ignore')

  return new Promise(resolve => {
    // bwrap and pasta get only the box's environment, never yours: bwrap's
    // helper stays as pid 1 inside the box, where /proc/1/environ is readable.
    // Between hazbox's checks and bwrap's mounts, a box running in a
    // folder above this project could swap the project or its .git for a
    // symlink, and bwrap would mount whatever it points at. So the box
    // first checks that every pinned mount is the folder hazbox checked,
    // and runs nothing if one isn't.
    const statBin = findBin('stat', ['/usr/bin', '/bin'])
    if (!statBin) throw new HazboxError('hazbox needs the stat command (coreutils) to check the box before running. Nothing was run.')
    // The check reads the mount table, which a file swapped afterwards
    // can't change: each pinned path must have a mount at exactly that
    // path, of exactly the folder hazbox checked. (A symlink swapped in at
    // the destination makes bwrap mount somewhere else; one swapped in at
    // the source makes it mount something else.) Then the inode, as a
    // second check.
    const awk = findBin('awk', ['/usr/bin', '/bin'])
    if (!awk) throw new HazboxError('hazbox needs awk to check the box before running. Nothing was run.')
    // One awk and one stat check every pin. Paths are joined with \x01.
    const inner = ['/bin/sh', '-c', `bad=$(WANT="$3" "$2" 'BEGIN { n = split(ENVIRON["WANT"], w, "\\n") } { seen[$5 " " $4] = 1 } END { for (i = 1; i <= n; i++) if (!(w[i] in seen)) { split(w[i], f, " "); print f[1]; exit 1 } }' /proc/self/mountinfo) || {
  echo "hazbox: \${bad:-the project} changed while the box was starting, so nothing was run." >&2; exit 125
}
[ "$(IFS='${'\x01'}'; set -f; exec "$1" -L -c %d:%i -- $4 2>/dev/null)" = "$5" ] || {
  echo "hazbox: the project or its .git changed while the box was starting, so nothing was run." >&2; exit 125
}
shift 5
case "$1" in */*) [ -e "$1" ] || { echo "hazbox: there's no file $1 in the box." >&2; exit 127; } ;; *) command -v -- "$1" >/dev/null || { echo "hazbox: there's no command called $1 in the box." >&2; exit 127; } ;; esac
exec "$@"`, 'sh', statBin, awk, pins.map(p => p.mount).join('\n'), pins.map(p => p.path).join('\x01'), pins.map(p => p.id).join('\n'), ...cmd]
    let file = bwrap, argv = [...args, '--', ...inner], watchFd = null
    if (pasta) {
      // A shell in pasta's namespace (its pid 1) routes this machine's
      // other addresses nowhere, refusing to run if that fails; reopens the
      // seccomp filter as fd 3 (pasta closes inherited fds); runs bwrap;
      // and kills it if hazbox goes away for any reason, which it notices
      // as end-of-file on a FIFO only hazbox holds open. Nothing else ties
      // the box to hazbox: pasta outlives its parent, and bwrap's
      // parent-death hook doesn't survive its switch into pasta's user
      // namespace. When pid 1 exits, the kernel kills the rest.
      watchFd = fs.openSync(watch, 'r+')
      file = pasta
      // With the proxy, the box gets no routes at all: it reaches only its
      // own loopback, where pasta forwards the proxy's port. Old pasta
      // (without --host-lo-to-ns-lo) answers dev-server connections from
      // the gateway address, so that one route stays.
      const keepGw = !info.pastaFeat.hostLo && !opts.offline
      const lock = proxy || opts.offline ? `${keepGw ? `gw=$(${ip} -4 route show default | sed -n 's/.* via \\([0-9.]*\\) dev \\([^ ]*\\).*/\\1 \\2/p' | head -1)` : ''}
${ip} route flush table main || { echo "hazbox: couldn't take the box's network routes away, so nothing was run." >&2; exit 125; }
${!keepGw ? '' : `[ -z "$gw" ] || ${ip} route add \${gw%% *} dev \${gw##* } || exit 125`}` : ''
      // --offline: nothing forwarded in either direction but the --localhost ports.
      argv = [...pastaArgs(info.pastaFeat, [...new Set([...(opts.localhost ?? []), ...(proxy ? [proxy.port] : [])])], opts.offline ? 'none' : 'auto'), '--', '/bin/sh', '-c', `f=$1; w=$2; shift 2
${blocks.length ? `printf 'route add unreachable %s\\n' ${blocks.join(' ')} | ${ip} -batch - || { echo "hazbox: couldn't make this machine's other addresses unreachable, so nothing was run." >&2; exit 125; }` : ''}
${lock}
(${findBin('cat')} "$w" >/dev/null; kill -KILL -1) 2>/dev/null &
"$@" 3<"$f"`, 'sh', filter ? seccompFile : '/dev/null', watch, bwrap, ...args, '--', ...inner]
    }
    // The same fd map for pasta: newer pasta closes inherited fds itself,
    // but older ones (Ubuntu 24.04's) pass them on.
    // After every check that can refuse, so `start` means it started.
    opts.emit?.({ event: 'start', project: projectDir, network: boxEnv.HAZBOX_NET, ...(opts.localhost?.length ? { localhost: opts.localhost } : {}), pid: process.pid })
    const child = spawn(file, argv, { stdio, env: boxEnv })
    proxy?.ready()
    const done = code => {
      opts.emit?.({ event: 'exit', code })
      proxy?.close()
      claim?.release()
      reg.release()
      fs.rmSync(seccompFile, { force: true })
      if (watch) { try { fs.closeSync(watchFd) } catch {} fs.rmSync(watch, { force: true }) }
      if (code === 127) missingHint(cmd, boxEnv.PATH)
      resolve(code)
    }
    // Ctrl-C reaches the child through the terminal; don't die before it does.
    const ignore = () => {}
    // A SIGINT that didn't come from the terminal (a CI runner, an IDE)
    // only reached hazbox, so pass it on.
    const tty = process.stdin.isTTY
    process.on('SIGINT', tty ? ignore : () => fwd('SIGINT'))
    process.on('SIGQUIT', tty ? ignore : () => fwd('SIGQUIT'))
    // Under pasta, pasta exits without passing signals on, and pid 1 of its
    // namespace (the shell above) only takes SIGKILL from out here. So
    // signal the command itself, below the bwrap processes. If the box is
    // still there 5 s later (the command ignored it), kill pid 1, which
    // takes the whole box down. pasta reports a killed child as exit 0,
    // so remember the signal.
    let forwarded = null, exited = false
    const fwd = sig => {
      forwarded = sig
      if (!pasta) return child.kill(sig)
      const pid1 = childrenOf(child.pid)
      let level = pid1.flatMap(childrenOf).filter(p => readTrim(`/proc/${p}/comm`) === 'bwrap')
      while (level.length && level.every(p => readTrim(`/proc/${p}/comm`) === 'bwrap')) level = level.flatMap(childrenOf)
      for (const p of level) try { process.kill(p, sig) } catch {}
      setTimeout(() => { if (!exited) for (const p of pid1) try { process.kill(p, 'SIGKILL') } catch {} }, level.length ? 5000 : 0).unref()
    }
    process.on('SIGTERM', fwd)
    process.on('SIGHUP', fwd)
    child.on('error', e => { console.error(`hazbox: ${e.message}`); done(127) })
    child.on('exit', (code, sig) => {
      exited = true
      sig ??= code === 0 ? forwarded : null
      done(sig ? 128 + (os.constants.signals[sig] ?? 1) : code)
    })
  })
}

// After "no such command": a mistyped hazbox command, or a program that is
// installed where the box can't see it.
export function missingHint(cmd, boxPath) {
  const name = cmd[0]
  if (name.includes('/')) return
  const inBox = new Set(boxPath.split(':'))
  if ([...inBox].some(d => exists(path.join(d, name)))) return
  const own = nearest(name, ['check', 'prune', 'help'])
  if (own) return console.error(`  Did you mean: hazbox ${own}`)
  const outside = (process.env.PATH ?? '').split(':').find(d => path.isAbsolute(d) && !inBox.has(d) && exists(path.join(d, name)))
  if (outside) console.error(`  It's installed at ${path.join(outside, name)}, which the box hides.`)
}

function childrenOf(pid) {
  try { return fs.readdirSync(`/proc/${pid}/task`).flatMap(t => readTrim(`/proc/${pid}/task/${t}/children`).split(/\s+/).filter(Boolean).map(Number)) } catch { return [] }
}

// Running boxes, one file each in hazbox's own state, which no box can see.
// Code in a box can change anything in its project, including a project
// nested inside it (a nested git repo or submodule): it could swap that
// project's folder or .git for a symlink in the moment between hazbox's
// checks and bwrap's mounts, and bwrap would mount what the symlink points
// at, such as your real ~/.ssh. So a box doesn't start while a box for a
// folder containing its project (or, with --git-write there, its git dirs)
// is running.
// When a process started, so a reused pid isn't taken for an old run.
const started = pid => MAC ? spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout?.trim() ?? ''
  : readTrim(`/proc/${pid}/stat`).split(') ').pop()?.split(' ')[19] ?? ''
// The projects that have a box running now.
export function liveProjects() {
  const dir = path.join(dataDir(), 'running')
  const live = new Set()
  for (const f of exists(dir) ? fs.readdirSync(dir) : []) {
    try { const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (r.started && started(+f) === r.started) live.add(r.project) } catch {}
  }
  return live
}
export function register(project, gitWrite) {
  const dir = ownDir(path.join(dataDir(), 'running'))
  const me = path.join(dir, String(process.pid))
  const dirs = (() => { try { return gitDirs(project)?.dirs ?? [] } catch { return [] } })()
  fs.writeFileSync(me, JSON.stringify({ project, gitWrite: !!gitWrite, started: started(process.pid) }))
  const release = () => fs.rmSync(me, { force: true })
  for (const f of fs.readdirSync(dir)) {
    if (f === String(process.pid)) continue
    let other
    try { other = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { continue }
    if (!other.started || started(+f) !== other.started) { fs.rmSync(path.join(dir, f), { force: true }); continue }
    const q = other.project
    const contains = project !== q && within(project, q)
    const gitInside = other.gitWrite && dirs.some(g => within(g, path.join(q, '.git')) && !within(project, q))
    if (contains || gitInside) {
      release()
      throw new HazboxError(`a hazbox run for ${q} is running, and code there can change ${contains ? 'this project' : "this project's git dir"} while this box is being set up. Stop that run first (it's process ${f}). Nothing was run.`)
    }
  }
  return { release }
}

// Prints text the first time only; returns whether it printed.
function noticeOnce(name, text) {
  const flag = path.join(ownDir(dataDir()), `noticed-${name}`)
  if (fs.existsSync(flag)) return false
  console.error(text)
  try { fs.writeFileSync(flag, '') } catch {}
  return true
}

// The project's cache layers, unless another live run of it holds them; then
// a throwaway set for this run. Two runs that both find a stale lock at the
// same instant can still end up sharing; that only risks this project's own
// cache layer.
function claimLayers(state) {
  ownDir(state)
  const lock = path.join(state, 'layers.lock')
  const runs = path.join(state, 'runs')
  const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
      for (const d of fs.existsSync(runs) ? fs.readdirSync(runs) : []) if (!alive(+d)) fs.rmSync(path.join(runs, d), { recursive: true, force: true })
      return { layers: state, release: () => { if (readTrim(lock) === String(process.pid)) fs.rmSync(lock, { force: true }) } }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      const pid = +readTrim(lock)
      if (pid && alive(pid)) break
      fs.rmSync(lock, { force: true })
    }
  }
  const layers = path.join(runs, String(process.pid))
  fs.rmSync(layers, { recursive: true, force: true })
  return { layers, release: () => fs.rmSync(layers, { recursive: true, force: true }) }
}

// What this bwrap can do here, checked once and cached by the binary's size
// and mtime (checking costs ~10 ms). A failed check isn't cached, so fixing
// the system and rerunning works.
function bwrapInfo(bwrap) {
  const data = ownDir(dataDir())
  const file = path.join(data, 'bwrap.json')
  const st = fs.statSync(bwrap)
  // The caches hazbox would overlay; a new one means checking again.
  const lowers = [path.join(os.homedir(), '.npm/_cacache'), path.join(os.homedir(), '.local/share/pnpm/store')].filter(p => fs.existsSync(p))
  const pastaBin = findBin('pasta')
  const pst = pastaBin && fs.statSync(pastaBin)
  // v2: records pasta's features. A new AppArmor profile means checking
  // again, so the printed fix takes effect on the next run.
  let aa = ''
  try { aa = String(fs.statSync('/etc/apparmor.d').mtimeMs) } catch {}
  const key = `v2:${aa}:${bwrap}:${st.size}:${st.mtimeMs}:${lowers.join(':')}:${pst ? `${pst.size}:${pst.mtimeMs}` : 'no-pasta'}`
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'))
    // A pasta failure is checked again on every run until it works, so
    // one bad moment can't switch the network isolation off for good.
    if (c.key === key && c.pastaError) {
      Object.assign(c, probePasta(pastaBin, bwrap))
      if (c.pasta) writeAtomic(file, c)
    }
    if (c.key === key) return c
  } catch {}

  const env = { PATH: '/usr/bin:/bin' }
  const base = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid']
  const ok = spawnSync(bwrap, [...base, 'true'], { env, encoding: 'utf8' })
  if (ok.status !== 0) throw new HazboxError(`bubblewrap can't create a sandbox on this system: ${ok.stderr.trim() || `exit ${ok.status}`}. Nothing was run.${userNsHint('bwrap', bwrap)}`)

  // Cache overlays need bwrap 0.10+ and overlayfs in a user namespace over
  // each cache, with the upper layer on the filesystem hazbox keeps state on.
  // If the check itself breaks (rather than bwrap saying no), run without
  // overlays this time and check again next run.
  let overlay = false, settled = true
  const v = spawnSync(bwrap, ['--version'], { env, encoding: 'utf8' }).stdout.match(/(\d+)\.(\d+)/)
  if (v && (+v[1] > 0 || +v[2] >= 10) && lowers.length) {
    let probe
    try {
      probe = fs.mkdtempSync(path.join(data, 'overlay-probe-'))
      const mounts = lowers.flatMap((lower, i) => {
        const upper = path.join(probe, `${i}/upper`), work = path.join(probe, `${i}/work`)
        fs.mkdirSync(upper, { recursive: true })
        fs.mkdirSync(work, { recursive: true })
        return ['--overlay-src', lower, '--overlay', upper, work, lower]
      })
      overlay = spawnSync(bwrap, [...base, ...mounts, 'true'], { env }).status === 0
    } catch { settled = false }
    try { if (probe) fs.rmSync(probe, { recursive: true, force: true }) } catch {}
  }
  // pasta needs its own user namespace, which AppArmor or an old passt
  // package may refuse; then hazbox runs on the host network and says so.
  const info = { key, overlay, ...probePasta(pastaBin, bwrap) }
  if (settled) {
    writeAtomic(file, info)
  }
  return info
}

// Written whole, then renamed, so a parallel run never reads half of it.
function writeAtomic(file, obj) {
  const tmp = `${file}.${process.pid}`
  try { fs.writeFileSync(tmp, JSON.stringify(obj)); fs.renameSync(tmp, file) } catch { try { fs.rmSync(tmp, { force: true }) } catch {} }
}

function probePasta(pastaBin, bwrap) {
  if (!pastaBin) return { pasta: false, pastaError: '', pastaFeat: null }
  if (!findBin('ip', ['/usr/sbin', '/sbin', '/usr/bin', '/bin'])) return { pasta: false, pastaError: 'the ip command (iproute2) is missing', pastaFeat: null }
  const pastaFeat = pastaFeatures(pastaBin)
  const base = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', '--unshare-user', '--uid', String(process.getuid()), '--gid', String(process.getgid())]
  const r = spawnSync(pastaBin, [...pastaArgs(pastaFeat, [], 'none'), '--', bwrap, ...base, 'true'], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 20000 })
  const ok = r.status === 0
  return { pasta: ok, pastaError: ok ? '' : (r.stderr || '').trim().split('\n')[0] || `exit ${r.status}`, pastaFeat }
}

const NO_PASST = 'Code in the box can reach services listening on your localhost (databases, dev tools, local AI proxies).\nInstall passt to close that: sudo apt install passt   (dnf/pacman: passt)'
// Flags that can't both hold.
export function checkOptions(opts) {
  const pairs = [['allowOnly', '--allow-only', 'allowAdded', '--allow'], ['allowOnly', '--allow-only', 'openNet', '--open-net'], ['allowOnly', '--allow-only', 'offline', '--offline'], ['offline', '--offline', 'openNet', '--open-net']]
  for (const [a, an, b, bn] of pairs) if (opts[a] && opts[b]) throw new HazboxError(`${an} and ${bn} contradict each other; pick one. Nothing was run.`)
}

// Running hazbox in a folder picks the project it's in; say which, when
// that isn't the folder itself.
export function noteProject(project, opts) {
  if (!same(project, opts.cwd ?? process.cwd())) console.error(`hazbox: boxing ${project}, the project this folder is in. --here boxes only this folder.`)
}

// What can refuse a run before anything is set up, so `x` can ask first too.
export function preflight(opts) {
  // Not a security control (nesting fails anyway); a clear message.
  if (process.env.HAZBOX === '1' || exists('/run/hazbox-box')) throw new HazboxError("this is already inside a hazbox box, and a box can't start another. Run the command directly. Nothing was run.")
  checkOptions(opts)
  const needs = opts.allowOnly ? '--allow-only' : opts.offline && opts.localhost?.length ? '--offline with --localhost' : ''
  const bwrap = !MAC && process.platform === 'linux' && needs ? findBwrap() : null
  if (needs && !MAC && process.platform === 'linux' && !bwrap) throw new HazboxError('bubblewrap is not installed. Install it with your package manager (e.g. sudo apt install bubblewrap). Nothing was run.')
  // bwrapInfo throws bwrap's own error (and its fix) if bwrap can't start.
  if (bwrap && !bwrapInfo(bwrap).pasta) throw new HazboxError(`${needs} needs pasta (the passt package), which ${findBin('pasta') ? "can't start here; `hazbox check` shows the fix" : 'is not installed'}. Nothing was run.`)
}

// Where events go, never a path a box could reach or re-point: an fd the
// orchestrator opened (a pipe, say), or a file in hazbox's own state, which
// no box can see.
export function openEventsFor(opts) {
  if (opts.eventsFd != null) {
    const n = opts.eventsFd
    let st
    try { st = fs.fstatSync(n) } catch { throw new HazboxError(`--events-fd ${n} isn't open. Nothing was run.`) }
    // Not one of Node's own fds: its event-loop handles (anonymous inodes)
    // and internal pipes, whose read end is also open in this process. A
    // pipe you hand over is read elsewhere (a shell may leave a second copy
    // of its write end here). Linux can tell; the box never gets the fd
    // either way, see the fd map in run().
    let link = ''
    try { link = fs.readlinkSync(`/proc/self/fd/${n}`) } catch {}
    let internal = link.startsWith('anon_inode:')
    if (link.startsWith('pipe:')) {
      const readEnd = m => {
        try { return +m !== n && fs.readlinkSync(`/proc/self/fd/${m}`) === link && (parseInt(readTrim(`/proc/self/fdinfo/${m}`).match(/^flags:\s+([0-7]+)/m)?.[1] ?? '1', 8) & 3) === 0 } catch { return false }
      }
      try { internal = fs.readdirSync('/proc/self/fd').some(readEnd) } catch {}
    }
    // Files, pipes and sockets; not a device (Node holds /dev/null open too).
    if (internal || !(st.isFile() || st.isFIFO() || st.isSocket())) throw new HazboxError(`--events-fd ${n} isn't a file or pipe you opened for hazbox. Nothing was run.`)
    // Open for writing: a 0-byte write fails at once on a read-only fd.
    try { fs.writeSync(n, Buffer.alloc(0)) } catch (e) { if (e.code !== 'EAGAIN') throw new HazboxError(`--events-fd ${n} isn't open for writing. Nothing was run.`) }
    return eventWriter(n)
  }
  if (!opts.eventsId) return undefined
  const file = eventsPath(opts.eventsId)
  // Every folder from your home down to the events folder must be a real
  // folder: a symlinked ~/.local/share would put the log wherever it points.
  const home = real(os.homedir()) || os.homedir()
  for (let d = path.join(home, path.relative(os.homedir(), path.dirname(file))); d !== home && d.startsWith(home); d = path.dirname(d)) {
    let st
    try { st = fs.lstatSync(d) } catch { continue }
    if (!st.isDirectory()) throw new HazboxError(`can't use --events-id: ${d} is ${st.isSymbolicLink() ? 'a symlink' : 'not a folder'}, and hazbox keeps its state below it. Nothing was run.`)
  }
  ownDir(dataDir())
  ownDir(path.dirname(file))
  try { return openEvents(file) } catch (e) { throw new HazboxError(`can't use --events-id ${opts.eventsId} (${file}): ${e.code === 'ELOOP' ? 'it is a symlink' : e.message}. Nothing was run.`) }
}
export const eventsPath = id => path.join(dataDir(), 'events', `${id}.jsonl`)

// Whether the box's network is limited to the allowed sites here (macOS
// always; Linux when pasta works).
export function netLimitEnforced() {
  if (MAC) return true
  try { const b = findBwrap(); return !!b && bwrapInfo(b).pasta } catch { return false }
}

// What hazbox tells you when the box shares your localhost.
export function networkAdvice() {
  const pastaBin = findBin('pasta')
  if (!pastaBin) return NO_PASST
  // The same cached answer a run uses (a cached failure is checked again).
  let r
  try { const b = findBwrap(); if (b) r = bwrapInfo(b) } catch {}
  const { pasta, pastaError } = r ?? probePasta(pastaBin, findBwrap() ?? 'bwrap')
  if (pasta) return ''
  return `pasta is installed but can't start here (${pastaError}), so code in the box can reach services on your localhost.${/uid_map|namespace/i.test(pastaError) ? userNsHint('pasta', `${pastaBin}{,.avx2}`) : ''}`
}

// Ubuntu 23.10+ blocks unprivileged user namespaces unless an AppArmor
// profile allows the program. 24.04's bwrap package has no such profile.
function userNsHint(name, attach) {
  if (readTrim('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') !== '1') return ''
  return `

Your system restricts user namespaces (kernel.apparmor_restrict_unprivileged_userns=1)
and ${name} has no AppArmor profile that allows them. Add one, once:

sudo tee /etc/apparmor.d/${name} >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile ${name} ${attach} flags=(unconfined) {
  userns,
  include if exists <local/${name}>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/${name}

This lets ${name}, and only ${name}, create user namespaces.`
}
