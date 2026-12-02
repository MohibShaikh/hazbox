#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { HazboxError, run } from '../src/run.mjs'
import { validDomain, domainOf } from '../src/proxy.mjs'

const HELP = `hazbox: run commands and agents where they can see your project and nothing else.

  hazbox <command> [args]        run a command in the box (Linux, macOS)
  hazbox check [--json]          show what code running here could steal
  hazbox x <pkg>[@ver] [args]    show who published a package, then run it in the box
  hazbox prune [--all]           delete box state of projects that no longer exist
  hazbox --version

Run options (before the command):
  --offline          no network at all
  --localhost PORT   let the box reach one service on your localhost, e.g. 5432 (repeatable, or 5432,6379)
  --env NAME         pass one more environment variable through (repeatable)
  --allow DOMAIN     let the box reach one more domain, e.g. api.stripe.com (repeatable, or a,b;
                     .example.com allows its subdomains too). Also read from ~/.config/hazbox/allow
  --open-net         let the box reach the whole internet, not only the allowed domains
  --git-write        allow git commits inside (hooks and config stay read-only)
  --here             use this folder as the project even without a project file

Examples:
  hazbox npm install
  hazbox npm run dev
  hazbox --localhost 5432 --env DATABASE_URL npm test
  hazbox claude
  npx hazbox check
`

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

  const opts = { offline: false, extraEnv: [], here: false, gitWrite: false, localhost: [], allow: [], openNet: false }
  const rest = [...argv]
  if (rest[0] === 'run') rest.shift()
  while (rest[0]?.startsWith('--')) {
    const a = rest.shift()
    if (a === '--') break
    if (a === '--offline') opts.offline = true
    else if (a === '--env') {
      const name = rest.shift()
      if (name?.includes('=')) throw new HazboxError(`--env takes a name, not a value: values on a command line are readable by every user on this machine. Set it in your shell first, then pass the name: ${name.split('=')[0]}=... hazbox --env ${name.split('=')[0]} <command>`)
      if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new HazboxError('--env needs a variable name')
      opts.extraEnv.push(name)
    }
    else if (a === '--allow') {
      const ds = (rest.shift() ?? '').split(',').map(domainOf)
      if (!ds.every(validDomain)) throw new HazboxError('--allow needs a domain or domains, like --allow api.stripe.com or --allow .example.com')
      opts.allow.push(...ds)
    }
    else if (a === '--open-net') opts.openNet = true
    else if (a === '--here') opts.here = true
    else if (a === '--git-write') opts.gitWrite = true
    else if (a === '--localhost') {
      const ports = (rest.shift() ?? '').split(',')
      if (!ports.every(p => /^\d+$/.test(p) && +p > 0 && +p < 65536)) throw new HazboxError('--localhost needs a port or ports, like --localhost 5432 or --localhost 5432,6379')
      opts.localhost.push(...ports.map(Number))
    }
    else throw new HazboxError(`unknown option ${a}`)
  }
  if (!rest.length) throw new HazboxError('no command given. Try: hazbox npm install')
  // hazbox --offline x pkg: run options before x apply to it.
  if (rest[0] === 'x') return (await import('../src/x.mjs')).main(rest.slice(1), opts)
  return run(rest, opts)
}

main(process.argv.slice(2)).then(code => process.exit(code ?? 0), e => {
  console.error(e instanceof HazboxError ? `hazbox: ${e.message}` : e)
  process.exit(e instanceof HazboxError ? 2 : 1)
})
