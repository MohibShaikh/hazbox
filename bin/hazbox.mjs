#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { HazboxError, run, checkOptions, openEventsFor } from '../src/run.mjs'
import { validDomain, domainOf } from '../src/proxy.mjs'

const HELP = `hazbox: run commands and agents where they can see your project and nothing else.

  hazbox <command> [args]        run a command in the box (Linux, macOS)
  hazbox check [--json]          show what code running here could steal
                                 (exits 1 if anything is exposed, 0 if nothing is)
  hazbox x [-y] <pkg>[@ver] [args]  show who published a package, then run it in the box
                                 (-y: run without asking; flags go before the package)
  hazbox prune [--all]           delete box state of projects that no longer exist
  hazbox --version

Run options (before the command):
  --offline          no network (with --localhost, only those ports on your localhost)
  --localhost PORT   let the box reach one service on your localhost, e.g. 5432 (repeatable, or 5432,6379)
  --env NAME         pass one more environment variable through (repeatable)
  --allow DOMAIN     let the box reach one more domain, e.g. api.stripe.com (repeatable, or a,b;
                     .example.com allows its subdomains too). Also read from ~/.config/hazbox/allow
  --allow-only DOMAIN  allow only these domains, instead of the defaults plus them (repeatable, or a,b)
  --open-net         let the box reach the whole internet, not only the allowed domains
  --events-fd N      write what hazbox does (start, blocked sites, errors, exit) to open fd N as
                     JSON lines, apart from the command's output: hazbox --events-fd 3 ... 3>~/ev.jsonl
                     (a file outside the project, or a pipe from your orchestrator)
  --events-id NAME   the same, to ~/.local/share/hazbox/events/NAME.jsonl
  --git-write        allow git commits inside (hooks and config stay read-only)
  --here             use exactly this folder as the project, even inside a bigger one

Examples:
  hazbox npm install
  hazbox npm run dev
  hazbox --localhost 5432 --env DATABASE_URL npm test
  hazbox claude
  npx hazbox check
`

const cliOpts = { offline: false, extraEnv: [], here: false, gitWrite: false, localhost: [], allow: [], allowOnly: false, openNet: false }

async function main(argv) {
  const cmd = argv[0]
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') { process.stdout.write(HELP); return cmd ? 0 : 2 }
  if (cmd === '--version' || cmd === '-v') {
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version)
    return 0
  }
  if (cmd === 'check') return (await import('../src/check.mjs')).main(argv.slice(1))
  if (cmd === 'prune') return (await import('../src/prune.mjs')).main(argv.slice(1))
  if (cmd === 'x') return (await import('../src/x.mjs')).main(argv.slice(1))

  const opts = cliOpts
  const rest = [...argv]
  if (rest[0] === 'run') rest.shift()
  let ended = false
  while (rest[0]?.startsWith('--')) {
    const a = rest.shift()
    if (a === '--') { ended = true; break }
    if (a === '--offline') opts.offline = true
    else if (a === '--env') {
      const name = rest.shift()
      if (name?.includes('=')) throw new HazboxError(`--env takes a name, not a value: values on a command line are readable by every user on this machine. Set it in your shell first, then pass the name: ${name.split('=')[0]}=... hazbox --env ${name.split('=')[0]} <command>`)
      if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new HazboxError('--env needs a variable name')
      opts.extraEnv.push(name)
    }
    else if (a === '--allow' || a === '--allow-only') {
      const ds = (rest.shift() ?? '').split(',').map(domainOf)
      if (!ds.every(validDomain)) throw new HazboxError(`${a} needs a domain or domains, like ${a} api.stripe.com or ${a} .example.com`)
      opts.allow.push(...ds)
      if (a === '--allow-only') opts.allowOnly = true
      else opts.allowAdded = true
    }
    else if (a === '--events-fd') {
      const n = rest.shift() ?? ''
      // 0-2 are the box's own stdin, stdout and stderr.
      if (!/^\d+$/.test(n) || +n < 3) throw new HazboxError('--events-fd needs an open file descriptor number of 3 or more, like --events-fd 3 (with 3>events.jsonl)')
      opts.eventsFd = +n
    }
    else if (a === '--events-id') {
      const id = rest.shift() ?? ''
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new HazboxError('--events-id needs a name of letters, digits, dot, dash or underscore, like --events-id worker-1')
      opts.eventsId = id
    }
    else if (a === '--open-net') opts.openNet = true
    else if (a === '--here') opts.here = true
    else if (a === '--git-write') opts.gitWrite = true
    else if (a === '--localhost') {
      const ports = (rest.shift() ?? '').split(',')
      if (!ports.every(p => /^\d+$/.test(p) && +p > 0 && +p < 65536)) throw new HazboxError('--localhost needs a port or ports, like --localhost 5432 or --localhost 5432,6379')
      for (const p of ports.map(Number)) if (!opts.localhost.includes(p)) opts.localhost.push(p)
    }
    else throw new HazboxError(`unknown option ${a}`)
  }
  if (!rest.length) throw new HazboxError('no command given. Try: hazbox npm install')
  if (opts.eventsFd != null && opts.eventsId) throw new HazboxError('--events-fd and --events-id both say where events go; pick one')
  // Opened before anything else, so every later refusal is logged.
  opts.emit = openEventsFor(opts)
  checkOptions(opts)
  // hazbox --offline x pkg: run options before x apply to it. After --, x is
  // a command named x.
  if (rest[0] === 'x' && !ended) return (await import('../src/x.mjs')).main(rest.slice(1), opts)
  return run(rest, opts)
}

main(process.argv.slice(2)).then(code => process.exit(code ?? 0), e => {
  // A refusal is logged, if the events file was already checked and open.
  cliOpts.emit?.({ event: 'error', message: e instanceof HazboxError ? e.message : String(e) })
  console.error(e instanceof HazboxError ? `hazbox: ${e.message}` : e)
  process.exit(e instanceof HazboxError ? 2 : 1)
})
