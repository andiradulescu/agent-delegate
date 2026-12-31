import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { processPresent, runChild } from '../plugins/delegate/src/agents.mjs'

test('a process with redirected pipes cannot outlive its completed group', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    require('node:child_process').spawn('/bin/sleep', ['10'], { stdio: 'ignore' }).unref()
  `
    ],
    { detached: true }
  )
  await assert.rejects(runChild(child, ''), /Missing final response/)
  assert.equal(processPresent(-child.pid), false)
})

test('cancellation and deadlines wait for a resistant process to stop', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    process.on('SIGTERM', () => {})
    setInterval(() => {}, 1000)
    process.stdout.write('ready\\n')
  `
    ],
    { detached: true }
  )
  const ready = once(child.stdout, 'data')
  const controller = new AbortController()
  const run = runChild(child, '', { signal: controller.signal })
  await ready
  controller.abort(Error('Worker deadline exceeded'))
  await assert.rejects(run, /Worker deadline exceeded/)
  assert.equal(child.signalCode, 'SIGKILL')
  assert.equal(processPresent(-child.pid), false)
})

test('a worker that exits before reading a large review cannot report success', async () => {
  const child = spawn(
    process.execPath,
    ['-e', `process.stdout.write(JSON.stringify({
      event: 'result', result: { status: 'SUCCESS', conversation_id: 'test', response: 'done' }
    }) + '\\n')`],
    { detached: true }
  )
  // Exceed the pipe capacity so the OS reports an incomplete write on exit.
  await assert.rejects(runChild(child, 'x'.repeat(4 * 1024 * 1024)), /incomplete worker input/i)
})
