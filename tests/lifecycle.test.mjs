import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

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
