import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

function fixture(t) {
  const HOME = mkdtempSync(join(tmpdir(), 'delegate-test-'))
  t.after(() => rmSync(HOME, { recursive: true, force: true }))
  return (file, args, input = '', extra = {}) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/' + file + '.mjs'), ...args], {
      env: { HOME, PATH: HOME, ...extra },
      encoding: 'utf8',
      input,
      cwd: HOME,
      timeout: 10000
    })
}

test('CLI validates usage before launching workers', (t) => {
  const run = fixture(t)
  assert.match(run('cli', ['--help']).stdout, /delegate send/)
  for (const [args, expected] of [
    [['cancel'], /job ID/],
    [['result'], /job ID/],
    [['wait'], /job ID/],
    [['send', 'fake', '--model', 'x'], /Unexpected/],
    [['run', 'agy', '--timeout', 'NaN', 'x'], /positive integer/],
    [['run', 'unknown', 'hello'], /Expected claude/],
    [['run', 'codex', '--mode', 'anything', 'hello'], /Invalid mode/],
    [['run', 'codex', 'hello', '--inspect', 'missing'], /Unknown job/]
  ]) {
    const result = run('cli', args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, expected)
  }
  assert.match(run('cli', ['run', 'agy', 'hi'], '', { DELEGATE_CHILD: '1' }).stderr, /Recursive/)
})

test('a missing executable is reported on the right job and retained across CLI invocations', (t) => {
  const run = fixture(t)
  const result = run('cli', ['run', 'claude', '--json', '--team', 'alpha', '--role', 'advisor'], 'inspect')
  assert.equal(result.status, 1)
  const job = JSON.parse(result.stdout)
  assert.equal(job.status, 'failed')
  assert.match(job.error, /ENOENT/)
  const history = JSON.parse(run('cli', ['list', '--json', '--team', 'alpha']).stdout)
  assert.equal(history[0].role, 'advisor')
  assert.deepEqual(JSON.parse(run('cli', ['list', '--json', '--team', 'beta']).stdout), [])
  assert.deepEqual(JSON.parse(run('cli', ['result', job.id, '--json']).stdout), job)
  assert.match(run('cli', ['send', job.id, 'follow up']).stderr, /native session/)
})

test('stdio MCP negotiates tools, validates arguments and suppresses recursion', (t) => {
  const run = fixture(t)
  const requests =
    [
      ['initialize', { protocolVersion: '2025-06-18' }],
      ['tools/list'],
      ['tools/call', { name: 'spawn_agent', arguments: { agent: 'claude', task: 't', cwd: 'relative' } }],
      ['tools/call', { name: 'wait_agent', arguments: { ids: [], cwd: process.cwd() } }],
      [
        'tools/call',
        { name: 'spawn_agent', arguments: { agent: 'agy', cwd: process.cwd(), task: 't', extra: true } }
      ],
      ['tools/call', { name: 'get_agent', arguments: { cwd: process.cwd(), team: 'example' } }],
      ['ping'],
      ['unknown']
    ]
      .map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      .join('\n') + '\n'
  const result = run('mcp', [], requests)
  assert.equal(result.stderr, '')
  const rows = result.stdout
    .trim()
    .split('\n')
    .map(JSON.parse)
    .sort((a, b) => a.id - b.id)
  assert.equal(rows[0].result.protocolVersion, '2025-06-18')
  assert.deepEqual(
    rows[1].result.tools.map((t) => t.name),
    ['list_agents', 'spawn_agent', 'get_agent', 'wait_agent', 'send_message', 'cancel_agent']
  )
  for (const i of [2, 3, 4]) assert.equal(rows[i].result.isError, true)
  assert.equal(rows[5].result.content[0].text, '[]')
  assert.deepEqual(rows[6].result, {})
  assert.equal(rows[7].error.code, -32601)
  const nested = run('mcp', [], requests.split('\n')[1] + '\n', { DELEGATE_CHILD: '1' })
  assert.deepEqual(JSON.parse(nested.stdout).result.tools, [])
})

test('all hosts and MCP advertise the package version', async (t) => {
  const { readFileSync } = await import('node:fs')
  const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
  const version = json('package.json').version
  for (const host of ['claude', 'codex', 'antigravity'])
    assert.equal(json('plugins/delegate/.' + host + '-plugin/plugin.json').version, version)
  assert.equal(json('.claude-plugin/marketplace.json').plugins[0].version, version)
  const init = fixture(t)('mcp', [], '{"jsonrpc":"2.0","id":0,"method":"initialize"}\n')
  assert.equal(JSON.parse(init.stdout).result.serverInfo.version, version)
})
