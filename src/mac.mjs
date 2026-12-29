// hazbox run on macOS, via the system sandbox (sandbox-exec, Seatbelt).
//
// macOS can't give a process its own view of the filesystem the way bwrap
// does on Linux, so the box is a sandbox profile instead: the kernel checks
// every file open, socket connect and IPC lookup against it. The profile
// starts from "allow" and takes away what matters:
//
// Hidden: the contents of your home, other users' homes, mounted drives and
// the shared temp folders; the keychain, the clipboard and LaunchServices
// (`open`, which starts programs outside the box); Apple Events to other
// apps; signals to processes outside the box; every unix socket (ssh-agent,
// Docker) except DNS; your localhost; every env var not on a short allowlist.
// Writable: only the project, the box's own home and tmp. .git is read-only
// unless --git-write, and then its hooks and config stay read-only.
//
// The kernel checks the real path of every access, after symlinks, so a
// symlink planted in the project can't point the box anywhere else.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { allowList, startProxy, proxyEnv, blockReporter } from './proxy.mjs'
import {
  HazboxError, ENV_ALLOW, TOOL_DIRS, gitIdentity, findProject, noteProject, holds, dataDir, stateDir, ownDir, gitDirs, findGit, within, readTrim, exists, missingHint, register, plain,
} from './run.mjs'

const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
// Toolchains that live in your macOS home, on top of the shared list.
// hostedtoolcache: GitHub Actions' toolchains on macOS runners.
const MAC_TOOL_DIRS = ['Library/pnpm', '.bun', 'hostedtoolcache']
// Mach services that hand out secrets or start programs outside the box.
const MACH_DENY = [
  'com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.security.agent', 'com.apple.security.keychain-circle-notification',
  'com.apple.secd', 'com.apple.trustd.agent',
  'com.apple.pasteboard.1',
  'com.apple.coreservices.launchservicesd', 'com.apple.coreservices.quarantine-resolver', 'com.apple.lsd.mapdb', 'com.apple.lsd.modifydb', 'com.apple.lsd.open',
  'com.apple.coreservices.appleevents', 'com.apple.ScriptEditor.launchd',
  // Preferences: cfprefsd reads and writes every app's settings outside the
  // box. Without it, apps fall back to the files, which sit in your home.
  'com.apple.cfprefsd.agent', 'com.apple.cfprefsd.daemon',
]
// Spotlight answers queries about files the box can't read.
const MACH_DENY_REGEX = ['^com\\.apple\\.(metadata|spotlight|corespotlight)\\.']

// A string in a sandbox profile.
const q = s => `"${s.replace(/[\\"]/g, c => '\\' + c)}"`
const sub = p => `(subpath ${q(p)})`
const lit = p => `(literal ${q(p)})`

// For file rules, a rule without a filter sets the default for its
// operation, and when filtered rules disagree, deny wins over allow whatever
// their order (measured on macOS 15). So each file deny names its own
// exceptions.
const not = paths => paths.map(p => `(require-not ${sub(p)})`).join(' ')

export function macProfile({ home, project, fakeHome, fakeTmp, readOnly = [], git = null, gitWrite = false, offline = false, localPorts = [], proxyPort = 0 }) {
  const L = ['(version 1)', '(allow default)']
  // Reading: names and sizes everywhere (tools resolve paths through your
  // home), contents nowhere private except the box's own folders.
  const privateRoots = [home, '/Users', '/Volumes', '/private/tmp', '/private/var/tmp', '/private/var/folders', '/Library/Keychains']
  L.push(`(deny file-read-data file-read-xattr (require-all (require-any ${privateRoots.map(sub).join(' ')}) ${not([project, fakeHome, fakeTmp, ...readOnly])}))`)
  // Writing: only the project and the box's own home and tmp.
  const writable = [project, fakeHome, fakeTmp]
  // Git dirs outside the project (a worktree's main repo) are writable
  // with --git-write.
  if (git && gitWrite) writable.push(...git.dirs.filter(g => !within(g, project)))
  L.push('(deny file-write*)')
  L.push(`(allow file-write* ${writable.map(sub).join(' ')} ${['/dev/null', '/dev/zero', '/dev/dtracehelper', '/dev/ptmx', '/dev/tty'].map(lit).join(' ')} (regex #"^/dev/fd/"))`)
  if (git) {
    const { dotgit, dirs } = git
    if (!gitWrite) {
      L.push(`(deny file-write* ${lit(dotgit)} ${[dotgit, ...dirs].map(sub).join(' ')})`)
    } else {
      // What git runs or reads as settings stays read-only, and .git itself
      // can't be renamed or replaced. A worktree's own git dir sits in the
      // main repo's worktrees/ folder and stays writable.
      const own = dirs.find(x => dirs.some(g => g !== x && within(x, path.join(g, 'worktrees'))))
      const deny = [lit(dotgit)]
      for (const g of dirs) {
        deny.push(sub(path.join(g, 'hooks')), lit(path.join(g, 'config')), lit(path.join(g, 'config.worktree')), lit(path.join(g, 'commondir')), sub(path.join(g, 'modules')))
        if (g !== dotgit) deny.push(lit(g))
        if (g !== own) deny.push(`(require-all ${sub(path.join(g, 'worktrees'))} ${own ? not([own]) : ''})`)
      }
      if (own) deny.push(sub(path.join(own, 'hooks')), lit(path.join(own, 'config')), lit(path.join(own, 'config.worktree')))
      L.push(`(deny file-write* ${deny.join(' ')})`)
    }
  }
  // Network: the internet, not your localhost or unix sockets (ssh-agent,
  // Docker), except the DNS resolver.
  // Network rules follow order (the last match wins), unlike the file
  // rules above; the exceptions come last.
  if (offline) {
    L.push('(deny network-outbound)')
    for (const p of localPorts) L.push(`(allow network-outbound (remote ip "localhost:${p}"))`)
  } else if (proxyPort) {
    // Only hazbox's proxy, which lets the allowed domains through.
    L.push('(deny network-outbound)', `(allow network-outbound (remote ip "localhost:${proxyPort}"))`)
    for (const p of localPorts) L.push(`(allow network-outbound (remote ip "localhost:${p}"))`)
  } else {
    L.push('(deny network-outbound (remote ip "localhost:*"))', '(deny network-outbound (remote unix-socket))')
    L.push('(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))')
    for (const p of localPorts) L.push(`(allow network-outbound (remote ip "localhost:${p}"))`)
  }
  L.push(`(deny mach-lookup ${MACH_DENY.map(n => `(global-name ${q(n)})`).join(' ')} ${MACH_DENY_REGEX.map(r => `(global-name-regex #"${r}")`).join(' ')})`)
  L.push('(deny appleevent-send)')
  L.push('(deny signal)', '(allow signal (target same-sandbox))')
  return L.join('\n') + '\n'
}

export async function runMac(cmd, opts = {}) {
  if (!fs.existsSync(SANDBOX_EXEC)) throw new HazboxError(`${SANDBOX_EXEC} is missing, so hazbox can't sandbox anything here. Nothing was run.`)
  const env = process.env
  const HOME = fs.realpathSync.native(os.homedir())
  const project = findProject(opts.cwd ?? process.cwd(), HOME, opts.here)
  noteProject(project, opts)
  const reg = register(project, opts.gitWrite)
  process.on('exit', reg.release)
  const data = fs.realpathSync.native(ownDir(dataDir()))
  if (holds(data, project) || holds(project, data)) throw new HazboxError(`refusing to run: hazbox keeps its state in ${data}, which overlaps the project ${project}`)
  const state = fs.realpathSync.native(ownDir(stateDir(project)))
  const fakeHome = ownDir(path.join(state, 'home'))
  const fakeTmp = ownDir(path.join(state, 'tmp'))
  if (readTrim(path.join(state, 'project')) !== project) fs.writeFileSync(path.join(state, 'project'), project)

  // Toolchains in your home are readable, never writable.
  const readOnly = []
  const bins = [path.dirname(process.execPath)]
  // In $HOME, and in your home from the user database if $HOME points elsewhere.
  const homes = [...new Set([HOME, os.userInfo().homedir].filter(Boolean))]
  const toolDirs = homes.flatMap(h => [...TOOL_DIRS, ...MAC_TOOL_DIRS].map(d => path.join(h, d))).filter(p => fs.existsSync(p)).map(p => fs.realpathSync.native(p))
  readOnly.push(...toolDirs)
  // The node running hazbox: inside a toolchain dir it's covered above; a
  // loose binary elsewhere in a hidden folder gets the binary alone, never
  // the folder around it (for ~/bin/node that would be your home).
  const execReal = fs.realpathSync.native(process.execPath)
  if (!toolDirs.some(d => within(execReal, d)) && [HOME, '/Users', '/private'].some(d => within(execReal, d))) readOnly.push(execReal)
  for (const p of (env.PATH || '').split(':')) {
    if (!p || !path.isAbsolute(p) || bins.includes(p)) continue
    let rp = p
    try { rp = fs.realpathSync.native(p) } catch {}
    const tool = toolDirs.some(d => within(rp, d)) || rp === path.dirname(execReal)
    if (!tool && (within(rp, HOME) || within(rp, '/Users') || within(rp, '/private/tmp') || within(rp, '/private/var'))) continue
    bins.push(p)
  }
  for (const p of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']) if (!bins.includes(p)) bins.push(p)

  if (cmd[0].includes('/') && !exists(path.resolve(opts.cwd ?? process.cwd(), cmd[0]))) {
    console.error(`hazbox: there's no file ${cmd[0]} in the box.`)
    opts.emit?.({ event: 'error', message: `no file ${cmd[0]} in the box` })
    return 127
  }
  if (!cmd[0].includes('/') && !bins.some(d => exists(path.join(d, cmd[0])))) {
    console.error(`hazbox: there's no command called ${cmd[0]} in the box.`)
    missingHint(cmd, bins.join(':'))
    opts.emit?.({ event: 'error', message: `no command called ${cmd[0]} in the box` })
    return 127
  }

  let git = gitDirs(project)
  if (git) {
    git = { dotgit: git.dotgit, dirs: git.dirs.map(d => fs.realpathSync.native(d)) }
    // The kernel checks real paths, so a hooks folder or config that links
    // elsewhere in the project would stay writable. Refuse it, as on Linux.
    if (opts.gitWrite) for (const g of git.dirs) for (const [f, kind] of [['hooks', 'dir'], ['config', 'file'], ['config.worktree', 'file']]) {
      if (exists(path.join(g, f))) plain(path.join(g, f), kind)
    }
    readOnly.push(...git.dirs.filter(g => !within(g, project)))
  }
  // git refuses to write a read-only .git with a bare "Operation not
  // permitted". A wrapper says why and what to do.
  const realGit = !opts.gitWrite && git && findGit(bins, project)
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
    readOnly.push(dir)
    bins.unshift(dir)
  }

  const proxy = !opts.offline && !opts.openNet ? await startProxy({ allow: allowList(opts), onBlock: blockReporter(opts.emit, opts.allowOnly) }) : null
  const profile = macProfile({ home: HOME, project, fakeHome, fakeTmp, readOnly, git, gitWrite: opts.gitWrite, offline: opts.offline, localPorts: opts.localhost ?? [], proxyPort: proxy?.port ?? 0 })
  const profileFile = path.join(state, `sandbox.${process.pid}.sb`)
  fs.writeFileSync(profileFile, profile)

  // HAZBOX_NET tells `hazbox check` inside which network the box has.
  const boxEnv = { HOME: fakeHome, TMPDIR: fakeTmp + '/', PATH: bins.join(':'), HAZBOX: '1', HAZBOX_NET: opts.offline ? (opts.localhost?.length ? 'localhost' : 'none') : proxy ? 'allowed' : 'open' }
  for (const k of [...ENV_ALLOW, ...(opts.extraEnv ?? [])]) if (env[k] != null) boxEnv[k] = env[k]
  if (proxy) Object.assign(boxEnv, proxyEnv(proxy.port, bins, boxEnv.NODE_OPTIONS))
  if (!(opts.extraEnv ?? []).includes('NPM_CONFIG_UPDATE_NOTIFIER')) boxEnv.NPM_CONFIG_UPDATE_NOTIFIER = 'false'
  // pnpm keeps its store in its own (read-only) home; give it one in the box home.
  boxEnv.npm_config_store_dir = path.join(fakeHome, '.pnpm-store')
  const { name, email } = gitIdentity(project)
  if (name) Object.assign(boxEnv, { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name })
  if (email) Object.assign(boxEnv, { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email })

  // Every fd this process inherited beyond stdio is replaced by /dev/null in
  // the box, so a socket or file left open by whatever started hazbox
  // (an editor, an agent, CI) doesn't reach it.
  const stdio = ['inherit', 'inherit', 'inherit']
  let fds = []
  try { fds = fs.readdirSync('/dev/fd').map(Number).filter(n => n > 2 && n < 1024) } catch {}
  for (let n = 3; n <= Math.max(2, ...fds); n++) stdio.push('ignore')

  // The box runs in a session of its own, so your terminal isn't its
  // controlling terminal: it can't open /dev/tty or push keystrokes into
  // your shell's input (TIOCSTI), which your shell would run after hazbox
  // exits. It still reads and writes the terminal through stdin and stdout.
  // The terminal's signals (Ctrl-C, window size) reach hazbox, which passes
  // them on; and when the command ends or hazbox goes, the whole box goes.
  return new Promise(resolve => {
    const cwd = fs.realpathSync.native(opts.cwd ?? process.cwd())
    opts.emit?.({ event: 'start', project, network: boxEnv.HAZBOX_NET, ...(opts.localhost?.length ? { localhost: opts.localhost } : {}), pid: process.pid })
    const child = spawn(SANDBOX_EXEC, ['-f', profileFile, ...cmd], { stdio, env: boxEnv, cwd, detached: true })
    proxy?.ready()
    // A watchdog outside the box holds a pipe from hazbox; when hazbox
    // exits for any reason, SIGKILL included, the pipe closes and it kills
    // the box. The box can't signal it (signals outside the box are denied).
    const dog = spawn('/bin/sh', ['-c', 'read _; kill -KILL -- "-$1" 2>/dev/null', 'sh', String(child.pid)], { stdio: ['pipe', 'ignore', 'ignore'], detached: true })
    dog.unref()
    dog.stdin.on('error', () => {})
    const killAll = () => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
    process.on('exit', killAll)
    const done = code => { opts.emit?.({ event: 'exit', code }); killAll(); dog.kill(); proxy?.close(); reg.release(); fs.rmSync(profileFile, { force: true }); resolve(code) }
    let forwarded = null, exited = false
    // As on Linux: if the command ignores the signal, the box goes 5 s later.
    const fwd = sig => {
      try { process.kill(-child.pid, sig) } catch {}
      if (sig === 'SIGWINCH') return
      forwarded = sig
      setTimeout(() => { if (!exited) killAll() }, 5000).unref()
    }
    for (const sig of ['SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGHUP', 'SIGWINCH']) process.on(sig, () => fwd(sig))
    child.on('error', e => { console.error(`hazbox: ${e.message}`); done(127) })
    child.on('exit', (code, sig) => {
      exited = true
      sig ??= code === 0 ? forwarded : null
      done(sig ? 128 + (os.constants.signals[sig] ?? 1) : code)
    })
  })
}
