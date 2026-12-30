import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { activity, setupProgress, page } from '../plugins/delegate/src/progress.mjs'

test('progress stores only known tool categories, outcomes and numeric token counts', () => {
  const secret = 'private-test-value'
  const events = [
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: secret },
          { type: 'tool_use', name: 'Read', input: secret },
          { type: 'tool_use', name: secret }
        ]
      }
    },
    {
      type: 'item.completed',
      item: {
        type: 'command_execution',
        command: secret,
        exit_code: 1,
        aggregated_output: 'Command denied by sandbox'
      }
    },
    {
      event: 'step_update',
      step_update: { state: 'ACTIVE', tool_name: 'write_file', tool_info: { parameters: { Path: secret } } }
    },
    {
      event: 'result',
      result: {
        response: secret,
        denied_actions: [{ action: secret }],
        usage: { input_tokens: 2, output_tokens: 4, extra: secret }
      }
    },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: secret } },
    { type: 'result', usage: { input_tokens: 0, output_tokens: 3 }, result: secret }
  ].flatMap(activity)
  assert.deepEqual(events, [
    { kind: 'tool-started', tool: 'read' },
    { kind: 'tool-started', tool: 'other' },
    { kind: 'permission-denied', tool: 'command' },
    { kind: 'tool-started', tool: 'write' },
    { kind: 'permission-denied', tool: 'other' },
    { kind: 'usage', inputTokens: 2, outputTokens: 4 },
    { kind: 'usage', inputTokens: 10 },
    { kind: 'usage', inputTokens: 0, outputTokens: 3 }
  ])
  assert.ok(!JSON.stringify(events).includes(secret))
})

test('progress pages isolate jobs and resume across interleaved records without duplication', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, created INTEGER, status TEXT, event TEXT)')
  const record = setupProgress(db)
  db.exec("INSERT INTO jobs VALUES ('a',1,'queued',NULL),('b',2,'queued',NULL)")
  for (let i = 0; i < 120; i++) {
    record('a', { type: 'turn.completed', usage: { input_tokens: i } })
    record('b', { type: 'turn.completed', usage: { input_tokens: 999 } })
  }
  const first = page(db, 'a', 0)
  assert.ok(first.more)
  const next = page(db, 'a', first.events.at(-1).seq)
  assert.equal(next.more, false)
  assert.deepEqual(
    [...first.events, ...next.events].slice(1).map((e) => e.inputTokens),
    Array.from({ length: 120 }, (_, i) => i)
  )
  db.close()
})

test('AGY response updates are sampled per worker without storing text or counting a heartbeat', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, created INTEGER, status TEXT, event TEXT)')
  const record = setupProgress(db, 5000)
  const step = { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'private' }
  for (const time of [100, 101, 5100]) record('a', { step_update: step }, time)
  record('a', { step_update: { ...step, step_type: 'user_input' } }, 10100)
  record('b', { step_update: step }, 5101)
  assert.deepEqual(page(db, 'a', 0).events, [
    { seq: 1, time: 100, kind: 'responding' },
    { seq: 2, time: 5100, kind: 'responding' }
  ])
  assert.equal(page(db, 'b', 0).events.length, 1)
  db.close()
})
