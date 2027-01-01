import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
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
    [['run', 'agy', '--diff', 'working', '--mode', 'workspace-write', 'test'], /fresh read-only/],
    [['run', 'agy', '--diff', 'working', '--inspect', 'abc', 'test'], /fresh read-only/],
    [['run', 'agy', '--steerable', 'test'], /read-only Codex/],
    [['run', 'codex', '--mode', 'workspace-write', '--steerable', 'test'], /read-only Codex/],
    [['steer', 'missing', 'test'], /Unknown job/],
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
  assert.match(job.error, /PATH.*claude --version/)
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
  assert.equal(rows[1].result.tools.find((t) => t.name === 'spawn_agent').inputSchema.properties.diffs.type, 'array')
  assert.deepEqual(
    rows[1].result.tools.map((t) => t.name),
    [
      'list_agents',
      'spawn_agent',
      'get_agent',
      'wait_agent',
      'send_message',
      'recover_queue',
      'steer_agent',
      'cancel_agent',
      'watch_agent',
      'check_agent',
      'cleanup_worktree',
      'team_handoff'
    ]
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
  const run = fixture(t)
  assert.equal(run('cli', ['--version']).stdout.trim(), version)
  const init = run('mcp', [], '{"jsonrpc":"2.0","id":0,"method":"initialize"}\n')
  assert.equal(JSON.parse(init.stdout).result.serverInfo.version, version)
})

test('watch command survives MCP restart, discloses only status and returns the job on acknowledgement', (t) => {
  const run = fixture(t)
  const job = JSON.parse(run('cli', ['run', 'agy', '--json', 'private worker task']).stdout)
  function call(name, args, client = 'claude-code', meta = {}) {
    const input =
      [
        ['initialize', { clientInfo: { name: client } }],
        ['tools/call', { name, arguments: { cwd: job.cwd, ...args }, _meta: meta }]
      ]
        .map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }))
        .join('\n') + '\n'
    const result = run('mcp', [], input)
    assert.equal(result.stderr, '')
    const row = result.stdout
      .trim()
      .split('\n')
      .map(JSON.parse)
      .find((x) => x.id === 1)
    if (row.result.isError) throw Error(row.result.content[0].text)
    return JSON.parse(row.result.content[0].text)
  }
  const opts = { ids: [job.id], policy: 'on-failure' }
  assert.throws(() => call('watch_agent', opts, 'codex-mcp-client'), /thread/)
  assert.throws(() => call('watch_agent', { ...opts, threadId: 'untrusted' }), /Invalid/)
  const watch = call('watch_agent', opts)
  assert.ok(watch.command.includes(watch.id))
  // A sandboxed monitor cannot open the jobs database or create a home directory.
  const line = run('cli', ['watch', '--subscription', watch.id], '', { HOME: resolve('package.json') })
  assert.equal(line.status, 0)
  assert.ok(line.stdout.includes(job.id + ' failed'))
  assert.doesNotMatch(line.stdout, /private worker task|ENOENT/)
  assert.equal(run('cli', ['watch', '--subscription', watch.id]).stdout, '')
  assert.equal(call('get_agent', { event: watch.id }).jobs[0].id, job.id)
  assert.equal(call('get_agent', { event: watch.id }).duplicate, true)
})

test('two competing listeners share one delivery across processes', async (t) => {
  const run = fixture(t)
  const job = JSON.parse(run('cli', ['run', 'agy', '--json', 'private task']).stdout)
  const messages =
    [
      ['initialize', {}],
      [
        'tools/call',
        { name: 'watch_agent', arguments: { cwd: job.cwd, ids: [job.id], policy: 'on-completion' } }
      ]
    ]
      .map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      .join('\n') + '\n'
  const response = run('mcp', [], messages)
  const event = JSON.parse(JSON.parse(response.stdout.trim().split('\n').at(-1)).result.content[0].text)
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const listen = () =>
    promisify(execFile)(
      process.execPath,
      [resolve('plugins/delegate/src/cli.mjs'), 'watch', '--subscription', event.id],
      { env: { HOME: job.cwd, PATH: job.cwd }, timeout: 5000 }
    )
  const deliveries = await Promise.all([listen(), listen()])
  assert.equal(deliveries.filter((r) => r.stdout.includes(job.id)).length, 1)
  assert.ok(deliveries.every((r) => !r.stderr))
})

test('CLI follows the lifecycle to failure and MCP resumes after the last seen event', (t) => {
  const run = fixture(t)
  const job = JSON.parse(run('cli', ['run', 'agy', '--json', '--background', 'private task']).stdout)
  const logs = run('cli', ['logs', job.id, '--json', '--follow'])
  assert.equal(logs.stderr, '')
  assert.equal(logs.status, 0)
  const rows = logs.stdout.trim().split('\n').map(JSON.parse)
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['queued', 'running', 'failed']
  )
  assert.doesNotMatch(logs.stdout, /private task|ENOENT/)
  const status = JSON.parse(run('cli', ['status', job.id, '--json']).stdout)
  assert.equal(status.status, 'failed')
  assert.deepEqual(status.latest, rows.at(-1))
  assert.ok(!('result' in status) && !('error' in status))
  function read(args) {
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_agent', arguments: { cwd: job.cwd, id: job.id, ...args } }
    }
    const response = run('mcp', [], JSON.stringify(request) + '\n')
    assert.equal(response.stderr, '')
    return JSON.parse(response.stdout).result
  }
  const page = JSON.parse(read({ after: rows[0].seq }).content[0].text)
  assert.deepEqual(page.events, rows.slice(1))
  assert.equal(page.active, false)
  assert.equal(page.more, false)
  assert.deepEqual(JSON.parse(read({ after: rows.at(-1).seq }).content[0].text).events, [])
  for (const args of [
    { after: -1 },
    { after: 0, team: 'x' },
    { after: 0, cwd: process.cwd() },
    { after: 0, id: undefined }
  ])
    assert.equal(read(args).isError, true)
})

test('discovery works before job storage exists and explains how to check the selected CLI', (t) => {
  const run = fixture(t)
  const home = mkdtempSync(join(tmpdir(), 'delegate-discovery-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const [args, status] of [
    [['agents'], 0],
    [['agents', '--json'], 0],
    [['doctor', 'claude'], 1]
  ]) {
    const result = run('cli', args, '', { HOME: home })
    assert.equal(result.status, status, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(existsSync(join(home, '.agent-delegate')), false)
    assert.match(result.stdout, /PATH.*claude --version/)
    if (args.includes('--json')) assert.equal(JSON.parse(result.stdout)[0].available, false)
    if (args.includes('doctor')) assert.doesNotMatch(result.stdout, /codex|login unverified/)
  }
})

test('doctor reports missing CLIs without claiming that authentication failed', (t) => {
  const run = fixture(t)
  const result = run('cli', ['doctor', '--json'])
  assert.equal(result.status, 1)
  assert.equal(result.stderr, '')
  const rows = JSON.parse(result.stdout)
  assert.deepEqual(
    rows.map((row) => row.agent),
    ['claude', 'agy', 'codex', 'opencode']
  )
  for (const row of rows) {
    assert.equal(row.available, false)
    assert.equal(row.authentication, 'unverified')
    assert.equal(row.capabilities, 'unverified')
    assert.match(row.error, /ENOENT/)
  }
})

test('CLI and MCP persist ordered criteria and reject duplicates before launch', (t) => {
  const run = fixture(t)
  const args = ['run', 'agy', '--json', '--criterion', 'one', '--criterion']
  const bad = run('cli', [...args, 'one', 'inspect'])
  assert.match(bad.stderr, /criteria/)
  const cli = JSON.parse(run('cli', [...args, 'two', 'inspect']).stdout)
  assert.deepEqual(cli.criteria, ['one', 'two'])
  const request = (criteria) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'spawn_agent', arguments: { agent: 'claude', task: 'inspect', cwd: cli.cwd, criteria } }
    }) + '\n'
  const invalid = JSON.parse(run('mcp', [], request([' '])).stdout)
  assert.equal(invalid.result.isError, true)
  const valid = JSON.parse(run('mcp', [], request(['three', 'four'])).stdout)
  const job = JSON.parse(valid.result.content[0].text)
  assert.deepEqual(job.criteria, ['three', 'four'])
  const terminal = JSON.parse(run('cli', ['wait', job.id, '--json']).stdout)
  assert.equal(terminal[0].status, 'failed')
  assert.match(terminal[0].error, /ENOENT/)
})

test('team handoffs survive parent changes and keep questions scoped to a project and team', (t) => {
  const run = fixture(t)
  const job = JSON.parse(run('cli', ['run', 'agy', '--json', '--team', 'blue', 'private task']).stdout)
  const cli = (...args) => run('cli', ['handoff', 'blue', '--json', ...args])
  const mcp = (args) => {
    const input =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'team_handoff', arguments: { cwd: job.cwd, team: 'blue', ...args } }
      }) + '\n'
    return JSON.parse(run('mcp', [], input).stdout).result
  }
  const first = cli('--note', 'Keep the original file')
  assert.equal(first.status, 0, first.stderr)
  const state = JSON.parse(first.stdout)
  assert.equal(state.jobs[0].id, job.id)
  assert.equal(state.jobs[0].canResume, false)
  assert.doesNotMatch(first.stdout, /private task|ENOENT/)
  const added = JSON.parse(mcp({ question: 'Which format?' }).content[0].text)
  assert.equal(added.entries[0].text, 'Keep the original file')
  const question = added.entries[1]
  assert.equal(question.kind, 'question')
  assert.equal(mcp({ team: 'other', answer: 'JSON', to: question.id }).isError, true)
  assert.equal(mcp({ cwd: '/', answer: 'JSON', to: question.id }).isError, true)
  assert.equal(mcp({ note: 'a', decision: 'b' }).isError, true)
  assert.equal(mcp({ to: question.id }).isError, true)
  assert.equal(cli('--answer', 'JSON').status, 1)
  assert.equal(cli('--answer', 'JSON', '--to', question.id).status, 0)
  assert.equal(mcp({ answer: 'XML', to: question.id }).isError, true)
  assert.equal(mcp({ answer: 'XML', to: state.entries[0].id }).isError, true)
  const final = JSON.parse(cli('--decision', 'Use JSON').stdout)
  assert.deepEqual(
    final.entries.map((e) => e.kind),
    ['note', 'question', 'answer', 'decision']
  )
  assert.equal(final.entries[2].to, question.id)
  assert.deepEqual(JSON.parse(mcp({}).content[0].text), final)
  assert.equal(mcp({ team: 'missing' }).isError, true)
  assert.equal(run('cli', ['handoff', 'blue', '--note', 'hidden'], '', { DELEGATE_CHILD: '1' }).status, 1)
  assert.doesNotMatch(run('cli', ['list', '--json']).stdout, /Keep the original file|Which format/)
})

test('a missing plugin worker refuses launch before spending a team turn', async (t) => {
  const { cpSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'delegate-upgrade-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const src = join(home, 'src')
  cpSync(resolve('plugins/delegate/src'), src, {
    recursive: true,
    filter: (file) => !file.endsWith('/worker.mjs')
  })
  const cli = (...args) =>
    spawnSync(process.execPath, [join(src, 'cli.mjs'), ...args], {
      env: { HOME: home, PATH: home },
      cwd: home,
      encoding: 'utf8',
      timeout: 10000
    })
  assert.equal(cli('handoff', 'upgrade', '--max-turns', '1').status, 0)
  const result = cli('run', 'agy', '--background', '--team', 'upgrade', 'review')
  assert.match(result.stderr, /restart/i)
  assert.equal(result.status, 1)
  assert.equal(JSON.parse(cli('handoff', 'upgrade', '--json').stdout).budget.turns, 0)
})

test('parents can see which read-only agents can run Git', (t) => {
  const run = fixture(t)
  const rows = JSON.parse(run('cli', ['agents', '--json']).stdout)
  assert.match(rows.find((row) => row.agent === 'agy').readOnly.gitReview, /diffs.*HEAD~1\.\.HEAD/)
  assert.deepEqual(rows.map((row) => [row.agent, row.readOnly.shell]), [
    ['claude', false], ['agy', false], ['codex', true], ['opencode', false]
  ])
})

test('repeated CLI diff options reach the supervisor without launching an agent on a bad range', (t) => {
  const run = fixture(t)
  const result = run('cli', ['run', 'agy', '--json', '--diff', 'working', '--diff', 'api:HEAD~1..HEAD', 'test'])
  assert.equal(result.status, 1)
  const job = JSON.parse(result.stdout)
  assert.deepEqual(job.diffs, ['working', 'api:HEAD~1..HEAD'])
  assert.match(job.error, /Cannot prepare diff/)
  assert.equal(job.event, null)
})

test('file options belong to the preceding CLI diff and MCP rejects empty selections', (t) => {
  const run = fixture(t)
  const args = ['run', 'agy', '--json', '--diff', 'api:working', '--file', 'a', '--file=b', '--diff', 'web:working', 'test']
  const result = run('cli', args)
  const job = JSON.parse(result.stdout)
  assert.deepEqual(job.diffs, [{ range: 'api:working', files: ['a', 'b'] }, 'web:working'])
  assert.match(run('cli', ['run', 'agy', '--file', 'a', 'task']).stderr, /after --diff/)
  const requests = [[], ['../outside'], ['contract.js']].map((files, id) => JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: 'spawn_agent', arguments: {
      cwd: process.cwd(), agent: 'agy', task: 'test', mode: id === 2 ? 'workspace-write' : 'read-only',
      diffs: [{ range: 'working', files }]
    } }
  }))
  const rows = run('mcp', [], requests.join('\n') + '\n').stdout.trim().split('\n').map(JSON.parse).sort((a, b) => a.id - b.id)
  assert.equal(rows[0].result.isError, true)
  assert.equal(rows[1].result.isError, true)
  assert.match(rows[2].result.content[0].text, /fresh read-only/)
})

test('context options group with their preceding CLI diff and MCP validates context selections', (t) => {
  const run = fixture(t)
  assert.match(run('cli', ['--help']).stdout, /--context PATH/)
  const args = [
    'run', 'agy', '--json',
    '--diff', 'api:working', '--context', 'h1', '--file', 'a', '--context=h2', '--file=b',
    '--diff', 'web:working', '--context', 'c',
    'test'
  ]
  const job = JSON.parse(run('cli', args).stdout)
  assert.deepEqual(job.diffs, [
    { range: 'api:working', context: ['h1', 'h2'], files: ['a', 'b'] },
    { range: 'web:working', context: ['c'] }
  ])
  assert.match(run('cli', ['run', 'agy', '--context', 'a', 'task']).stderr, /after --diff/)
  assert.match(run('cli', ['send', 'fake', '--context', 'a', 'task']).stderr, /Unexpected/)
  const requests = [
    ['tools/list'],
    ['tools/call', { name: 'spawn_agent', arguments: { cwd: process.cwd(), agent: 'agy', task: 'test', diffs: [{ range: 'working' }] } }],
    ['tools/call', { name: 'spawn_agent', arguments: { cwd: process.cwd(), agent: 'agy', task: 'test', diffs: [{ range: 'working', context: [] }] } }],
    ['tools/call', { name: 'spawn_agent', arguments: { cwd: process.cwd(), agent: 'agy', task: 'test', diffs: [{ range: 'working', context: ['../outside'] }] } }],
    ['tools/call', { name: 'spawn_agent', arguments: { cwd: process.cwd(), agent: 'agy', task: 'test', mode: 'workspace-write', diffs: [{ range: 'working', context: ['helper.js'] }] } }]
  ].map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  const rows = run('mcp', [], requests.join('\n') + '\n').stdout.trim().split('\n').map(JSON.parse).sort((a, b) => a.id - b.id)
  const diffItem = rows[0].result.tools.find((tool) => tool.name === 'spawn_agent').inputSchema.properties.diffs.items.anyOf[1]
  assert.deepEqual(diffItem.required, ['range'])
  assert.equal(diffItem.properties.context.type, 'array')
  assert.equal(rows[1].result.isError, true)
  assert.equal(rows[2].result.isError, true)
  assert.equal(rows[3].result.isError, true)
  assert.match(rows[4].result.content[0].text, /fresh read-only/)
})
