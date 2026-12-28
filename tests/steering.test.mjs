import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const home = mkdtempSync('/tmp/delegate-')
const previous = process.env.HOME
process.env.HOME = home
const { steeringSession, steeringHome, sendCorrection } = await import('../plugins/delegate/src/steering.mjs')
process.env.HOME = previous
test.after(() => rmSync(home, { recursive: true, force: true }))
steeringHome()

const policy = {
  sandbox: { type: 'readOnly' },
  approvalPolicy: 'never',
  approvalsReviewer: 'user',
  thread: { id: 'thread' }
}

function session(t) {
  const job = {
    id: randomUUID(),
    status: 'running',
    steerable: true,
    model: 'future',
    effort: 'low',
    cwd: home
  }
  const stdin = new PassThrough()
  const messages = [],
    events = []
  stdin.on('data', (data) => messages.push(JSON.parse(data)))
  const ready = Promise.withResolvers()
  const worker = steeringSession(
    job,
    'original',
    stdin,
    (event) => {
      events.push(event)
      if (event.type === 'steering.ready') ready.resolve()
    },
    ready.reject,
    () => job.status === 'running'
  )
  t.after(worker.close)
  worker.start()
  const reply = (result) => worker.receive({ id: messages.at(-1).id, result })
  reply({})
  reply({ account: {}, requiresOpenaiAuth: true })
  assert.equal(messages.at(-1).method, 'thread/start')
  assert.equal(messages.at(-1).params.model, 'future')
  return { job, reply, messages, events, ready: ready.promise, receive: worker.receive, stdin }
}

test('steering withholds task input on policy drift or unexpected integrations', (t) => {
  for (const change of [
    { sandbox: { type: 'workspaceWrite' } },
    { sandbox: { type: 'readOnly', networkAccess: true } },
    { approvalPolicy: 'on-request' },
    { approvalsReviewer: 'auto_review' }
  ]) {
    const { reply, messages } = session(t)
    assert.throws(() => reply({ ...policy, ...change }), /read-only policy/)
    assert.equal(messages.at(-1).method, 'thread/start')
  }
  const { reply, messages } = session(t)
  reply(policy)
  assert.throws(() => reply({ data: [{ name: 'unexpected' }] }), /MCP servers/)
  assert.equal(messages.at(-1).method, 'mcpServerStatus/list')
})

test(
  'corrections bind to the live turn, deduplicate and preserve one usage report',
  { timeout: 5000 },
  async (t) => {
    const { job, reply, messages, events, ready, receive, stdin } = session(t)
    reply(policy)
    const listening = new Promise((resolve) => stdin.once('data', resolve))
    reply({ data: [] })
    await Promise.race([listening, ready])
    assert.equal(messages.at(-1).params.effort, 'low')
    reply({ turn: { id: 'active' } })
    await ready
    const next = () => new Promise((resolve) => stdin.once('data', (data) => resolve(JSON.parse(data))))
    const written = next()
    const receipt = sendCorrection(job, 'correct', 'one')
    const request = await written
    assert.equal(request.method, 'turn/steer')
    assert.deepEqual(request.params, {
      threadId: 'thread',
      expectedTurnId: 'active',
      input: [{ type: 'text', text: 'correct' }]
    })
    reply({ turnId: 'active' })
    assert.equal((await receipt).status, 'accepted')
    assert.deepEqual(await sendCorrection(job, 'correct', 'one'), await receipt)
    assert.equal((await sendCorrection(job, 'conflict', 'one')).status, 'rejected')
    assert.equal(messages.filter((m) => m.method === 'turn/steer').length, 1)
    const other = next()
    const uncertain = sendCorrection(job, 'second', 'two')
    await other
    reply({ turnId: 'wrong' })
    assert.equal((await uncertain).status, 'unknown')
    const notify = (method, params) =>
      receive({ method, params: { threadId: 'thread', turnId: 'active', ...params } })
    for (const inputTokens of [2, 8])
      notify('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens, outputTokens: 3 } } })
    notify('turn/completed', { turn: { id: 'wrong', status: 'completed' } })
    notify('turn/completed', { turn: { id: 'active', status: 'completed' } })
    assert.deepEqual(
      events.filter((e) => e.type === 'turn.completed'),
      [{ type: 'turn.completed', usage: { input_tokens: 8, output_tokens: 3 } }]
    )
    assert.equal(existsSync(join(home, '.agent-delegate', job.id + '.sock')), false)
    await assert.rejects(sendCorrection(job, 'late'), /No active steering/)
  }
)

test('steering login validates its private home before launching Codex or opening job state', async (t) => {
  const { spawnSync } = await import('node:child_process')
  const { mkdirSync, symlinkSync, statSync, readdirSync } = await import('node:fs')
  const HOME = mkdtempSync('/tmp/delegate-login-')
  t.after(() => rmSync(HOME, { recursive: true, force: true }))
  const root = join(HOME, '.agent-delegate')
  const dir = join(root, 'codex')
  function run(args, extra = {}) {
    const result = spawnSync(process.execPath, ['plugins/delegate/src/cli.mjs', 'steering-login', ...args], {
      env: { HOME, PATH: HOME, ...extra },
      encoding: 'utf8'
    })
    assert.equal(result.status, 1)
    return result.stderr
  }
  assert.match(run(['wrong']), /Usage/)
  assert.match(run([], { DELEGATE_CHILD: '1' }), /Recursive delegation/)
  assert.equal(existsSync(root), false)
  assert.match(run(['status']), /codex ENOENT/)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(root), ['codex'])
  symlinkSync(join(HOME, 'missing'), join(dir, 'auth.json'))
  assert.match(run(['status']), /dedicated auth.json/)
  symlinkSync(join(HOME, 'missing'), join(dir, 'config.toml'))
  assert.match(run([]), /config-free/)
  const other = mkdtempSync('/tmp/delegate-other-')
  t.after(() => rmSync(other, { recursive: true, force: true }))
  mkdirSync(join(other, '.agent-delegate'), { mode: 0o700 })
  symlinkSync(dir, join(other, '.agent-delegate', 'codex'))
  assert.match(run(['status'], { HOME: other }), /private directory/)
})
