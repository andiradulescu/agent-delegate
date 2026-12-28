import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { diagnose } from '../plugins/delegate/src/doctor.mjs'

if (process.argv.length !== 2) throw Error('Usage: npm run discussion')
if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')

const advisors = [
  { agent: 'claude', model: process.env.PROBE_MODEL_CLAUDE || 'haiku' },
  { agent: 'agy', model: process.env.PROBE_MODEL_AGY || 'gemini-helium-low' }
]
for (const { agent } of advisors) {
  const row = diagnose(agent)
  if (row.authentication !== 'signed-in' || row.capabilities !== 'flags-present')
    throw Error('Check delegate doctor ' + agent + ' before starting paid turns')
}

const { start, wait, handoff, cancel } = await import('../plugins/delegate/src/jobs.mjs')
const team = 'discussion-' + randomUUID()
// Two turns per advisor. The token threshold stops further admissions between turns.
const maxTurns = advisors.length * 2
const maxTokens = 250000
const timeout = 90
const shared = randomUUID()
const choices = [
  [randomUUID(), shared],
  [shared, randomUUID()]
]
console.log(JSON.stringify({ team, advisors, maxTurns, maxTokens }))
handoff(team, { maxTurns, maxTokens })

async function round(tasks, previous) {
  const ids = []
  try {
    for (const [index, advisor] of advisors.entries()) {
      const job = await start(
        { ...advisor, team, role: 'advisor', timeout, task: tasks[index] },
        previous?.[index].id
      )
      ids.push(job.id)
    }
    const jobs = await wait(ids, timeout)
    for (const [index, job] of jobs.entries()) {
      assert.equal(job.status, 'completed', 'Check delegate result ' + job.id)
      assert.equal(job.mode, 'read-only')
      assert.equal(job.agent, advisors[index].agent)
      assert.ok(job.session)
      if (previous) {
        assert.equal(job.parent, previous[index].id)
        assert.equal(job.session, previous[index].session)
      }
    }
    return jobs
  } catch (error) {
    for (const id of ids) {
      const [job] = await wait([id], 0)
      if (['queued', 'running'].includes(job.status)) cancel(id)
    }
    throw error
  }
}

const first = await round(
  choices.map(
    (pair) =>
      'Do not use tools. Remember your two acceptable IDs in this order. Reply with just these IDs separated by one space. ' +
      pair.join(' ')
  )
)
for (const [index, job] of first.entries())
  assert.ok(job.result.trim() === choices[index].join(' '), 'Unexpected pair from ' + job.id)
const second = await round(
  [first[1], first[0]].map(
    (peer) =>
      'Do not use tools. Your peer accepts these IDs. ' +
      peer.result.trim() +
      '. Reply only with the one ID accepted by both you and your peer.'
  ),
  first
)
for (const job of second) assert.ok(job.result.trim() === shared, 'Unexpected intersection from ' + job.id)
const { jobs, budget } = handoff(team, {})
assert.deepEqual(jobs.map((job) => job.id).sort(), second.map((job) => job.id).sort())
assert.equal(budget.turns, maxTurns)
assert.equal(budget.missingUsage, 0)
assert.ok(budget.tokens > 0)
assert.match(budget.blocked, /turn limit/)
handoff(team, { decision: 'The only ID in both original sets was ' + shared })
console.log(JSON.stringify({ team, ids: [...first, ...second].map((job) => job.id), budget }))
