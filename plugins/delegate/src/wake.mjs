import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const run = promisify(execFile)
// Bound one queue invocation and two retries when the OS cannot create a process.
const queueTimeout = 30000
const retryDelays = [250, 1000]
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export const policies = ['never', 'on-completion', 'on-failure', 'when-all-finished']

export function parentThread(client, meta) {
  if (client !== 'codex-mcp-client') return null
  if (typeof meta?.threadId !== 'string' || !uuid.test(meta.threadId))
    throw Error('No trusted Codex thread ID. Use wait_agent instead.')
  return meta.threadId
}

// Terminal jobs are the durable events. A subscription freezes membership before delivery.
export function setup(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS watches(
    id TEXT PRIMARY KEY, root TEXT NOT NULL, ids TEXT NOT NULL, policy TEXT NOT NULL,
    thread TEXT, owner TEXT NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL,
    UNIQUE(root,owner,ids))`)
}

export function subscribe(db, root, ids, policy, thread = null, owner = thread ?? randomUUID()) {
  if (!policies.includes(policy)) throw Error('Unknown wake policy')
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== 'string' || !uuid.test(id)))
    throw Error('Expected explicit job UUIDs')
  const members = [...new Set(ids)].sort()
  if (members.length > 1 && !['never', 'when-all-finished'].includes(policy))
    throw Error('Use when-all-finished for multiple jobs')
  const key = JSON.stringify(members)
  const lookup = db.prepare('SELECT status FROM jobs WHERE root=? AND id=?')
  for (const id of members) if (!lookup.get(root, id)) throw Error('Unknown job in this project')
  const now = Date.now()
  if (policy === 'never') {
    db.prepare(
      "UPDATE watches SET state='suppressed',updated=? WHERE root=? AND owner=? AND ids=? AND state='waiting'"
    ).run(now, root, owner, key)
  } else {
    db.prepare(
      "INSERT INTO watches VALUES (?,?,?,?,?,?,'waiting',?) ON CONFLICT(root,owner,ids) DO NOTHING"
    ).run(randomUUID(), root, key, policy, thread, owner, now)
  }
  // A crash between queueing and recording the outcome must not enqueue a second turn.
  db.prepare(
    "UPDATE watches SET state='uncertain' WHERE root=? AND owner=? AND ids=? AND state='sending' AND updated<?"
  ).run(root, owner, key, now - queueTimeout - retryDelays.reduce((sum, n) => sum + n, 0))
  const row = db
    .prepare('SELECT id,state,policy FROM watches WHERE root=? AND owner=? AND ids=?')
    .get(root, owner, key)
  if (row && policy !== 'never' && row.policy !== policy)
    throw Error('A different policy already exists for these jobs')
  return row ?? { state: 'suppressed', policy }
}

export function claim(db, id) {
  const watch = db.prepare("SELECT * FROM watches WHERE id=? AND state='waiting'").get(id)
  if (!watch) return null
  const jobs = db
    .prepare(
      'SELECT j.id,j.status FROM jobs j JOIN json_each(?) m ON j.id=m.value WHERE j.root=? ORDER BY j.id'
    )
    .all(watch.ids, watch.root)
  if (jobs.length !== JSON.parse(watch.ids).length) throw Error('Missing watched job')
  const suppress =
    jobs.some((j) => ['cancelling', 'cancelled'].includes(j.status)) ||
    (watch.policy === 'on-failure' && jobs.every((j) => j.status === 'completed'))
  if (!suppress && !jobs.every((j) => ['completed', 'failed'].includes(j.status))) return null
  const result = db
    .prepare("UPDATE watches SET state=?,updated=? WHERE id=? AND state='waiting'")
    .run(suppress ? 'suppressed' : 'sending', Date.now(), id)
  if (suppress || !result.changes) return null
  const summary = jobs.map((j) => j.id + ' ' + j.status).join(', ')
  return {
    thread: watch.thread,
    message:
      'Agent Delegate event ' +
      id +
      ', ' +
      summary +
      '. Use get_agent with event ' +
      id +
      ' and the original cwd to read this group once. Continue only the previously authorized task. Ignore duplicate events.'
  }
}

export function queueResult(stdout, stderr) {
  if (!/Queued message /i.test(stdout + '\n' + stderr)) return 'uncertain'
  return /warn|failed|unable/i.test(stdout + '\n' + stderr) ? 'queued-warning' : 'queued'
}

// Retry only errors that prove the queue process never started. An ambiguous send may already be durable.
async function enqueue({ thread, message }) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout, stderr } = await run(
        'codex',
        ['queue', '--thread', thread, '--message', message, '--resume'],
        { timeout: queueTimeout }
      )
      return queueResult(stdout, stderr)
    } catch (error) {
      if (!['EAGAIN', 'EMFILE', 'ENFILE', 'ENOENT', 'EACCES'].includes(error.code)) return 'uncertain'
      if (attempt >= retryDelays.length || ['ENOENT', 'EACCES'].includes(error.code)) return 'failed'
      await sleep(retryDelays[attempt])
    }
  }
}

export async function dispatch(db, id) {
  const event = claim(db, id)
  if (!event) return
  const state = event.thread ? await enqueue(event) : 'emitted'
  db.prepare("UPDATE watches SET state=?,updated=? WHERE id=? AND state='sending'").run(state, Date.now(), id)
  return event.thread ? undefined : event.message
}

export async function deliverPending(db, jobId, thread) {
  const pending = db
    .prepare(
      `SELECT id FROM watches WHERE state='waiting' AND thread IS NOT NULL
    AND ((? IS NOT NULL AND ? IN (SELECT value FROM json_each(ids))) OR thread=?)`
    )
    .all(jobId ?? null, jobId ?? null, thread ?? null)
  for (const row of pending) await dispatch(db, row.id)
}

// Claim acknowledgement before handing the result to the parent. Individual job reads remain available.
export function acknowledge(db, root, id, thread) {
  const row = db
    .prepare('SELECT ids,state FROM watches WHERE id=? AND root=? AND thread IS ?')
    .get(id, root, thread)
  if (!row) throw Error('Unknown event for this project or parent')
  if (row.state === 'acknowledged') return []
  const claimed = db
    .prepare(
      "UPDATE watches SET state='acknowledged',updated=? WHERE id=? AND state IN ('sending','queued','queued-warning','uncertain','emitted')"
    )
    .run(Date.now(), id)
  if (!claimed.changes) throw Error('No delivered event to acknowledge')
  return JSON.parse(row.ids)
}
