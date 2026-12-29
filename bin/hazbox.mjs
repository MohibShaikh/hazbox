#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { HazboxError, run, checkOptions, openEventsFor } from '../src/run.mjs'
import { validDomain, domainOf } from '../src/proxy.mjs'
import { bold, dim, cyan, red, nearest, mascot } from '../src/ui.mjs'

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version
const INTRO = `
${mascot('hello', ['', `${bold('hazbox')} ${dim(VERSION)}`, 'Runs code where it sees your project and nothing else.'])}
${bold('Usage')}
  hazbox ${cyan('<command>')}     run any command in the box
  hazbox ${cyan('check')}         see what code can reach on this machine
  hazbox ${cyan('x <package>')}   see who published a package, then run it in the box
  hazbox ${cyan('prune')}         clean up after deleted projects

${bold('Examples')}
  hazbox npm install
  hazbox npm run dev
  hazbox claude
`
const HELP = `${INTRO}
${bold('Options')} ${dim('(before the command)')}

  Network
    --allow SITE        also allow a site, like api.stripe.com or .example.com
    --allow-only SITE   allow only this site, not the default list
    --localhost PORT    let it use a service on your machine, e.g. 5432
    --offline           no internet
    --open-net          the whole internet

  Access
    --env NAME          pass an environment variable through
    --git-write         let it commit (hooks and config stay read-only)
    --here              use exactly this folder as the project

  For scripts
    --events-id NAME    log to ~/.local/share/hazbox/events/NAME.jsonl
    --events-fd N       log to an open file descriptor

  Other
    --version           print the version
    check, x and prune have a --help of their own

  Repeat --allow, --allow-only, --localhost and --env, or separate sites and
  ports with commas. Sites in ~/.config/hazbox/allow are always allowed.

${dim('Details and limits: https://github.com/MohibShaikh/hazbox')}
`
const OPTIONS = ['--allow', '--allow-only', '--localhost', '--offline', '--open-net', '--env', '--git-write', '--here', '--events-id', '--events-fd', '--help', '--version']

const cliOpts = { offline: false, extraEnv: [], here: false, gitWrite: false, localhost: [], allow: [], allowOnly: false, openNet: false }

async function main(argv) {
  const cmd = argv[0]
  if (!cmd) { process.stdout.write(`${INTRO}\nAll options: hazbox --help\n`); return 2 }
  if (cmd === '-h' || cmd === '--help' || cmd === 'help') { process.stdout.write(HELP); return 0 }
  if (cmd === '--version' || cmd === '-v') {
    console.log(VERSION)
    return 0
  }
  if (cmd === 'check') return (await import('../src/check.mjs')).main(argv.slice(1))
  if (cmd === 'prune') return (await import('../src/prune.mjs')).main(argv.slice(1))
  if (cmd === 'x') return (await import('../src/x.mjs')).main(argv.slice(1))

  const opts = cliOpts
  const rest = [...argv]
  if (rest[0] === 'run') rest.shift()
  let ended = false
  while (rest[0]?.startsWith('-')) {
    const a = rest.shift()
    if (a === '--') { ended = true; break }
    if (a === '-h' || a === '--help') { process.stdout.write(HELP); return 0 }
    if (a === '-v' || a === '--version') { console.log(VERSION); return 0 }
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
    else {
      const like = nearest(a.split('=')[0], OPTIONS)
      throw new HazboxError(`there's no option ${a}.${like ? ` Did you mean ${like}?` : ''} All options: hazbox --help`)
    }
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
  console.error(e instanceof HazboxError ? `${red('hazbox:', process.stderr)} ${e.message}` : e)
  process.exit(e instanceof HazboxError ? 2 : 1)
})
