import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'delegate-defaults-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const run = (file, args, input = '', extra = {}) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/' + file + '.mjs'), ...args], {
      cwd: home, env: { HOME: home, PATH: home, ...extra }, encoding: 'utf8', input, timeout: 15000
    })
  const cli = (...args) => run('cli', args)
  // The empty PATH stops each admitted job at launch, after its options are recorded.
  function selected(...args) {
    const { model, effort } = JSON.parse(cli('run', ...args, '--json', 'task').stdout)
    return [model, effort]
  }
  return { home, run, cli, selected, path: join(home, '.agent-delegate/defaults.json') }
}

test('a task choice precedes the review default, the general default and the native default', (t) => {
  const { cli, selected } = fixture(t)
  assert.deepEqual(selected('codex'), [undefined, undefined])
  assert.equal(cli('defaults', 'codex', '--model', 'general', '--effort', 'low').status, 0)
  assert.deepEqual(selected('codex'), ['general', 'low'])
  assert.deepEqual(selected('claude'), [undefined, undefined])
  assert.deepEqual(selected('codex', '--role', 'reviewer'), ['general', 'low'])
  assert.equal(cli('defaults', 'codex', '--review', '--model', 'careful', '--effort', 'high').status, 0)
  assert.deepEqual(selected('codex'), ['general', 'low'])
  assert.deepEqual(selected('codex', '--role', 'reviewer'), ['careful', 'high'])
  assert.deepEqual(selected('codex', '--diff', 'working'), ['careful', 'high'])
  assert.deepEqual(selected('codex', '--role', 'reviewer', '--model', 'named'), ['named', undefined])
  assert.deepEqual(selected('codex', '--effort', 'medium'), ['general', 'medium'])
})

test('a saved effort applies only to the saved model it accompanies', (t) => {
  const { cli, selected } = fixture(t)
  cli('defaults', 'codex', '--model', 'general', '--effort', 'low')
  cli('defaults', 'codex', '--review', '--model', 'careful')
  assert.deepEqual(selected('codex', '--role', 'reviewer'), ['careful', undefined])
  cli('defaults', 'codex', '--review', '--effort', 'high')
  assert.deepEqual(selected('codex', '--role', 'reviewer'), ['general', 'high'])
  cli('defaults', 'codex', '--model', 'other')
  assert.deepEqual(selected('codex'), ['other', undefined])
})

test('defaults are private, listed, cleared and never written by a worker', (t) => {
  const { cli, run, selected, path, home } = fixture(t)
  assert.match(cli('defaults').stdout, /No saved defaults/)
  assert.equal(existsSync(join(home, '.agent-delegate/jobs.db')), false)
  cli('list')
  cli('defaults', 'agy', '--model', 'one')
  cli('defaults', 'agy', '--review', '--model', 'two', '--effort', 'high')
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.match(cli('defaults').stdout, /^agy  model one\nagy reviews  model two  effort high$/m)
  assert.deepEqual(JSON.parse(cli('defaults', '--json').stdout), {
    agy: { model: 'one', review: { model: 'two', effort: 'high' } }
  })
  const rows = JSON.parse(cli('agents', '--json').stdout)
  assert.equal(rows.find((row) => row.agent === 'agy').defaults.model, 'one')
  assert.ok(!('defaults' in rows.find((row) => row.agent === 'codex')))
  const db = new DatabaseSync(join(home, '.agent-delegate/jobs.db'))
  const source = { cwd: home, mode: 'workspace-write', agent: 'codex' }
  db.prepare("INSERT INTO jobs VALUES ('made',?,?,'completed',1,1,1,NULL,?,NULL)").run(
    home, JSON.stringify(source), JSON.stringify({ revision: { head: null, fingerprint: 'x' } })
  )
  db.close()
  assert.deepEqual(selected('agy', '--inspect', 'made'), ['two', 'high'])
  const saved = readFileSync(path, 'utf8')
  const refused = run('cli', ['defaults', 'agy', '--model', 'three'], '', { DELEGATE_CHILD: '1' })
  assert.match(refused.stderr, /Recursive/)
  assert.equal(readFileSync(path, 'utf8'), saved)
  cli('defaults', 'agy', '--review', '--clear')
  assert.deepEqual(selected('agy', '--role', 'reviewer'), ['one', undefined])
  cli('defaults', 'agy', '--clear')
  assert.deepEqual(selected('agy'), [undefined, undefined])
})

test('invalid settings are refused without changing the file and a damaged file is named', (t) => {
  const { cli, path } = fixture(t)
  cli('defaults', 'codex', '--model', 'good')
  const saved = readFileSync(path, 'utf8')
  for (const [args, expected] of [
    [['codex', '--model=-x'], /Invalid --model/],
    [['codex', '--review'], /--model, --effort or --clear/],
    [['codex', '--clear', '--model', 'x'], /--clear/],
    [['--model', 'x'], /Expected claude/],
    [['other', '--model', 'x'], /Expected claude/],
    [['opencode', '--effort', 'high'], /--model/],
    [['opencode', '--model', 'a/b#deep'], /--effort/],
    [['codex', 'extra', '--model', 'x'], /Expected one agent/]
  ]) {
    const result = cli('defaults', ...args)
    assert.equal(result.status, 1, args.join(' '))
    assert.match(result.stderr, expected)
  }
  assert.equal(readFileSync(path, 'utf8'), saved)
  for (const damaged of ['{', '[]', '{"codex":{"model":7}}', '{"codex":"x"}']) {
    writeFileSync(path, damaged)
    const result = cli('run', 'codex', 'task')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /defaults\.json/)
    assert.match(cli('run', 'codex', '--model', 'named', 'task').stdout, /ENOENT/)
  }
  writeFileSync(path, '{')
  const rows = cli('agents', '--json')
  assert.equal(rows.status, 0)
  assert.match(JSON.parse(rows.stdout)[0].defaultsError, /defaults\.json/)
  writeFileSync(path, '{"codex":null}')
  assert.match(cli('defaults').stdout, /codex  invalid settings/)
  assert.equal(cli('defaults', 'codex', '--review', '--clear').status, 0)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {})
  writeFileSync(path, '{"codex":{"review":false}}')
  assert.match(cli('defaults').stdout, /codex reviews  invalid settings/)
  for (const review of ['null', '{"model":false}']) {
    writeFileSync(path, '{"codex":{"model":"general","review":' + review + '}}')
    assert.match(cli('defaults').stdout, /^codex  model general\ncodex reviews  invalid settings$/m)
    assert.match(cli('run', 'codex', '--role', 'reviewer', 'task').stderr, /defaults\.json/)
    assert.match(cli('run', 'codex', 'task').stdout, /ENOENT/)
  }
  cli('defaults', 'codex', '--model', 'good')
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { codex: { model: 'good' } })
  writeFileSync(path, '{"codex":"x"}')
  // One agent's damaged entry neither blocks another agent nor its own removal.
  assert.match(cli('run', 'claude', 'task').stdout, /ENOENT/)
  assert.equal(cli('defaults', 'codex', '--clear').status, 0)
  assert.match(cli('run', 'codex', 'task').stdout, /ENOENT/)
})

test('a run without a model explains how to save one and MCP jobs use the same defaults', (t) => {
  const { cli, run, home } = fixture(t)
  const hint = /delegate defaults codex --model/
  assert.match(cli('run', 'codex', 'task').stderr, hint)
  assert.doesNotMatch(cli('run', 'codex', '--model', 'x', 'task').stderr, hint)
  cli('defaults', 'codex', '--model', 'general')
  assert.doesNotMatch(cli('run', 'codex', 'task').stderr, hint)
  const request = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'spawn_agent', arguments: { cwd: home, agent: 'codex', task: 'task' } }
  })
  const reply = JSON.parse(run('mcp', [], request + '\n').stdout)
  assert.equal(JSON.parse(reply.result.content[0].text).model, 'general')
})
