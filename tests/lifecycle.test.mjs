import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { subscribe, claim } from '../plugins/delegate/src/wake.mjs'

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'delegate-lifecycle-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cli = (cwd, ...args) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), ...args], {
      cwd,
      env: { HOME: home, PATH: home },
      encoding: 'utf8',
      timeout: 10000
    })
  assert.equal(cli(home, 'list').status, 0)
  const db = new DatabaseSync(join(home, '.agent-delegate/jobs.db'))
  t.after(() => db.close())
  function reserve(cwd, mode, owner = process.pid, updated = Date.now(), extra = {}) {
    const id = randomUUID()
    db.prepare("INSERT INTO jobs VALUES (?,?,?,'running',?,?,?,NULL,NULL,NULL)").run(
      id,
      cwd,
      JSON.stringify({ cwd, mode, ...extra }),
      updated,
      owner,
      updated
    )
    return id
  }
  return { home, cli, db, reserve }
}

test('the global worker limit only identifies jobs in the requesting project', (t) => {
  const { home, cli, reserve } = fixture(t)
  const other = join(home, 'private-project')
  mkdirSync(other)
  const local = reserve(home, 'read-only')
  const remote = reserve(other, 'read-only')
  const result = cli(home, 'run', 'agy', 'check')
  assert.match(result.stderr, /Worker limit reached/)
  assert.ok(result.stderr.includes(local))
  assert.ok(!result.stderr.includes(remote))
  assert.ok(!result.stderr.includes(other))
})

test('cancelling an already completed job preserves a pending group wake', (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const first = reserve(home, 'read-only')
  const second = reserve(home, 'read-only')
  const watch = subscribe(db, home, [first, second], 'when-all-finished')
  const finish = db.prepare("UPDATE jobs SET status='completed' WHERE id=?")
  finish.run(first)
  assert.equal(JSON.parse(cli(home, 'cancel', first, '--json').stdout).status, 'completed')
  finish.run(second)
  assert.ok(claim(db, watch.id))
})

test('writers exclude sibling directories in one checkout but not another worktree', (t) => {
  const { home, cli, reserve } = fixture(t)
  const repo = join(home, 'repo')
  const worktree = join(home, 'linked')
  const git = (...args) => execFileSync('git', args, { cwd: home, encoding: 'utf8' })
  git('init', '-q', repo)
  git(
    '-C',
    repo,
    '-c',
    'user.name=Andrei Radulescu',
    '-c',
    'user.email=andi.radulescu@gmail.com',
    'commit',
    '-qm',
    'Baseline',
    '--allow-empty'
  )
  git('-C', repo, 'worktree', 'add', '-q', '--detach', worktree)
  const a = join(repo, 'a'),
    b = join(repo, 'b')
  mkdirSync(a)
  mkdirSync(b)
  symlinkSync(b, join(home, 'alias'))
  reserve(a, 'workspace-write')
  for (const path of [repo, b, join(home, 'alias')]) {
    const result = cli(path, 'run', 'claude', 'check')
    assert.match(result.stderr, /other jobs in this checkout/)
  }
  // An admitted job reaches executable lookup in the empty PATH.
  assert.match(cli(worktree, 'run', 'claude', '--mode', 'workspace-write', 'check').stdout, /ENOENT/)
})

test('non-Git ancestor overlap blocks writers in both directions and permits readers', (t) => {
  const { home, cli, reserve, db } = fixture(t)
  const dir = join(home, 'nested')
  mkdirSync(dir)
  for (const [first, second] of [
    [home, dir],
    [dir, home]
  ]) {
    const id = reserve(first, 'read-only')
    assert.match(
      cli(second, 'run', 'claude', '--mode', 'workspace-write', 'check').stderr,
      /other jobs in this checkout/
    )
    assert.match(cli(second, 'run', 'claude', 'check').stdout, /ENOENT/)
    db.prepare('DELETE FROM jobs WHERE id=?').run(id)
  }
})

test('recovery reserves a lost supervisor’s checkout until its detached harness exits', async (t) => {
  const { home, cli, reserve } = fixture(t)
  const supervisor = spawnSync(process.execPath, ['-e', ''])
  assert.equal(supervisor.status, 0)
  const harness = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { detached: true })
  const exited = once(harness, 'exit')
  t.after(() => harness.stdin.end())
  await once(harness, 'spawn')
  const id = reserve(home, 'workspace-write', supervisor.pid, 0, { processGroup: harness.pid })
  const read = () => JSON.parse(cli(home, 'result', id, '--json').stdout)
  assert.equal(read().status, 'running')
  assert.ok(!('processGroup' in read()))
  assert.equal(read().event, 'supervisor-lost')
  assert.match(cli(home, 'run', 'claude', 'check').stderr, /other jobs in this checkout/)
  assert.equal(JSON.parse(cli(home, 'cancel', id, '--json').stdout).status, 'cancelling')
  assert.equal(read().status, 'cancelling')
  assert.equal(harness.exitCode, null)
  harness.stdin.end()
  await exited
  assert.equal(read().status, 'failed')
  assert.match(read().error, /Inspect the workspace/)
  assert.match(cli(home, 'run', 'claude', 'check').stdout, /ENOENT/)
})

test('handoff selects the latest native turn and retains the retry point on launch failure', (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const task = { team: 'api', agent: 'claude', session: 'private-session' }
  const first = reserve(home, 'read-only', process.pid, Date.now(), task)
  const read = () => JSON.parse(cli(home, 'handoff', 'api', '--json').stdout).jobs
  assert.equal(read()[0].canResume, false)
  db.prepare("UPDATE jobs SET status='completed',output=? WHERE id=?").run(
    JSON.stringify({ result: 'private output' }),
    first
  )
  const second = reserve(home, 'read-only', process.pid, Date.now(), task)
  db.prepare('UPDATE jobs SET parent=? WHERE id=?').run(first, second)
  assert.deepEqual(
    read().map((j) => j.id),
    [second]
  )
  db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(second)
  assert.deepEqual(
    read().map((j) => j.id),
    [first, second]
  )
  db.prepare("UPDATE jobs SET event='started',status='completed',output=? WHERE id=?").run(
    JSON.stringify({ result: 'private output' }),
    second
  )
  const latest = read()
  assert.deepEqual(
    latest.map((j) => j.id),
    [second]
  )
  assert.equal(latest[0].canResume, true)
  assert.doesNotMatch(JSON.stringify(latest), /private-session|private output/)
  db.prepare("UPDATE jobs SET options=json_set(options,'$.removed',json('true')) WHERE id=?").run(second)
  assert.equal(read()[0].canResume, false)
})

test('queued follow-ups wait for success, preserve capacity and can be cancelled', (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const pending = () =>
    reserve(home, 'read-only', process.pid, Date.now(), { agent: 'claude', team: 'queue' })
  const queue = (id) => {
    const row = cli(home, 'send', id, '--queue', '--json', 'continue')
    assert.equal(row.status, 0, row.stderr)
    const job = JSON.parse(row.stdout)
    assert.equal(job.status, 'queued')
    assert.equal(job.parent, id)
    return job.id
  }
  const finish = (id) => JSON.parse(cli(home, 'wait', id, '--json', '--timeout', '5').stdout)[0]
  const first = pending()
  const second = pending()
  const follow = queue(first)
  assert.match(cli(home, 'send', first, '--queue', 'duplicate').stderr, /latest/)
  assert.match(cli(home, 'send', follow, '--queue', 'nested').stderr, /queued/)
  const cancelled = queue(second)
  cli(home, 'cancel', cancelled)
  assert.equal(finish(cancelled).status, 'cancelled')
  assert.equal(JSON.parse(cli(home, 'result', second, '--json').stdout).status, 'running')
  const failed = queue(second)
  db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(second)
  assert.match(finish(failed).error, /did not complete/)
  db.prepare(
    "UPDATE jobs SET status='completed',options=json_set(options,'$.session','real-id') WHERE id=?"
  ).run(first)
  const job = finish(follow)
  assert.equal(job.session, 'real-id')
  assert.match(job.error, /ENOENT/)
  const stopped = pending()
  const skipped = queue(stopped)
  db.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").run(stopped)
  assert.equal(finish(skipped).status, 'cancelled')
  const missing = pending()
  const after = queue(missing)
  db.prepare("UPDATE jobs SET status='completed' WHERE id=?").run(missing)
  assert.match(finish(after).error, /session/)
})

test('queue reserves the writer checkout without consuming another worker slot', (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const project = join(home, 'project')
  const other = join(home, 'other')
  mkdirSync(project)
  mkdirSync(other)
  const id = reserve(project, 'workspace-write', process.pid, Date.now(), { agent: 'claude', team: 'api' })
  const result = cli(project, 'send', id, '--queue', '--json', 'private message')
  assert.equal(result.status, 0, result.stderr)
  const next = JSON.parse(result.stdout)
  try {
    assert.equal(next.mode, 'workspace-write')
    assert.equal(db.prepare('SELECT count(*) n FROM pending_tasks').get().n, 0)
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM jobs').all()), /private message/)
    assert.match(cli(project, 'run', 'agy', 'review').stderr, /other jobs in this checkout/)
    assert.match(cli(other, 'run', 'agy', 'review').stdout, /ENOENT/)
  } finally {
    cli(project, 'cancel', next.id)
    assert.equal(
      JSON.parse(cli(project, 'wait', next.id, '--timeout', '5', '--json').stdout)[0].status,
      'cancelled'
    )
  }
})

test('team limits count admitted jobs across parents and stop queued work at the token threshold', (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const handoff = (...args) => cli(home, 'handoff', 'limited', '--json', ...args)
  const init = handoff('--max-turns', '3', '--max-tokens', '10')
  assert.equal(init.status, 0, init.stderr)
  assert.equal(JSON.parse(init.stdout).budget.turns, 0)
  assert.match(handoff('--max-turns', '4').stderr, /increase/)
  const first = reserve(home, 'read-only', process.pid, Date.now(), { agent: 'claude', team: 'limited' })
  const queued = JSON.parse(cli(home, 'send', first, '--queue', '--json', 'continue').stdout)
  assert.equal(JSON.parse(handoff().stdout).budget.turns, 2)
  db.prepare('INSERT INTO progress(job,time,data) VALUES (?,1,?)').run(
    first,
    JSON.stringify({ kind: 'usage', inputTokens: 7, outputTokens: 3 })
  )
  db.prepare("UPDATE jobs SET status='completed',options=json_set(options,'$.session','abc') WHERE id=?").run(
    first
  )
  const failed = JSON.parse(cli(home, 'wait', queued.id, '--timeout', '5', '--json').stdout)[0]
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /token limit/)
  assert.equal(failed.session, undefined)
  const woke = cli(home, 'watch', queued.id, '--policy', 'on-failure')
  assert.match(woke.stdout, new RegExp(queued.id + ' failed'))
  const budget = JSON.parse(handoff().stdout).budget
  assert.equal(budget.tokens, 10)
  assert.equal(budget.missingUsage, 0)
  assert.match(cli(home, 'send', first, 'retry').stderr, /token limit/)
  assert.match(cli(home, 'run', 'agy', '--team', 'limited', 'task').stderr, /token limit/)
  const other = join(home, 'other')
  mkdirSync(other)
  assert.match(cli(other, 'run', 'agy', '--team', 'limited', 'task').stdout, /ENOENT/)
  assert.match(cli(home, 'run', 'agy', '--team', 'other', 'task').stdout, /ENOENT/)
})

test('competing admissions share the final team turn', async (t) => {
  const { home, cli } = fixture(t)
  const setup = cli(home, 'handoff', 'race', '--max-turns', '1')
  assert.equal(setup.status, 0, setup.stderr)
  const launch = async () => {
    const child = spawn(
      process.execPath,
      [resolve('plugins/delegate/src/cli.mjs'), 'run', 'agy', '--team', 'race', '--json', 'task'],
      { cwd: home, env: { HOME: home, PATH: home } }
    )
    let output = ''
    child.stderr.on('data', (chunk) => (output += chunk))
    child.stdout.on('data', (chunk) => (output += chunk))
    await once(child, 'close')
    return output
  }
  const results = await Promise.all([launch(), launch()])
  assert.equal(results.filter((s) => s.includes('turn limit')).length, 1)
  assert.equal(results.filter((s) => s.includes('ENOENT')).length, 1)
  assert.equal(JSON.parse(cli(home, 'list', '--json').stdout).length, 1)
})

test('MCP budgets validate limits and flag incomplete usage without treating it as zero', (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const call = (args) => {
    const req = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'team_handoff', arguments: { cwd: home, team: 'metered', ...args } }
    }
    const row = spawnSync(process.execPath, [resolve('plugins/delegate/src/mcp.mjs')], {
      cwd: home,
      env: { HOME: home, PATH: home },
      input: JSON.stringify(req) + '\n',
      encoding: 'utf8'
    })
    return JSON.parse(row.stdout).result
  }
  for (const maxTurns of [0, -1, '2', 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(call({ maxTurns }).isError, true)
  const limits = JSON.parse(call({ maxTokens: 100, maxTurns: 4 }).content[0].text).budget
  assert.equal(limits.maxTurns, 4)
  assert.equal(limits.maxTokens, 100)
  assert.equal(call({ maxTokens: 101 }).isError, true)
  const id = reserve(home, 'read-only', process.pid, Date.now(), {
    team: 'metered',
    agent: 'agy',
    session: 'session'
  })
  db.prepare("UPDATE jobs SET status='completed' WHERE id=?").run(id)
  db.prepare('INSERT INTO progress(job,time,data) VALUES (?,1,?)').run(
    id,
    JSON.stringify({ kind: 'usage', outputTokens: 7 })
  )
  const state = JSON.parse(call({ maxTurns: 2 }).content[0].text)
  assert.equal(state.budget.maxTokens, 100)
  assert.equal(state.budget.tokens, 7)
  assert.equal(state.budget.missingUsage, 1)
  assert.match(cli(home, 'send', id, 'continue').stderr, /Missing usage/)
  assert.equal(state.jobs[0].canResume, false)
})

test('a team question stops queued work and keeps the asking session available for an explicit answer', (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const id = reserve(home, 'read-only', process.pid, Date.now(), { team: 'api', agent: 'agy' })
  const queued = JSON.parse(cli(home, 'send', id, '--queue', '--json', 'proceed').stdout)
  db.prepare(
    "UPDATE jobs SET status='completed',options=json_set(options,'$.session','abc'),output=? WHERE id=?"
  ).run(JSON.stringify({ result: 'DELEGATE_QUESTION: private choice?', needsAnswer: true }), id)
  const skipped = JSON.parse(cli(home, 'wait', queued.id, '--json', '--timeout', '5').stdout)[0]
  assert.match(skipped.error, /answer/i)
  assert.equal(skipped.session, undefined)
  assert.match(cli(home, 'send', id, '--queue', 'continue').stderr, /answer/i)
  const summary = cli(home, 'handoff', 'api', '--json').stdout
  assert.doesNotMatch(summary, /private choice|"session"/)
  const asking = JSON.parse(summary).jobs.find((job) => job.id === id)
  assert.equal(asking.needsAnswer, true)
  assert.equal(asking.canResume, true)
  assert.match(cli(home, 'handoff', 'api').stdout, /needs answer/)
  const ordinary = reserve(home, 'read-only', process.pid, Date.now(), { agent: 'agy' })
  db.prepare("UPDATE jobs SET status='completed',output=? WHERE id=?").run(
    JSON.stringify({ result: 'private report' }),
    ordinary
  )
  const read = (...args) => {
    const row = cli(home, ...args)
    assert.equal(row.status, 0, row.stderr)
    assert.doesNotMatch(row.stdout, /DELEGATE_QUESTION|private choice|private report/)
    return row.stdout
  }
  const activity = (job) => {
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_agent', arguments: { cwd: home, id: job, after: 0 } }
    }
    const row = spawnSync(process.execPath, [resolve('plugins/delegate/src/mcp.mjs')], {
      cwd: home,
      env: { HOME: home, PATH: home },
      input: JSON.stringify(request) + '\n',
      encoding: 'utf8',
      timeout: 10000
    })
    assert.equal(row.status, 0, row.stderr)
    assert.doesNotMatch(row.stdout, /DELEGATE_QUESTION|private choice|private report/)
    const { result } = JSON.parse(row.stdout)
    assert.ok(!result.isError, row.stdout)
    return JSON.parse(result.content[0].text)
  }
  const listed = JSON.parse(read('list', '--json'))
  const find = (key) => listed.find((job) => job.id === key)
  for (const job of [JSON.parse(read('status', id, '--json')), find(id), activity(id)]) {
    assert.equal(job.id, id)
    assert.equal(job.needsAnswer, true)
    assert.ok(!('result' in job))
  }
  for (const job of [JSON.parse(read('status', ordinary, '--json')), find(ordinary), activity(ordinary)]) {
    assert.equal(job.id, ordinary)
    assert.ok(!('needsAnswer' in job))
    assert.ok(!('result' in job))
  }
  const askingLine = id + '  completed  agy  api  needs answer'
  const ordinaryLine = ordinary + '  completed  agy'
  for (const [job, line] of [
    [id, askingLine],
    [ordinary, ordinaryLine]
  ]) {
    const { latest } = JSON.parse(read('status', job, '--json'))
    const activityLine = new Date(latest.time).toISOString() + '  completed'
    assert.equal(read('status', job).trimEnd(), line + '  read-only\n' + activityLine)
  }
  const lines = read('list').split('\n')
  assert.ok(lines.includes(askingLine))
  assert.ok(lines.includes(ordinaryLine))
  const result = cli(home, 'result', id)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /private choice/)
  assert.equal(cli(home, 'wait', id).status, 1)
  const reply = JSON.parse(cli(home, 'send', id, '--json', 'choose A').stdout)
  assert.equal(reply.parent, id)
  assert.equal(reply.session, 'abc')
  assert.equal(reply.team, 'api')
  assert.match(reply.error, /ENOENT/)
})

test('only an interrupted durable queue can be reclaimed, once, in its original project', async (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const id = reserve(home, 'read-only', process.pid, Date.now(), { team: 'saved', agent: 'agy' })
  assert.match(cli(home, 'send', id, '--durable', 'test').stderr, /requires --queue/)
  const queued = cli(home, 'send', id, '--queue', '--durable', '--json', 'private instruction')
  assert.equal(queued.status, 0, queued.stderr)
  const job = JSON.parse(queued.stdout)
  const pending = () => db.prepare('SELECT task FROM pending_tasks WHERE job=?').get(job.id)?.task
  assert.equal(pending(), 'private instruction')
  assert.doesNotMatch(queued.stdout + cli(home, 'list', '--json').stdout, /private instruction/)
  assert.match(cli(home, 'recover', job.id).stderr, /interrupted/)
  const pid = db.prepare('SELECT owner FROM jobs WHERE id=?').get(job.id).owner
  assert.ok(pid > 1 && pid !== process.pid)
  process.kill(pid, 'SIGKILL')
  db.prepare('UPDATE jobs SET updated=0 WHERE id=?').run(job.id)
  const status = () => JSON.parse(cli(home, 'status', job.id, '--json').stdout)
  for (let i = 0; i < 50 && !status().event; i++) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(status().event, 'queue-interrupted')
  assert.equal(pending(), 'private instruction')
  assert.match(cli(tmpdir(), 'recover', job.id).stderr, /Unknown job/)
  const launch = () => {
    const child = spawn(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), 'recover', job.id], {
      cwd: home,
      env: { HOME: home, PATH: home }
    })
    let error = ''
    child.stderr.on('data', (data) => (error += data))
    return once(child, 'close').then(([code]) => ({ code, error }))
  }
  const attempts = await Promise.all([launch(), launch()])
  assert.deepEqual(attempts.map((a) => a.code).sort(), [0, 1])
  assert.match(attempts.find((a) => a.code).error, /interrupted/)
  assert.equal(status().status, 'queued')
  assert.equal(pending(), 'private instruction')
  db.prepare("UPDATE jobs SET status='completed',options=json_set(options,'$.session','abc') WHERE id=?").run(
    id
  )
  const [result] = JSON.parse(cli(home, 'wait', job.id, '--timeout', '5', '--json').stdout)
  assert.match(result.error, /ENOENT/)
  assert.equal(result.session, 'abc')
  assert.equal(pending(), undefined)
  assert.match(cli(home, 'recover', job.id).stderr, /interrupted/)
  assert.equal(JSON.parse(cli(home, 'list', '--team', 'saved', '--json').stdout).length, 2)
})

test('cancelling a parent discards its interrupted durable follow-up', (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const parent = reserve(home, 'workspace-write', process.pid, Date.now(), { agent: 'claude' })
  const id = randomUUID()
  const options = { agent: 'claude', mode: 'workspace-write', cwd: home, queue: true, durable: true }
  db.prepare("INSERT INTO jobs VALUES (?,?,?,'queued',1,1,1,'queue-interrupted',NULL,?)").run(
    id,
    home,
    JSON.stringify(options),
    parent
  )
  db.prepare('INSERT INTO pending_tasks VALUES (?,?)').run(id, 'private')
  assert.match(cli(home, 'run', 'agy', 'check').stderr, /other jobs/)
  cli(home, 'cancel', parent)
  assert.equal(JSON.parse(cli(home, 'status', id, '--json').stdout).status, 'cancelled')
  assert.equal(db.prepare('SELECT count(*) n FROM pending_tasks').get().n, 0)
  assert.match(cli(home, 'recover', id).stderr, /interrupted/)
})

test('a durable claim is irreversible even when the supervisor dies before recording a session', (t) => {
  const { home, cli, db, reserve } = fixture(t)
  const exited = spawnSync(process.execPath, ['-e', ''])
  assert.equal(exited.status, 0)
  const id = reserve(home, 'read-only', exited.pid, 0, { agent: 'agy', queue: true, durable: true })
  db.prepare("UPDATE jobs SET status='queued' WHERE id=?").run(id)
  db.prepare('INSERT INTO pending_tasks VALUES (?,?)').run(id, 'private')
  db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(id)
  assert.equal(db.prepare('SELECT count(*) n FROM pending_tasks').get().n, 0)
  assert.match(cli(home, 'recover', id).stderr, /interrupted/)
  assert.equal(JSON.parse(cli(home, 'status', id, '--json').stdout).status, 'failed')
})
