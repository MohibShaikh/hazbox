// What hazbox prints, without a box. Runs everywhere.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { nearest, quote, ago, list } from '../src/ui.mjs'
const BIN = fileURLToPath(new URL('../bin/hazbox.mjs', import.meta.url))
const hz = (...a) => spawnSync(process.execPath, [BIN, ...a], { encoding: 'utf8' })

test('nearest: catches typos, not different words', () => {
  const o = ['check', 'prune', 'help']
  for (const [w, want] of [['chekc', 'check'], ['chek', 'check'], ['hlep', 'help'], ['prun', 'prune'], ['check', ''], ['claude', ''], ['ls', ''], ['make', '']]) assert.equal(nearest(w, o), want, w)
})

test('quote: what comes out can be pasted into a shell', () => {
  for (const a of ['npm', 'a b', "it's", '$(x)', '', '@scope/pkg@1.0', '!x']) assert.equal(spawnSync('sh', ['-c', `printf %s ${quote(a)}`], { encoding: 'utf8' }).stdout, a)
})

test('ago and list', () => {
  assert.deepEqual([0, 1, 59, 60, 400, 730, 3133].map(ago), ['today', '1 day ago', '59 days ago', '2 months ago', '13 months ago', '2 years ago', '8 years ago'])
  for (const l of list(Array(40).fill('some words'), 23).split('\n')) assert.ok(l.length <= 88, l)
})

test('CLI: an unknown option gets a suggestion; every command answers --help', () => {
  const r = hz('--alow', 'x.com', 'true')
  assert.equal(r.status, 2)
  assert.match(r.stderr, /no option --alow\. Did you mean --allow\?/)
  for (const a of [['--help'], ['check', '--help'], ['prune', '--help'], ['x', '--help']]) {
    const h = hz(...a)
    assert.equal(h.status, 0, a.join(' '))
    assert.match(h.stdout, /hazbox/)
  }
  assert.equal(hz('check', '--jsn').status, 2)
  assert.equal(hz('prune', '--al').status, 2)
  assert.match(hz('--offline', '--help').stdout, /Usage/)
  // One dash is an option too, not a command to box.
  assert.match(hz('-V').stderr, /no option -V/)
  assert.ok(hz('--help').stdout.split('\n').every(l => l.length < 80), 'help fits 80 columns')
})

test('CLI: no color codes when the output is not a terminal', () => {
  for (const a of [['--help'], ['check'], ['--nope']]) { const r = hz(...a); assert.doesNotMatch(r.stdout + r.stderr, /\x1b/, a.join(' ')) }
})
