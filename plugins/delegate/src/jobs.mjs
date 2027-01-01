import { environment } from './environment.mjs'
import { removeOrphanSocket, sendCorrection } from './steering.mjs'
import { teamBudget, enforceBudget } from './budget.mjs'
import { assessment } from './criteria.mjs'
import { selectModel } from './defaults.mjs'
import { checkDiffs, paginate, requireInline, reviewTask, validateDiffs, withPages } from './review.mjs'
import {
  baseline,
  cleanupWorktree,
  delivery,
  freshness,
  integrationBlockers,
  requireCurrent
} from './revision.mjs'
import { setupProgress, latest, page } from './progress.mjs'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { homedir } from 'node:os'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { setup, subscribe, dispatch, deliverPending, acknowledge } from './wake.mjs'
import { invocation, execute, launchMessage, processPresent } from './agents.mjs'

const run = promisify(execFile)
const home = join(homedir(), '.agent-delegate')
const current = realpathSync(process.cwd())
const workerPath = join(import.meta.dirname, 'worker.mjs')
const pollMs = 250
const heartbeatMs = 5000
const staleMs = heartbeatMs * 6
// Match the two-worker resource limit across all hosts.
const workerLimit = 2
const active = ['queued', 'running', 'cancelling']
process.umask(0o077)
mkdirSync(home, { recursive: true })
const db = new DatabaseSync(join(home, 'jobs.db'), { timeout: 5000 })
db.exec(`CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY, root TEXT, options TEXT, status TEXT, created INTEGER,
  owner INTEGER, updated INTEGER, event TEXT, output TEXT, parent TEXT);
  CREATE INDEX IF NOT EXISTS job_parent ON jobs(parent);
  CREATE TABLE IF NOT EXISTS budgets(
    root TEXT NOT NULL, team TEXT NOT NULL, maxTurns INTEGER, maxTokens INTEGER, PRIMARY KEY(root,team));
  CREATE TABLE IF NOT EXISTS handoffs(
    id TEXT PRIMARY KEY, root TEXT NOT NULL, team TEXT NOT NULL, created INTEGER NOT NULL,
    kind TEXT NOT NULL, text TEXT NOT NULL, replyTo TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS pending_tasks(job TEXT PRIMARY KEY, task TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS release_task AFTER UPDATE OF status ON jobs
    WHEN OLD.status='queued' AND NEW.status<>'queued' BEGIN
      DELETE FROM pending_tasks WHERE job=NEW.id;
    END;
  CREATE TRIGGER IF NOT EXISTS cancel_pending AFTER UPDATE OF status ON jobs
    WHEN NEW.status IN ('cancelling','cancelled') BEGIN
      UPDATE jobs SET status='cancelled',event=NULL,updated=CAST(unixepoch('subsec')*1000 AS INTEGER)
      WHERE parent=NEW.id AND status='queued' AND id IN (SELECT job FROM pending_tasks);
    END;
  CREATE TABLE IF NOT EXISTS cleanups(cwd TEXT PRIMARY KEY, target TEXT, owner INTEGER);
  CREATE UNIQUE INDEX IF NOT EXISTS active_turn ON jobs(parent)
    WHERE status IN ('queued','running','cancelling')`)

setup(db)
const record = setupProgress(db, heartbeatMs)

function update(id, status, output) {
  // A concurrent cancellation wins until the terminal update commits.
  db.prepare(
    `UPDATE jobs SET status=CASE WHEN status='cancelling' THEN 'cancelled' ELSE ? END,
    output=CASE WHEN status='cancelling' THEN '{}' ELSE ? END,updated=? WHERE id=? AND status IN ('queued','running','cancelling')`
  ).run(status, JSON.stringify(output), Date.now(), id)
}

function recover() {
  for (const row of db
    .prepare(
      "SELECT id,status,owner,updated,event,json_extract(options,'$.steerable') AS steerable,json_extract(options,'$.processGroup') AS pgid FROM jobs WHERE status IN ('queued','running','cancelling')"
    )
    .all()) {
    if (row.event === 'queue-interrupted' || Date.now() - row.updated < staleMs) continue
    if (processPresent(row.owner)) continue
    if (row.steerable) removeOrphanSocket(row.id)
    if (processPresent(-row.pgid) || processPresent(-row.owner)) {
      if (row.event !== 'supervisor-lost')
        db.prepare(
          "UPDATE jobs SET event='supervisor-lost' WHERE id=? AND updated=? AND status IN ('running','cancelling')"
        ).run(row.id, row.updated)
      continue
    }
    if (row.status === 'queued' && db.prepare('SELECT 1 FROM pending_tasks WHERE job=?').get(row.id)) {
      db.prepare(
        "UPDATE jobs SET event='queue-interrupted',updated=? WHERE id=? AND status='queued' AND updated=? AND owner=?"
      ).run(Date.now(), row.id, row.updated, row.owner)
      continue
    }
    db.prepare(
      "UPDATE jobs SET status='failed',output=?,updated=? WHERE id=? AND updated=? AND status IN ('queued','running','cancelling')"
    ).run(
      JSON.stringify({ error: 'Supervisor unavailable. Inspect the workspace before retrying.' }),
      Date.now(),
      row.id,
      row.updated
    )
  }
}

function unpack(row) {
  const id = row.id
  const { status, created, updated, event, parent } = row
  const { processGroup, ...options } = JSON.parse(row.options)
  return {
    id,
    status,
    created,
    updated,
    event,
    parent,
    ...options,
    ...JSON.parse(row.output)
  }
}

async function checked(job) {
  if (job.status === 'running') job.latest = latest(db, job.id)
  if (job.status === 'completed' && job.reviewedDiffs) await checkDiffs(job)
  if (job.inspect && job.status === 'completed') {
    job.freshness = freshness(job.cwd, job.revision)
    if (!job.needsAnswer && job.freshness === 'current' && job.role === 'verifier' && job.criteria)
      job.assessment = assessment(job.criteria, job.result)
  }
  return job
}

function lookup(id, root) {
  recover()
  const row = db.prepare('SELECT * FROM jobs WHERE id=? AND root=?').get(id, root)
  if (!row) throw Error('Unknown job in this project')
  return unpack(row)
}

export function get(id, root = current) {
  return checked(lookup(id, root))
}

export function status(id, root = current) {
  recover()
  const row = db
    .prepare(
      "SELECT id,status,created,updated,options,event,json_extract(output,'$.needsAnswer') AS needsAnswer,json_extract(output,'$.modelsUsed') AS modelsUsed,json_extract(output,'$.effortUsed') AS effortUsed FROM jobs WHERE id=? AND root=?"
    )
    .get(id, root)
  if (!row) throw Error('Unknown job in this project')
  const { agent, mode, model, effort, role, team } = JSON.parse(row.options)
  return {
    id,
    status: row.status,
    event: row.event === 'queue-interrupted' ? row.event : undefined,
    needsAnswer: row.needsAnswer ? true : undefined,
    agent,
    mode,
    model,
    effort,
    modelsUsed: row.modelsUsed ? JSON.parse(row.modelsUsed) : undefined,
    effortUsed: row.effortUsed ?? undefined,
    role,
    team,
    created: row.created,
    updated: row.updated,
    latest: latest(db, id)
  }
}

export function logs(id, after, root = current) {
  const job = status(id, root)
  return { ...job, active: active.includes(job.status), ...page(db, id, after) }
}

export async function* follow(id, live) {
  let after = 0
  while (true) {
    const batch = logs(id, after)
    for (const entry of batch.events) {
      yield entry
      after = entry.seq
    }
    if (batch.more) continue
    if (!live || !batch.active) return
    await sleep(pollMs)
  }
}

export function list(team, root = current) {
  recover()
  return db
    .prepare(
      "SELECT * FROM jobs WHERE root=? AND (? IS NULL OR json_extract(options,'$.team')=?) ORDER BY created DESC"
    )
    .all(root, team ?? null, team ?? null)
    .map((row) => {
      const { result, ...summary } = unpack(row)
      return summary
    })
}

// A failed launch without a worker event leaves its parent available for retry.
const continued = "(status IN ('completed','queued','running','cancelling') OR event IS NOT NULL)"

// A queued message that never acquired a session could not have touched the checkout.
function hasLaterTurn(root, id) {
  return db
    .prepare(
      `SELECT 1 FROM jobs WHERE root=? AND parent=? AND
    (${continued} OR json_extract(options,'$.queue') IS NOT 1 OR json_extract(options,'$.session') IS NOT NULL)`
    )
    .get(root, id)
}

export function handoff(team, input, root = current) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  const kinds = ['note', 'decision', 'question', 'answer'].filter((key) => input[key] !== undefined)
  if (kinds.length > 1) throw Error('Pass one handoff entry at a time')
  const [kind] = kinds
  if ((kind === 'answer') !== (input.to !== undefined)) throw Error('Pass answer with a question ID in to')
  recover()
  let rows, entries, budget
  const setting = input.maxTurns !== undefined || input.maxTokens !== undefined
  db.exec(kind || setting ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    rows = db
      .prepare(
        `SELECT id, parent, status, event, options, json_extract(output,'$.needsAnswer') AS needsAnswer FROM jobs AS turn
      WHERE root=? AND json_extract(options,'$.team')=?
      AND (status IN ('queued','running','cancelling') OR NOT EXISTS (SELECT 1 FROM jobs WHERE parent=turn.id AND ${continued}))
      ORDER BY turn.rowid`
      )
      .all(root, team)
    budget = teamBudget(db, root, team, input)
    if (!rows.length && !budget) throw Error('Unknown team in this project')
    if (kind) {
      if (kind === 'answer') {
        const question = db
          .prepare("SELECT 1 FROM handoffs WHERE root=? AND team=? AND id=? AND kind='question'")
          .get(root, team, input.to)
        if (!question) throw Error('Unknown question in this team')
        if (db.prepare('SELECT 1 FROM handoffs WHERE replyTo=?').get(input.to))
          throw Error('Question already answered')
      }
      db.prepare('INSERT INTO handoffs VALUES (?,?,?,?,?,?,?)').run(
        randomUUID(),
        root,
        team,
        Date.now(),
        kind,
        input[kind],
        input.to ?? null
      )
    }
    entries = db
      .prepare(
        `SELECT h.id,h.created,h.kind,h.text,h.replyTo AS "to",a.id AS answeredBy
      FROM handoffs h LEFT JOIN handoffs a ON a.replyTo=h.id
      WHERE h.root=? AND h.team=? ORDER BY h.rowid`
      )
      .all(root, team)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  // Inspect the filesystem outside the transaction, once per implementation.
  const inspections = new Map()
  const jobs = rows.map(({ id, parent, status, event, options, needsAnswer }) => {
    const { agent, model, role, mode, cwd, inspect, session, removed, revision } = JSON.parse(options)
    if (inspect && !inspections.has(inspect)) inspections.set(inspect, freshness(cwd, revision))
    const state = inspections.get(inspect)
    const canResume = Boolean(
      session && !removed && !budget?.blocked && !active.includes(status) && (!inspect || state === 'current')
    )
    return {
      id,
      parent,
      status,
      event,
      agent,
      model,
      role,
      mode,
      cwd,
      inspect,
      removed,
      freshness: state,
      needsAnswer: needsAnswer ? true : undefined,
      canResume
    }
  })
  return { team, jobs, entries, budget }
}

// A linked Git worktree has a .git file. Each worktree owns its own checkout.
function checkout({ cwd, mode }) {
  if (mode === 'worktree') return cwd
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (statSync(join(dir, '.git'), { throwIfNoEntry: false })) return dir
    if (dirname(dir) === dir) return cwd
  }
}

function contains(parent, child) {
  const path = relative(parent, child)
  return path !== '..' && !path.startsWith('..' + sep)
}

// Reserve both sides of integration without blocking unrelated progress writes during Git operations.
function checkCleanup({ cwd, mode }) {
  for (const row of db.prepare('SELECT * FROM cleanups').all()) {
    if (!processPresent(row.owner)) {
      db.prepare('DELETE FROM cleanups WHERE cwd=?').run(row.cwd)
      continue
    }
    if (
      contains(row.cwd, cwd) ||
      contains(cwd, row.cwd) ||
      (mode !== 'read-only' && checkout({ cwd, mode }) === row.target)
    )
      throw Error('Wait for worktree cleanup to finish')
  }
}

// A host can outlive the plugin directory it loaded before an upgrade.
function requireWorker() {
  if (!statSync(workerPath, { throwIfNoEntry: false })?.isFile())
    throw Error('Delegate worker unavailable. Restart the host after upgrading or check the installation.')
}

// One turn defaults to 30 minutes. Node timers accept signed 32-bit milliseconds.
export async function start(
  {
    agent,
    task,
    mode = 'read-only',
    model,
    effort,
    team,
    role,
    inspect,
    criteria,
    diffs,
    queue,
    durable,
    steerable,
    timeout = 1800
  },
  parent = null,
  root = current
) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  if (durable && (!queue || !parent)) throw Error('Durable delivery requires --queue on a follow-up')
  if (diffs !== undefined) {
    if (parent || inspect || mode !== 'read-only')
      throw Error('Diff attachments require a fresh read-only job without inspect')
    validateDiffs(diffs)
  }
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > Math.floor(0x7fffffff / 1000))
    throw Error('Invalid timeout in seconds')
  if (!statSync(root).isDirectory()) throw Error('Expected a project directory')
  let cwd = root,
    revision,
    steeringSession,
    session
  if (parent) {
    const prior = lookup(parent, root)
    if (queue) {
      if (prior.needsAnswer) throw Error('Answer the worker question with an explicit follow-up')
      if (prior.status === 'queued' && prior.queue) throw Error('Cannot chain queued follow-ups')
      if (!['running', 'queued', 'completed'].includes(prior.status))
        throw Error('Cannot queue after an unsuccessful turn')
    } else if (active.includes(prior.status) || !prior.session) {
      throw Error('Wait for a terminal job with a native session ID')
    }
    ;({ agent, mode, model, effort, cwd, session, team, role, inspect, criteria } = prior)
    steeringSession = prior.steerable || prior.steeringSession
    if (queue) session = undefined
  } else {
    const review = Boolean(diffs || inspect || role === 'reviewer')
    ;({ model, effort } = selectModel({ agent, model, effort, review }))
  }
  if (inspect) {
    const source = lookup(inspect, root)
    if (source.needsAnswer) throw Error('Answer the developer question before inspection')
    if (
      mode !== 'read-only' ||
      !['worktree', 'workspace-write'].includes(source.mode) ||
      source.status !== 'completed'
    )
      throw Error('Inspection requires read-only mode and a completed implementation job')
    if (!source.revision) throw Error('No recorded implementation revision. Inspect the checkout manually.')
    if (!parent && criteria !== undefined)
      throw Error('Inspections inherit acceptance criteria from the implementation')
    criteria = source.criteria
    revision = source.revision
    cwd = source.cwd
    team ??= source.team
  }
  const id = randomUUID()
  const options = {
    agent,
    mode,
    model,
    effort,
    session,
    cwd,
    timeout,
    team,
    role,
    inspect,
    revision,
    queue,
    durable,
    steerable,
    steeringSession,
    diffs,
    criteria
  }
  if (mode === 'worktree' && !parent) options.cwd = join(realpathSync(home), 'worktrees', id)
  invocation(options, task)
  requireWorker()
  const env = environment(agent, process.env, true)
  db.exec('BEGIN IMMEDIATE')
  try {
    recover()
    checkCleanup(options)
    enforceBudget(teamBudget(db, root, team))
    if (
      (parent || inspect) &&
      db
        .prepare("SELECT json_extract(options,'$.removed') AS removed FROM jobs WHERE id=? AND root=?")
        .get(parent || inspect, root)?.removed
    )
      throw Error('Worktree was removed. Start a new job.')
    if (parent && db.prepare(`SELECT id FROM jobs WHERE parent=? AND ${continued}`).get(parent))
      throw Error('Use the latest turn in this conversation')
    // A queued follow-up inherits its predecessor's slot and checkout without a gap.
    const running = db
      .prepare(
        `SELECT id,root,options FROM jobs AS turn
      WHERE status IN ('running','queued','cancelling') AND id IS NOT ?
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE parent=turn.id AND status IN ('running','queued','cancelling'))`
      )
      .all(queue ? parent : null)
    if (running.length >= workerLimit) {
      const local = running.filter((r) => r.root === root).map((r) => r.id)
      throw Error('Worker limit reached.' + (local.length ? ' Active jobs here: ' + local.join(', ') : ''))
    }
    if (
      running.some((r) => {
        const other = JSON.parse(r.options)
        if (other.mode === 'read-only' && mode === 'read-only') return false
        const first = checkout(other)
        const second = checkout(options)
        return contains(first, second) || contains(second, first)
      })
    )
      throw Error('Wait for other jobs in this checkout before mixing reads and writes')
    const now = Date.now()
    db.prepare("INSERT INTO jobs VALUES (?,?,?,'queued',?,?,?,NULL,NULL,?)").run(
      id,
      root,
      JSON.stringify(options),
      now,
      process.pid,
      now,
      parent
    )
    if (durable) db.prepare('INSERT INTO pending_tasks VALUES (?,?)').run(id, task)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return launch(id, root, env, durable ? undefined : task)
}

export async function recoverQueue(id, root = current) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  const job = lookup(id, root)
  requireWorker()
  const env = environment(job.agent, process.env, true)
  const reserved = db
    .prepare(
      `UPDATE jobs SET owner=?,event=NULL,updated=? WHERE id=? AND root=? AND status='queued'
    AND event='queue-interrupted' AND EXISTS (SELECT 1 FROM pending_tasks WHERE job=jobs.id)`
    )
    .run(process.pid, Date.now(), id, root)
  if (!reserved.changes) throw Error('Expected an interrupted durable queue in this project')
  return launch(id, root, env)
}

async function launch(id, root, env, task) {
  const worker = spawn(process.execPath, [workerPath, id], {
    cwd: root,
    env,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore']
  })
  try {
    await new Promise((resolve, reject) => {
      worker.once('error', reject)
      worker.stdin.on('error', reject)
      worker.once('spawn', () => {
        try {
          db.prepare("UPDATE jobs SET owner=? WHERE id=? AND status='queued'").run(worker.pid, id)
          worker.stdin.end(task, resolve)
        } catch (error) {
          worker.stdin.destroy()
          reject(error)
        }
      })
    })
    worker.unref()
  } catch (error) {
    if (task === undefined) {
      // A child that received ownership may have started. Only release our own reservation.
      db.prepare("UPDATE jobs SET event='queue-interrupted' WHERE id=? AND status='queued' AND owner=?").run(
        id,
        process.pid
      )
      throw error
    }
    db.prepare("UPDATE jobs SET status='failed',output=? WHERE id=? AND status='queued'").run(
      JSON.stringify({ error: error.message }),
      id
    )
    await deliverPending(db, id)
    throw error
  }
  return get(id, root)
}

export function steer(id, task, requestId, root = current, signal) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  return sendCorrection(lookup(id, root), task, requestId, signal)
}

export function cancel(id, root = current) {
  lookup(id, root)
  const { changes } = db.prepare(
    `UPDATE jobs SET status=CASE WHEN status='queued' AND id IN (SELECT job FROM pending_tasks) THEN 'cancelled' ELSE 'cancelling' END,
    event=CASE WHEN event='queue-interrupted' THEN NULL ELSE event END,
    updated=CASE WHEN id IN (SELECT job FROM pending_tasks) THEN ? ELSE updated END
    WHERE id=? AND status IN ('queued','running')`
  ).run(Date.now(), id)
  if (!changes) return get(id, root)
  db.prepare(
    "UPDATE watches SET state='suppressed',updated=? WHERE state='waiting' AND root=? AND ? IN (SELECT value FROM json_each(ids))"
  ).run(Date.now(), root, id)
  return get(id, root)
}

export async function wait(ids, seconds = 30, signal, root = current) {
  if (!Array.isArray(ids) || !ids.length || !Number.isSafeInteger(seconds) || seconds < 0)
    throw Error('Expected job IDs and nonnegative seconds')
  const deadline = Date.now() + seconds * 1000
  while (true) {
    const jobs = ids.map((id) => lookup(id, root))
    if (Date.now() >= deadline || jobs.every((job) => !active.includes(job.status))) {
      for (const job of jobs) await checked(job)
      return jobs
    }
    await sleep(pollMs, undefined, { signal })
  }
}

export async function supervise(id, task) {
  const job = lookup(id, current)
  if (job.durable && db.prepare('SELECT owner FROM jobs WHERE id=?').get(id).owner !== process.pid) return
  if (job.queue) {
    try {
      while (true) {
        if (db.prepare('SELECT status FROM jobs WHERE id=?').get(id).status !== 'queued') break
        const prior = lookup(job.parent, current)
        if (!active.includes(prior.status)) {
          if (prior.status === 'cancelled') {
            await cancel(id)
            break
          }
          if (prior.status !== 'completed') throw Error('Previous turn did not complete successfully')
          if (prior.needsAnswer) throw Error('Previous turn needs an answer. Send it to ' + prior.id)
          if (!prior.session) throw Error('Previous turn returned no native session ID')
          job.session = prior.session
          break
        }
        await sleep(pollMs)
      }
    } catch (error) {
      update(id, 'failed', { error: error.message })
      await deliverPending(db, id)
      return
    }
  }
  let claimed
  db.exec('BEGIN IMMEDIATE')
  try {
    if (
      job.durable &&
      !db
        .prepare("SELECT 1 FROM jobs WHERE id=? AND owner=? AND status='queued' AND event IS NULL")
        .get(id, process.pid)
    ) {
      db.exec('COMMIT')
      return
    }
    enforceBudget(teamBudget(db, current, job.team), true)
    if (job.durable) {
      // The running transition removes the saved task in this same transaction, before harness launch.
      task = db.prepare('SELECT task FROM pending_tasks WHERE job=?').get(id)?.task
      if (!task) throw Error('Missing durable follow-up')
    }
    claimed = db
      .prepare(
        "UPDATE jobs SET status='running',owner=?,options=json_patch(options,?) WHERE id=? AND root=? AND status='queued'"
      )
      .run(process.pid, JSON.stringify({ session: job.session }), id, current)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    update(id, 'failed', { error: error.message })
    await deliverPending(db, id)
    return
  }
  if (!claimed.changes) {
    if (lookup(id, current).status === 'cancelling') update(id, 'cancelled', {})
    return
  }
  const controller = new AbortController()
  const cancelRun = () => controller.abort(Error('Cancelled'))
  process.on('SIGTERM', cancelRun)
  const cancelled = () => db.prepare('SELECT status FROM jobs WHERE id=?').get(id).status === 'cancelling'
  let lastBeat = Date.now()
  const watcher = setInterval(() => {
    try {
      if (cancelled()) cancelRun()
      if (Date.now() - lastBeat >= heartbeatMs) {
        lastBeat = Date.now()
        db.prepare('UPDATE jobs SET updated=? WHERE id=?').run(lastBeat, id)
      }
    } catch (error) {
      controller.abort(error)
    }
  }, pollMs)
  const state = {}
  const deadline = setTimeout(() => controller.abort(Error('Worker deadline exceeded')), job.timeout * 1000)
  try {
    if (job.mode === 'worktree' && !job.parent) {
      await run('git', ['worktree', 'add', '-b', 'delegate/' + id, job.cwd, 'HEAD'], {
        signal: controller.signal
      })
    }
    if (job.inspect) requireCurrent(job.cwd, job.revision)
    let reviewedDiffs, instructions
    if (job.diffs) {
      const review = await reviewTask(job.cwd, job.diffs, task, job.agent, controller.signal)
      task = review.input
      reviewedDiffs = review.reviewedDiffs
      instructions = review.instructions
    } else if (job.parent) reviewedDiffs = lookup(job.parent, current).reviewedDiffs
    const before = job.mode === 'read-only' ? null : baseline(job.cwd)
    // Integration needs the starting commit even if this turn is interrupted and later resumed.
    if (job.mode === 'worktree' && !job.parent && before.revision)
      db.prepare("UPDATE jobs SET options=json_set(options,'$.baseline',json(?)) WHERE id=?").run(
        JSON.stringify(before.revision),
        id
      )
    let previous
    const progress = (event, session, raw) => {
      record(id, raw)
      if (!event || (event === previous && session === job.session)) return
      previous = event
      if (session) job.session = session
      db.prepare("UPDATE jobs SET event=?,updated=?,options=json_set(options,'$.session',?) WHERE id=?").run(
        event,
        Date.now(),
        job.session ?? null,
        id
      )
    }
    // Record the detached harness group before sending any task over stdin.
    const onSpawn = (pid) => {
      const result = db
        .prepare(
          "UPDATE jobs SET options=json_set(options,'$.processGroup',?),updated=? WHERE id=? AND owner=? AND status='running'"
        )
        .run(pid, Date.now(), id, process.pid)
      if (!result.changes) throw Error('Worker no longer owns this job')
    }
    const callbacks = {
      signal: controller.signal,
      state,
      progress,
      onSpawn,
      active: () => !controller.signal.aborted && !cancelled()
    }
    const { input, pages } = paginate(job, task, instructions)
    const answer = pages
      ? await withPages(pages, (directory, instruction, observe) => {
          const prompt = input + '\n\n' + instruction
          requireInline(job, prompt)
          return execute(job, prompt, {
            ...callbacks,
            pageDirectory: directory,
            progress(event, session, raw) {
              observe(raw.step_update)
              progress(event, session, raw)
            }
          })
        })
      : await execute(job, input, callbacks)
    if (job.inspect) requireCurrent(job.cwd, job.revision)
    if (before) Object.assign(answer, delivery(job.cwd, before))
    if (reviewedDiffs) answer.reviewedDiffs = reviewedDiffs
    if (job.team && /^DELEGATE_QUESTION:[ \t]+\S[^\r\n]*$/.test(answer.result.trim()))
      answer.needsAnswer = true
    update(id, 'completed', answer)
  } catch (error) {
    const { modelsUsed, effortUsed } = state
    update(id, 'failed', { error: launchMessage(job.agent, error), modelsUsed, effortUsed })
  } finally {
    clearInterval(watcher)
    clearTimeout(deadline)
    process.off('SIGTERM', cancelRun)
    await deliverPending(db, id)
  }
}

export async function watch(ids, policy, root = current, thread = null, owner) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  recover()
  const registration = subscribe(db, root, ids, policy, thread, owner)
  if (thread && policy !== 'never') {
    await deliverPending(db, null, thread)
    if (registration.id) registration.state = watchState(registration.id)
  }
  return registration
}

function watchState(id) {
  const row = db.prepare('SELECT state FROM watches WHERE id=?').get(id)
  if (!row) throw Error('Unknown wake subscription')
  return row.state
}

export async function listen(id, signal) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  if (!db.prepare('SELECT id FROM watches WHERE id=? AND thread IS NULL').get(id))
    throw Error('Unknown monitor subscription')
  while (watchState(id) === 'waiting') {
    recover()
    const event = await dispatch(db, id)
    if (event) return event
    if (watchState(id) === 'waiting') await sleep(pollMs, undefined, { signal })
  }
}

export async function receive(root, id, thread) {
  const ids = acknowledge(db, root, id, thread)
  if (!ids.length) return { event: id, duplicate: true }
  const jobs = []
  for (const job of ids) jobs.push(await get(job, root))
  return { event: id, jobs }
}

// Reconcile missed worker exits while a Codex parent is still connected.
export async function reconcile(thread) {
  recover()
  await deliverPending(db, null, thread)
  return Boolean(db.prepare("SELECT 1 FROM watches WHERE thread=? AND state='waiting' LIMIT 1").get(thread))
}

// Evaluate only the requested turn. Earlier failures explain what needed rechecking.
export function check(id, root = current) {
  const job = lookup(id, root)
  if (job.status !== 'completed' || !['workspace-write', 'worktree'].includes(job.mode))
    throw Error('Expected a completed implementation job')
  const state = freshness(job.cwd, job.revision)
  const blockers = []
  if (job.needsAnswer) blockers.push('The developer needs an answer.')
  if (state !== 'current') blockers.push('Implementation revision is ' + state + '.')
  if (hasLaterTurn(root, id)) blockers.push('A later turn exists. Check the latest implementation.')
  if (!job.criteria) blockers.push('No acceptance criteria were recorded.')
  const checks = (job.criteria ?? []).map((text, i) => ({
    criterion: i + 1,
    text,
    priorFailures: [],
    reports: []
  }))
  const reviews = []
  const questions = new Set()
  const questionByTurn = new Map()
  const inspections = db.prepare(
    "SELECT * FROM jobs WHERE root=? AND json_extract(options,'$.inspect')=? ORDER BY rowid"
  )
  let turn = job
  while (true) {
    for (const row of inspections.all(root, turn.id)) {
      const review = unpack(row)
      if (turn === job) {
        reviews.push({ id: review.id, role: review.role, status: review.status })
        // Failed attempts carry the question forward until a continuation completes.
        const pending = questionByTurn.get(review.parent)
        if (pending && review.status === 'completed') questions.delete(pending)
        else if (pending) questionByTurn.set(review.id, pending)
        if (review.needsAnswer) {
          questions.add(review.id)
          questionByTurn.set(review.id, review.id)
        }
      }
      if (review.needsAnswer || review.status !== 'completed' || review.role !== 'verifier' || !checks.length)
        continue
      if (!turn.revision || review.revision?.fingerprint !== turn.revision.fingerprint) continue
      for (const report of assessment(job.criteria, review.result)) {
        const item = checks[report.criterion - 1]
        if (turn !== job) {
          if (report.status === 'fail') item.priorFailures.push(review.id)
        } else if (state === 'current') {
          item.reports.push({ id: review.id, status: report.status, evidence: report.evidence })
        }
      }
    }
    if (!turn.parent) break
    turn = lookup(turn.parent, root)
  }
  for (const id of questions) blockers.push('Inspection needs an answer ' + id)
  for (const review of reviews) {
    if (review.status === 'completed') continue
    if (
      active.includes(review.status) ||
      !reviews.some((r) => r.role === review.role && r.status === 'completed')
    )
      blockers.push('Incomplete inspection ' + review.id)
  }
  for (const item of checks) {
    const statuses = item.reports.map((report) => report.status)
    item.status = statuses.includes('fail')
      ? 'fail'
      : !statuses.length || statuses.includes('unverified')
        ? 'unverified'
        : 'pass'
    if (item.status !== 'pass') blockers.push('Criterion ' + item.criterion + ' is ' + item.status + '.')
  }
  if (job.mode === 'worktree' && state === 'current')
    blockers.push(...integrationBlockers(root, job.cwd, turn.baseline?.head, job.revision))
  return { id, cwd: job.cwd, freshness: state, checks, reviews, blockers }
}

// Serialize removal with admission so no inspection or follow-up can claim the checkout.
export async function cleanup(id, apply = false, root = current, signal) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  let job, first, cwd
  db.exec('BEGIN IMMEDIATE')
  try {
    job = lookup(id, root)
    if (job.mode !== 'worktree' || job.status !== 'completed')
      throw Error('Expected a completed worktree job')
    if (job.removed) throw Error('Worktree already removed')
    if (hasLaterTurn(root, id)) throw Error('Use the latest worktree turn')
    first = job
    while (first.parent) first = lookup(first.parent, root)
    cwd = join(realpathSync(home), 'worktrees', first.id)
    checkCleanup(job)
    if (job.cwd !== cwd || first.cwd !== cwd || realpathSync(cwd) !== cwd)
      throw Error('Expected the original Delegate worktree path')
    const running = db
      .prepare("SELECT options FROM jobs WHERE status IN ('queued','running','cancelling')")
      .all()
    for (const row of running) {
      const other = JSON.parse(row.options)
      if (contains(cwd, other.cwd) || contains(other.cwd, cwd)) throw Error('Worktree has an active job')
      if (other.mode !== 'read-only' && checkout(other) === checkout({ cwd: root }))
        throw Error('Original checkout has an active writer')
    }
    db.prepare('INSERT INTO cleanups VALUES (?,?,?)').run(cwd, checkout({ cwd: root }), process.pid)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  try {
    const result = await cleanupWorktree(root, cwd, 'delegate/' + first.id, job.revision, apply, signal)
    if (apply)
      db.prepare(
        "UPDATE jobs SET options=json_set(options,'$.removed',json('true')) WHERE root=? AND json_extract(options,'$.cwd')=?"
      ).run(root, cwd)
    return result
  } finally {
    db.prepare('DELETE FROM cleanups WHERE cwd=? AND owner=?').run(cwd, process.pid)
  }
}
