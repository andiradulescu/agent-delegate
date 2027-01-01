import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

// Local stand-ins replay the native streams. They receive the real arguments and environment.
function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'delegate-models-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  function worker(name, body) {
    writeFileSync(join(home, name), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2)
const say = (event) => console.log(JSON.stringify(event))
if (!args.includes('debug') && !args.includes('api')) fs.readFileSync(0)
${body}`, { mode: 0o755 })
  }
  const cli = (...args) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), ...args], {
      cwd: home, env: { HOME: home, PATH: home }, encoding: 'utf8', input: '', timeout: 15000
    })
  return { home, worker, cli }
}

const finish = `say({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } })
say({ type: 'turn.completed' })`

function codexWorker(records, end = finish) {
  return `
const session = '01a2d169-c749-7d53-8e5a-1219d750863e'
const dir = path.join(process.env.HOME, '.codex/sessions/2027/01/01')
fs.mkdirSync(dir, { recursive: true })
say({ type: 'thread.started', thread_id: session })
const file = path.join(dir, 'rollout-2027-01-01T00-00-00-' + session + '.jsonl')
fs.appendFileSync(file, ${records}.map((r) => JSON.stringify(r)).join('\\n') + '\\n')
${end}`
}

const turn = (payload) => JSON.stringify({ type: 'turn_context', payload })

test('a Codex job shows the model and effort recorded by its own session', (t) => {
  const { worker, cli } = fixture(t)
  worker('codex', codexWorker(`[${turn({ model: 'native-default', effort: 'deep' })}]`))
  const text = cli('run', 'codex', 'hello')
  assert.equal(text.status, 0, text.stdout + text.stderr)
  assert.match(text.stdout, /^Ran native-default, effort deep$/m)
  const [job] = JSON.parse(cli('list', '--json').stdout)
  assert.deepEqual(job.modelsUsed, ['native-default'])
  assert.equal(job.effortUsed, 'deep')
  assert.match(cli('status', job.id).stdout, /codex  read-only\nRan native-default, effort deep$/m)
})

test('a resumed Codex job never shows the model of an earlier turn', (t) => {
  const { worker, cli } = fixture(t)
  worker('codex', codexWorker(`[${turn({ model: 'earlier', effort: 'deep' })}]`))
  cli('run', 'codex', 'hello')
  const [first] = JSON.parse(cli('list', '--json').stdout)
  worker('codex', codexWorker('[]'))
  assert.match(cli('send', first.id, 'again').stdout, /^Model unknown, effort not reported$/m)
  const [second] = JSON.parse(cli('list', '--json').stdout)
  worker('codex', codexWorker(`[${turn({ model: 'later' })}]`))
  assert.match(cli('send', second.id, 'again').stdout, /^Ran later, effort not reported$/m)
})

test('a resumed session without a baseline has an unknown model', async (t) => {
  const { codexModel } = await import('../plugins/delegate/src/models.mjs')
  const { home } = fixture(t)
  const recorded = codexModel(home, 's1')
  mkdirSync(join(home, 'sessions/2027/01/01'), { recursive: true })
  const path = join(home, 'sessions/2027/01/01/rollout-x-s1.jsonl')
  writeFileSync(path, turn({ model: 'earlier' }) + '\n')
  assert.deepEqual((await recorded('s1')).modelsUsed, [])
  // A truncated later record does not discard the model already read.
  writeFileSync(path, turn({ model: 'current' }) + '\n{"turn_context"')
  assert.deepEqual((await codexModel(home)('s1')).modelsUsed, ['current'])
})

test('a follow-up keeps the requested model of its job after the default changes', (t) => {
  const { worker, cli } = fixture(t)
  worker('codex', codexWorker('[]'))
  cli('defaults', 'codex', '--model', 'one', '--effort', 'low')
  const first = JSON.parse(cli('run', 'codex', '--json', 'hello').stdout)
  cli('defaults', 'codex', '--model', 'two')
  const second = JSON.parse(cli('send', first.id, '--json', 'again').stdout)
  assert.deepEqual([second.model, second.effort], ['one', 'low'])
})

test('a large stdin task reaches AGY complete and fails when a page is skipped', (t) => {
  const { home, worker, cli } = fixture(t)
  const body = (skip) => `
const dir = args[args.indexOf('--add-dir') + 1]
const names = fs.readdirSync(dir).sort((a, b) => parseInt(a) - parseInt(b)).slice(${skip})
fs.writeFileSync(path.join(process.env.HOME, 'received'), names.map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join(''))
say({ event: 'init', conversation_id: 'c1', init: { model: 'native-agy' } })
for (const n of names) say({ event: 'step_update', step_update: { state: 'DONE', tool_name: 'read_file', tool_info: { parameters: { Path: path.join(dir, n) } } } })
say({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'c1', response: 'done' } })`
  const task = 'start ' + 'line of text\n'.repeat(20000) + 'end'
  worker('agy', body(0))
  const run = (...args) => spawnSync(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), ...args, '-'], {
    cwd: home, env: { HOME: home, PATH: home }, encoding: 'utf8', input: task, timeout: 15000
  })
  const complete = run('run', 'agy')
  assert.equal(complete.status, 0, complete.stdout + complete.stderr)
  assert.match(complete.stdout, /^Ran native-agy/m)
  assert.equal(readFileSync(join(home, 'received'), 'utf8'), task)
  const [{ id }] = JSON.parse(cli('list', '--json').stdout)
  worker('agy', body(1))
  const followUp = run('send', id)
  assert.equal(followUp.status, 1)
  assert.match(followUp.stdout, /^Ran native-agy/m)
  assert.match(followUp.stdout, /missed 1 of/)
})

test('a Codex job without a usable record says that the model is unknown', (t) => {
  const { worker, cli } = fixture(t)
  for (const records of ['[]', `[{ type: 'turn_context' }]`]) {
    worker('codex', codexWorker(records))
    const text = cli('run', 'codex', '--model', 'asked', '--effort', 'low', 'hello')
    assert.equal(text.status, 0, text.stdout + text.stderr)
    assert.match(text.stdout, /^Model unknown \(requested asked\), effort not reported \(requested low\)$/m)
  }
})

test('failed jobs keep the model that ran', (t) => {
  const { worker, cli } = fixture(t)
  worker('codex', codexWorker(`[${turn({ model: 'native-default' })}]`, `say({ type: 'turn.failed', error: { message: 'boom' } })`))
  const codex = cli('run', 'codex', 'hello')
  assert.equal(codex.status, 1)
  assert.match(codex.stdout, /^Ran native-default, effort not reported$/m)
  assert.match(codex.stdout, /boom/)
  worker('claude', `say({ type: 'system', subtype: 'init', session_id: 's1', model: 'native-claude' })
say({ type: 'result', subtype: 'error', session_id: 's1', is_error: true, result: 'cap' })`)
  assert.match(cli('run', 'claude', 'hello').stdout, /^Ran native-claude, effort not reported$/m)
})

test('a worker that fails before its first event has an unknown model', (t) => {
  const { worker, cli } = fixture(t)
  worker('agy', 'process.exit(3)')
  assert.match(cli('run', 'agy', 'hello').stdout, /^Model unknown, effort not reported$/m)
})

test('a job that never launched does not claim a model', (t) => {
  const { cli } = fixture(t)
  const text = cli('run', 'agy', 'hello')
  assert.equal(text.status, 1)
  assert.doesNotMatch(text.stdout, /Ran |Model unknown/)
})

test('OpenCode reports the model and variant stored in its session', (t) => {
  const { worker, cli } = fixture(t)
  worker('opencode', `
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT)
if (args.includes('debug')) say([{ id: 'delegate-worker', mode: 'primary', permissions: config.agents['delegate-worker'].permissions }])
else if (args.includes('api')) say({ data: { id: 'ses_one', model: { providerID: 'vendor', id: 'future', variant: 'deep' } } })
else {
  say({ type: 'text', sessionID: 'ses_one', part: { text: 'done' } })
  say({ type: 'step_finish', sessionID: 'ses_one', part: { reason: 'stop' } })
}`)
  const text = cli('run', 'opencode', 'hello')
  assert.equal(text.status, 0, text.stdout + text.stderr)
  assert.match(text.stdout, /^Ran vendor\/future, effort deep$/m)
})
