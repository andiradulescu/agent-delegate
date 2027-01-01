import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
const now = new Date().toISOString(), old = '2020-01-01T00:00:00.000Z'
fs.writeFileSync(file, ${records}.map((r) => JSON.stringify(r)).join('\\n') + '\\n')
${end}`
}

const turn = (time, payload) => `{ timestamp: ${time}, type: 'turn_context', payload: ${JSON.stringify(payload)} }`

test('a Codex job shows the model and effort recorded by its own session', (t) => {
  const { worker, cli } = fixture(t)
  worker('codex', codexWorker(`[${turn('old', { model: 'earlier' })}, ${turn('now', { model: 'native-default', effort: 'deep' })}]`))
  const text = cli('run', 'codex', 'hello')
  assert.equal(text.status, 0, text.stdout + text.stderr)
  assert.match(text.stdout, /^Ran native-default, effort deep$/m)
  const [job] = JSON.parse(cli('list', '--json').stdout)
  assert.deepEqual(job.modelsUsed, ['native-default'])
  assert.equal(job.effortUsed, 'deep')
  assert.match(cli('status', job.id).stdout, /^Ran native-default, effort deep/m)
})

test('a Codex job without a current record says that the model is unknown', (t) => {
  const { worker, cli } = fixture(t)
  for (const records of ['[]', `[${turn('old', { model: 'earlier' })}]`, `['not a record']`]) {
    worker('codex', codexWorker(records))
    const text = cli('run', 'codex', '--model', 'asked', '--effort', 'low', 'hello')
    assert.equal(text.status, 0, text.stdout + text.stderr)
    assert.match(text.stdout, /^Model unknown \(requested asked\), effort not reported \(requested low\)$/m)
    assert.doesNotMatch(text.stdout, /earlier/)
  }
})

test('failed jobs keep the model that ran', (t) => {
  const { worker, cli } = fixture(t)
  worker('codex', codexWorker(`[${turn('now', { model: 'native-default' })}]`, `say({ type: 'turn.failed', error: { message: 'boom' } })`))
  const codex = cli('run', 'codex', 'hello')
  assert.equal(codex.status, 1)
  assert.match(codex.stdout, /^Ran native-default, effort not reported$/m)
  assert.match(codex.stdout, /boom/)
  worker('claude', `say({ type: 'system', subtype: 'init', session_id: 's1', model: 'native-claude' })
say({ type: 'result', subtype: 'error', session_id: 's1', is_error: true, result: 'cap' })`)
  assert.match(cli('run', 'claude', 'hello').stdout, /^Ran native-claude, effort not reported$/m)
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
