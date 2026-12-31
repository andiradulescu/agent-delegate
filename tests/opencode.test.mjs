import test from 'node:test'
import assert from 'node:assert/strict'
import { agents, invocation, consume } from '../plugins/delegate/src/agents.mjs'
import { activity } from '../plugins/delegate/src/progress.mjs'
import { environment } from '../plugins/delegate/src/environment.mjs'

const agent = 'opencode'
const session = 'ses_one'
const event = (type, part) => ({ type, sessionID: session, part })

test('OpenCode uses a private server, stdin and native provider/model#variant selection', () => {
  assert.ok(agents.includes(agent))
  const { args, input } = invocation({ agent, model: 'vendor/future', effort: 'deep', session }, 'secret')
  assert.deepEqual(args, [
    '--standalone',
    'run',
    '--format',
    'json',
    '--agent',
    'delegate-worker',
    '--session',
    session,
    '--model',
    'vendor/future#deep'
  ])
  assert.equal(input, 'secret')
  assert.ok(!invocation({ agent }, 'default').args.includes('--model'))
  assert.throws(() => invocation({ agent, effort: 'medium' }, 'check'), /--model/)
  assert.throws(() => invocation({ agent, model: 'a/b#low', effort: 'high' }, 'check'), /variant/)
  assert.throws(() => invocation({ agent, model: 'no-provider' }, 'check'), /provider/)
  assert.throws(() => invocation({ agent, model: '-a/b' }, 'check'), /model/)
  assert.throws(() => invocation({ agent, steerable: true }, 'check'), /Codex/)
  assert.deepEqual(environment(agent, { OPENCODE_CONFIG_CONTENT: 'bad', CODEX_HOME: 'bad', PATH: 'bin' }), {
    PATH: 'bin'
  })
})

test('OpenCode accepts only the completed final step and preserves the native session', () => {
  const state = {}
  consume(state, event('step_start', {}))
  assert.equal(state.session, session)
  consume(state, event('text', { text: 'Starting' }))
  consume(state, event('step_finish', { reason: 'tool-calls' }))
  assert.ok(!state.done)
  consume(state, event('step_start', {}))
  consume(state, event('text', { text: 'Final' }))
  consume(state, event('text', { text: ' answer' }))
  consume(state, event('step_finish', { reason: 'stop' }))
  assert.equal(state.result, 'Final answer')
  assert.equal(state.done, true)
  consume(state, event('step_start', {}))
  consume(state, event('step_finish', { reason: 'length' }))
  assert.ok(!state.done)
  assert.ok(!state.result)
  assert.throws(
    () => consume(state, { type: 'text', sessionID: 'ses_other', part: { text: 'wrong' } }),
    /session/
  )
})

test('OpenCode permission failures survive final text and logs retain only tool categories and usage', () => {
  const state = {}
  const denied = event('tool_use', {
    tool: 'read',
    state: { status: 'error', error: 'Permission denied: external_directory', input: { path: 'private' } }
  })
  consume(state, denied)
  consume(state, event('text', { text: 'done' }))
  consume(state, event('step_finish', { reason: 'stop' }))
  assert.match(state.error, /OpenCode headless permission denied for read/)
  assert.deepEqual(activity(denied), [{ kind: 'permission-denied', tool: 'read' }])
  assert.deepEqual(
    activity(event('step_finish', { tokens: { input: 12, output: 4, cache: { read: 30 } } })),
    [{ kind: 'usage', inputTokens: 12, outputTokens: 4 }]
  )
  const failure = {}
  consume(failure, { type: 'error', sessionID: '', error: { message: 'Unknown model' } })
  assert.equal(failure.error, 'Unknown model')
})

test('OpenCode preflight rejects missing agents and permission overrides', async () => {
  const { workerPermissions, checkPermissions, checkSession } =
    await import('../plugins/delegate/src/opencode.mjs')
  const rules = workerPermissions('read-only')
  const record = { id: 'delegate-worker', mode: 'primary', permissions: rules }
  const allow = (action) => ({ action, resource: '*', effect: 'allow' })
  assert.deepEqual(
    rules.filter((r) => r.effect === 'allow'),
    ['read', 'glob', 'grep'].map(allow)
  )
  for (const mode of ['workspace-write', 'worktree']) {
    const writeRules = workerPermissions(mode, '/project root')
    assert.deepEqual(writeRules, [
      { action: '*', resource: '*', effect: 'deny' },
      ...['read', 'glob', 'grep', 'edit'].map(allow),
      { action: 'read', resource: '*.env*', effect: 'deny' },
      { action: 'edit', resource: '/*', effect: 'deny' },
      { action: 'edit', resource: '../*', effect: 'deny' },
      { action: 'edit', resource: '/project root/*', effect: 'allow' }
    ])
    for (const root of ['/', '/path*', '/path?', '/path\\other'])
      assert.throws(() => workerPermissions(mode, root), /project path/)
    assert.throws(
      () => checkPermissions([{ ...record, permissions: writeRules }], rules),
      /permissions/
    )
    assert.throws(
      () => checkPermissions([{ ...record, permissions: writeRules }], workerPermissions(mode, '/other')),
      /permissions/
    )
  }
  assert.throws(() => checkPermissions([], rules), /permissions/)
  assert.throws(
    () => checkPermissions([{ ...record, permissions: [...rules, allow('shell')] }], rules),
    /permissions/
  )
  checkPermissions(
    [
      { ...record, permissions: [allow('*'), ...rules, { action: 'browser', resource: '*', effect: 'deny' }] }
    ],
    rules
  )
  const cwd = process.cwd()
  const data = { id: session, agent: record.id, location: { directory: cwd } }
  checkSession(data, session, cwd)
  for (const change of [
    { id: 'wrong' },
    { agent: 'build' },
    { location: { directory: '/' } },
    { permissions: [allow('edit')] }
  ])
    assert.throws(() => checkSession({ ...data, ...change }, session, cwd), /session/)
})
