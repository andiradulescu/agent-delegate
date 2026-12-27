import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  realpathSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { snapshot, changes, freshness } from '../plugins/delegate/src/revision.mjs'

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'delegate-revision-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Andrei Radulescu', '-c', 'user.email=andi.radulescu@gmail.com', ...args],
      { cwd }
    )
  git('init', '-q')
  const write = (name, body) => writeFileSync(join(cwd, name), body)
  write('tracked', 'initial')
  write('other', 'initial')
  write('.gitignore', 'ignored\n')
  git('add', '.')
  git('commit', '-qm', 'Baseline')
  return { cwd, git, write }
}

test('revisions detect commits, index-only changes and repeated dirty edits without touching the index', (t) => {
  const { cwd, write, git } = repository(t)
  const base = snapshot(cwd)
  write('tracked', 'changed')
  const dirty = snapshot(cwd)
  write('tracked', 'another')
  assert.equal(freshness(cwd, dirty.revision), 'stale')
  write('tracked', 'changed')
  assert.equal(freshness(cwd, dirty.revision), 'current')
  git('add', 'tracked')
  assert.equal(freshness(cwd, dirty.revision), 'stale')
  const index = () => readFileSync(join(cwd, '.git/index'))
  const saved = index()
  const staged = snapshot(cwd)
  assert.deepEqual(index(), saved)
  git('commit', '-qm', 'Change')
  const end = snapshot(cwd)
  assert.notEqual(staged.revision.head, end.revision.head)
  assert.deepEqual(changes(cwd, base, end), ['tracked'])
  assert.deepEqual(changes(cwd, dirty, staged), ['tracked'])
})

test('dirty baseline, unusual paths, deletions, symlinks and ignored files', (t) => {
  const { cwd, write } = repository(t)
  write('before', 'unrelated')
  const base = snapshot(cwd)
  write('ignored', 'ignored')
  assert.equal(freshness(cwd, base.revision), 'current')
  const name = ' new\nfile '
  write(name, 'one')
  const first = snapshot(cwd)
  write(name, 'two')
  assert.equal(freshness(cwd, first.revision), 'stale')
  unlinkSync(join(cwd, 'other'))
  symlinkSync('ignored', join(cwd, 'link'))
  const last = snapshot(cwd)
  assert.deepEqual(changes(cwd, base, last), [name, 'link', 'other'])
  write('ignored', 'still ignored')
  assert.equal(freshness(cwd, last.revision), 'current')
  unlinkSync(join(cwd, 'link'))
  symlinkSync('missing', join(cwd, 'link'))
  assert.equal(freshness(cwd, last.revision), 'stale')
  assert.equal(freshness(join(cwd, 'missing'), last.revision), 'unavailable')
  assert.equal(freshness(cwd, undefined), 'unavailable')
  mkdirSync(join(cwd, 'sub'))
  assert.deepEqual(snapshot(join(cwd, 'sub')).revision, snapshot(cwd).revision)
})

test('retrieving an inspection rechecks the actual checkout and rejects a stale launch', (t) => {
  const { cwd, write } = repository(t)
  const home = mkdtempSync(join(tmpdir(), 'delegate-review-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cli = (...args) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), ...args, '--json'], {
      cwd,
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8'
    })
  assert.equal(cli('list').status, 0)
  const db = new DatabaseSync(join(home, '.agent-delegate/jobs.db'))
  const revision = snapshot(cwd).revision
  const insert = db.prepare("INSERT INTO jobs VALUES (?,?,?,'completed',1,1,1,NULL,?,NULL)")
  const root = realpathSync(cwd)
  insert.run(
    'developer',
    root,
    JSON.stringify({ cwd: root, mode: 'workspace-write' }),
    JSON.stringify({ revision })
  )
  for (const status of ['pass', 'fail', 'unverified']) {
    insert.run(
      status,
      root,
      JSON.stringify({
        cwd: root,
        mode: 'read-only',
        inspect: 'developer',
        revision,
        role: 'verifier',
        criteria: ['Check file']
      }),
      JSON.stringify({ result: JSON.stringify([{ criterion: 1, status, evidence: 'Observed file' }]) })
    )
  }
  db.close()
  const check = (state) => {
    const row = cli('result', 'pass')
    const result = JSON.parse(row.stdout)
    assert.equal(result.freshness, state)
    if (state === 'current') assert.equal(result.assessment[0].status, 'pass')
    else assert.equal(result.assessment, undefined)
    assert.equal(row.status, state === 'current' ? 0 : 1)
  }
  check('current')
  for (const status of ['fail', 'unverified']) {
    const row = cli('result', status)
    assert.equal(row.status, 1)
    assert.equal(JSON.parse(row.stdout).assessment[0].status, status)
  }
  write('untracked', 'changed')
  check('stale')
  const launch = cli('run', 'claude', '--inspect', 'developer', 'check')
  assert.match(launch.stdout, /stale/)
  assert.doesNotMatch(launch.stdout, /ENOENT/)
  unlinkSync(join(cwd, 'untracked'))
  check('current')
})
