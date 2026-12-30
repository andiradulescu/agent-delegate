import test from 'node:test'
import assert from 'node:assert/strict'
import { agents, invocation, consume } from '../plugins/delegate/src/agents.mjs'

for (const agent of agents) {
  test(agent + ' uses native defaults and forwards arbitrary model IDs and effort', () => {
    const task = '--flag\n"quoted"'
    const { args, input } = invocation({ agent }, task)
    assert.ok(!args.includes('--model') && !args.includes('--effort'))
    assert.equal(agent === 'agy' ? JSON.parse(input).message.content : input, task)
    const model = 'vendor/model-2045:preview'
    const run = invocation({ agent, model, effort: 'future', session: 's1' }, task)
    const selection =
      agent === 'opencode' ? ['--model', model + '#future'] : ['--model', model, '--effort', 'future']
    const index = run.args.indexOf('--model')
    assert.deepEqual(run.args.slice(index, index + selection.length), selection)
    assert.ok(run.args.includes('s1'))
    assert.throws(() => invocation({ agent, model: '-x' }, task), /Invalid/)
    assert.throws(() => invocation({ agent, session: '--last' }, task), /session/)
  })
}

test('AGY retains the init session on a failed response', () => {
  const state = {}
  consume(state, { event: 'init', conversation_id: 'c1', init: { model: 'm1' } })
  consume(state, { event: 'result', result: { status: 'FAILED', response: 'partial' } })
  assert.equal(state.error, 'FAILED')
  assert.deepEqual(state.modelsUsed, ['m1'])
  assert.equal(state.session, 'c1')
  const { args } = invocation({ agent: 'agy' }, 'inspect')
  const settings = JSON.parse(args[args.indexOf('--settings') + 1])
  assert.ok(settings.permissions.deny.includes('command(*)'))
  assert.ok(settings.permissions.deny.includes('write_file(*)'))
})

test('incomplete Claude and Codex turns never become successful answers', () => {
  const claude = {},
    codex = {}
  consume(claude, { type: 'result', session_id: 's1', subtype: 'error_max_turns', result: 'cap' })
  assert.equal(claude.error, 'cap')
  consume(codex, { type: 'item.completed', item: { type: 'reasoning', text: 'ignore' } })
  consume(codex, { type: 'turn.failed', error: { message: 'boom' } })
  assert.equal(codex.result, undefined)
  assert.equal(codex.error, 'boom')
})

test('session identifiers arrive before completion and commentary is never a final result', () => {
  const state = {}
  consume(state, { type: 'thread.started', thread_id: 't1' })
  consume(state, {
    type: 'item.completed',
    item: { type: 'agent_message', phase: 'commentary', text: 'not done' }
  })
  assert.equal(state.session, 't1')
  assert.equal(state.result, undefined)
  consume(state, {
    type: 'item.completed',
    item: { type: 'agent_message', phase: 'final_answer', text: 'verified' }
  })
  consume(state, { type: 'turn.completed' })
  assert.equal(state.result, 'verified')
  const claude = {}
  consume(claude, { type: 'system', subtype: 'init', session_id: 's1', model: 'native' })
  assert.equal(claude.session, 's1')
  assert.deepEqual(claude.modelsUsed, ['native'])
  const agy = {}
  consume(agy, { event: 'result', result: null })
  assert.equal(agy.error, 'AGY failed')
})

test('Codex workers disable cached plugins for steering, execution and follow-ups', () => {
  for (const options of [{ steerable: true }, {}, { session: 's1', steeringSession: true }]) {
    const { args } = invocation({ agent: 'codex', ...options }, 'check')
    assert.ok(args.some((arg, i) => arg === '--disable' && args[i + 1] === 'plugins'))
  }
})

test('Codex workers retain sandbox restrictions without unattended approval escalation', () => {
  for (const mode of ['read-only', 'workspace-write', 'worktree']) {
    for (const session of [undefined, 's1']) {
      const { args } = invocation({ agent: 'codex', mode, session }, 'check')
      assert.equal(args[args.indexOf('--sandbox') + 1], mode === 'read-only' ? mode : 'workspace-write')
      assert.ok(args.includes('approval_policy="never"'))
      assert.equal(args[args.indexOf('--approvals-reviewer') + 1], 'user')
    }
  }
})

test('AGY never relies on auto approval or plan mode for headless permissions', () => {
  for (const mode of ['read-only', 'workspace-write', 'worktree']) {
    const { args } = invocation({ agent: 'agy', mode }, 'check')
    const settings = JSON.parse(args[args.indexOf('--settings') + 1])
    assert.equal(settings.toolPermission, 'request-review')
    assert.ok(args.includes('--sandbox'))
    assert.ok(settings.permissions.deny.includes('mcp(*)'))
    if (mode === 'read-only') {
      assert.equal(settings.agentMode, '')
      assert.ok(!args.includes('--mode'))
      assert.ok(settings.permissions.deny.includes('write_file(*)'))
    } else assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits')
  }
})

test('Claude reports denied tools without leaking arguments even on a successful result', () => {
  const state = {}
  consume(state, {
    type: 'result',
    session_id: 's1',
    subtype: 'success',
    is_error: false,
    result: 'done',
    permission_denials: [
      { tool_name: 'Read', tool_input: { file_path: 'private' } },
      { tool_name: 'Read' },
      { tool_name: 'Write' }
    ]
  })
  assert.equal(state.session, 's1')
  assert.equal(
    state.error,
    'Claude headless permission denied for Read, Write. Check for partial changes before retrying.'
  )
})

test('AGY soft denials fail even when the CLI reports success and returns text', () => {
  for (const response of ['', 'done']) {
    const state = {}
    consume(state, {
      event: 'result',
      result: {
        status: 'SUCCESS',
        response,
        conversation_id: 's1',
        denied_actions: [{ action: 'read_file' }, { action: 'read_file' }, { action: 'command' }]
      }
    })
    assert.equal(state.session, 's1')
    assert.equal(
      state.error,
      'AGY headless permission denied for read_file, command. Check for partial changes before retrying.'
    )
  }
})

test('workers receive numbered acceptance criteria and verifiers receive the evidence format', () => {
  for (const agent of agents) {
    const criteria = ['Preserve input', 'Handle empty files']
    const { input } = invocation({ agent, criteria, inspect: 'job', role: 'verifier' }, 'Check files')
    const text = agent === 'agy' ? JSON.parse(input).message.content : input
    assert.match(text, /1\. Preserve input\n2\. Handle empty files/)
    assert.match(text, /unverified/)
    for (const invalid of [[], [' '], [1], 'text', ['a', ' a ']])
      assert.throws(() => invocation({ agent, criteria: invalid }, 'review'), /criteria/)
  }
})

test('ambiguous verifier reports cannot establish a pass', async () => {
  const { assessment } = await import('../plugins/delegate/src/criteria.mjs')
  const criteria = ['one', 'two']
  const first = { criterion: 1, status: 'pass', evidence: 'one observed' }
  const second = { criterion: 2, status: 'fail', evidence: 'two missing' }
  assert.deepEqual(assessment(criteria, JSON.stringify([first, second])), [first, second])
  const fenced = '```json\n' + JSON.stringify([first, second]) + '\n```'
  assert.deepEqual(assessment(criteria, fenced), [first, second])
  for (const result of [
    fenced + ' extra',
    'all good',
    JSON.stringify([first]),
    JSON.stringify([first, first]),
    JSON.stringify([second, first]),
    JSON.stringify([first, { ...second, evidence: '' }]),
    JSON.stringify([first, { ...second, status: 'ok' }])
  ]) {
    assert.deepEqual(
      assessment(criteria, result).map((row) => row.status),
      ['unverified', 'unverified']
    )
  }
})

test('Claude sandbox startup failures identify missing dependencies without suggesting bypass', () => {
  const state = {}
  consume(state, {
    type: 'result',
    is_error: true,
    subtype: 'error_during_execution',
    errors: ['Sandbox required but unavailable: socat not installed. Set sandbox.failIfUnavailable=false']
  })
  assert.match(state.error, /socat/)
  assert.doesNotMatch(state.error, /failIfUnavailable=false/)
})

test('AGY includes blocked commands omitted from its final permission report', () => {
  const state = {}
  for (const [step_index, tool_name] of ['read_file', 'run_command', 'run_command'].entries()) {
    consume(state, {
      event: 'step_update',
      step_update: {
        step_index, tool_name, state: 'ERROR',
        tool_info: { error: { message: 'permission check failed for private-path: user denied permission' } }
      }
    })
  }
  consume(state, { event: 'result', result: { status: 'SUCCESS', denied_actions: [{ action: 'read_file' }] } })
  assert.equal(state.error, 'AGY headless permission denied for read_file, command (2). Check for partial changes before retrying.')
})

test('AGY distinguishes a blocked step from an ordinary tool error', () => {
  for (const message of ['user denied permission', 'file missing']) {
    const state = {}
    consume(state, {
      event: 'step_update',
      step_update: { state: 'ERROR', tool_name: 'run_command', tool_info: { error: { message } } }
    })
    consume(state, { event: 'result', result: { status: 'SUCCESS', response: 'done' } })
    if (message === 'file missing') assert.equal(state.error, undefined)
    else assert.match(state.error, /permission denied for command/)
  }
})
