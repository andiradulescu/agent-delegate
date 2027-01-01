import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { snapshot, changes, freshness } from '../plugins/delegate/src/revision.mjs'
import { checkDiffs, paginate, requireInline, reviewTask, withPages } from '../plugins/delegate/src/review.mjs'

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

test('hidden tracked edits invalidate a recorded revision', (t) => {
  const { cwd, git, write } = repository(t)
  const base = snapshot(cwd)
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git('update-index', '--' + flag, 'tracked')
    write('tracked', 'hidden edit')
    assert.equal(freshness(cwd, base.revision), 'unavailable', flag)
    git('update-index', '--no-' + flag, 'tracked')
    write('tracked', 'initial')
  }
})

test('the first worktree turn retains its starting revision when harness launch fails', (t) => {
  const { cwd } = repository(t)
  const home = mkdtempSync(join(tmpdir(), 'delegate-start-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  symlinkSync(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), join(home, 'git'))
  const run = spawnSync(
    process.execPath,
    [resolve('plugins/delegate/src/cli.mjs'), 'run', 'claude', '--mode', 'worktree', '--json', 'check'],
    { cwd, env: { HOME: home, PATH: home }, encoding: 'utf8' }
  )
  assert.equal(run.status, 1, run.stderr)
  const job = JSON.parse(run.stdout)
  assert.match(job.error, /ENOENT/)
  assert.deepEqual(job.baseline, snapshot(cwd).revision)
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
        team: 'review',
        session: status,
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
    const handoff = JSON.parse(cli('handoff', 'review').stdout)
    assert.equal(handoff.jobs[0].canResume, state === 'current')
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

test('delivery checks track failed criteria across turns and guard worktree integration', (t) => {
  const { cwd, git, write } = repository(t)
  const home = mkdtempSync(join(tmpdir(), 'delegate-check-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = realpathSync(cwd)
  const tree = join(home, 'tree')
  git('worktree', 'add', '-q', '--detach', tree)
  const run = (app, args, input) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/' + app + '.mjs'), ...args], {
      cwd,
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      input
    })
  assert.equal(run('cli', ['list']).status, 0)
  const db = new DatabaseSync(join(home, '.agent-delegate/jobs.db'))
  t.after(() => db.close())
  const insert = db.prepare("INSERT INTO jobs VALUES (?,?,?,'completed',1,1,1,NULL,?,?)")
  const criteria = ['returns blue']
  const first = snapshot(tree).revision
  const developer = (id, parent, revision) =>
    insert.run(
      id,
      root,
      JSON.stringify({ cwd: tree, mode: 'worktree', criteria }),
      JSON.stringify({ baseline: first, revision }),
      parent
    )
  const verify = (id, inspect, revision, status) =>
    insert.run(
      id,
      root,
      JSON.stringify({ cwd: tree, mode: 'read-only', inspect, role: 'verifier', criteria, revision }),
      JSON.stringify({ result: JSON.stringify([{ criterion: 1, status, evidence: id }]) }),
      null
    )
  const check = (id, exit = 1) => {
    const row = run('cli', ['check', id, '--json'])
    assert.equal(row.status, exit, row.stderr)
    assert.ok(row.stdout, row.stderr)
    return JSON.parse(row.stdout)
  }
  developer('one', null, first)
  assert.equal(check('one').checks[0].status, 'unverified')
  verify('red', 'one', first, 'fail')
  assert.equal(check('one').checks[0].status, 'fail')
  writeFileSync(join(tree, 'tracked'), 'blue')
  assert.equal(check('one').freshness, 'stale')
  git('-C', tree, 'commit', '-qam', 'Fix')
  const second = snapshot(tree).revision
  developer('two', 'one', second)
  assert.match(check('one').blockers.join(' '), /later turn/)
  assert.deepEqual(check('two').checks[0].priorFailures, ['red'])
  verify('cancelled', 'two', second, 'pass')
  db.prepare("UPDATE jobs SET status='cancelled',output='{}' WHERE id='cancelled'").run()
  assert.equal(check('two').checks[0].status, 'unverified')
  verify('blue', 'two', second, 'pass')
  const question = JSON.stringify({ result: 'DELEGATE_QUESTION: Which case?', needsAnswer: true })
  const inspection = JSON.stringify({
    cwd: tree,
    mode: 'read-only',
    inspect: 'two',
    role: 'verifier',
    criteria,
    revision: second
  })
  insert.run('asking', root, inspection, question, null)
  assert.match(check('two').blockers.join(' '), /needs an answer/)
  insert.run('interrupted', root, inspection, '{}', 'asking')
  db.prepare("UPDATE jobs SET status='failed',event='started' WHERE id='interrupted'").run()
  assert.match(check('two').blockers.join(' '), /needs an answer/)
  verify('answered', 'two', second, 'pass')
  db.prepare("UPDATE jobs SET parent='interrupted' WHERE id='answered'").run()
  const good = check('two', 0)
  assert.equal(good.checks[0].status, 'pass')
  assert.deepEqual(good.checks[0].priorFailures, ['red'])
  const input =
    JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'check_agent', arguments: { cwd: root, id: 'two' } }
    }) + '\n'
  const response = JSON.parse(run('mcp', [], input).stdout)
  assert.deepEqual(JSON.parse(response.result.content[0].text), good)
  write('other', 'dirty')
  assert.match(check('two').blockers.join(' '), /uncommitted/)
  git('commit', '-qam', 'Move base')
  assert.match(check('two').blockers.join(' '), /HEAD/)
  verify('conflict', 'two', second, 'fail')
  assert.equal(check('two').checks[0].status, 'fail')
})

test('cleanup preserves unmerged commits, local files, active jobs and the retained branch', async (t) => {
  const { cwd, git } = repository(t)
  const root = realpathSync(cwd)
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'delegate-cleanup-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cli = (...args) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), ...args], {
      cwd,
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8'
    })
  assert.equal(cli('list').status, 0)
  const db = new DatabaseSync(join(home, '.agent-delegate/jobs.db'))
  t.after(() => db.close())
  const tree = join(home, '.agent-delegate/worktrees/first')
  git('worktree', 'add', '-q', '-b', 'delegate/first', tree)
  const before = snapshot(tree).revision
  writeFileSync(join(tree, 'tracked'), 'feature')
  git('-C', tree, 'commit', '-qam', 'Feature')
  const revision = snapshot(tree).revision
  const add = db.prepare('INSERT INTO jobs VALUES (?,?,?,?,1,?,?,NULL,?,?)')
  const options = JSON.stringify({ cwd: tree, mode: 'worktree', agent: 'codex', session: 'session' })
  add.run(
    'first',
    root,
    options,
    'completed',
    1,
    1,
    JSON.stringify({ baseline: before, revision: before }),
    null
  )
  add.run('last', root, options, 'completed', 1, 1, JSON.stringify({ baseline: before, revision }), 'first')
  const refuses = (reason, id = 'last') => {
    const row = cli('cleanup', id, '--apply')
    assert.equal(row.status, 1)
    assert.match(row.stderr, reason)
    assert.equal(readFileSync(join(tree, 'tracked'), 'utf8'), 'feature')
  }
  refuses(/latest/, 'first')
  refuses(/integrated/)
  git('merge', '--ff-only', 'delegate/first')
  const mcp = async (apply, cancel = false) => {
    const input =
      JSON.stringify({
        id: 1,
        method: 'tools/call',
        jsonrpc: '2.0',
        params: { name: 'cleanup_worktree', arguments: { cwd: root, id: 'last', apply } }
      }) + '\n'
    const server = spawn(process.execPath, [resolve('plugins/delegate/src/mcp.mjs')], {
      cwd,
      env: { HOME: home, PATH: '/usr/bin:/bin' }
    })
    const finished = once(server, 'close')
    let output = ''
    let errors = ''
    server.stderr.on('data', (chunk) => (errors += chunk))
    server.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('\n')) server.stdin.end()
    })
    if (cancel)
      server.stdin.end(
        input +
          JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }) +
          '\n'
      )
    else server.stdin.write(input)
    const [exit] = await finished
    assert.equal(exit, 0, errors)
    assert.equal(errors, '')
    return cancel ? output : JSON.parse(output).result
  }
  const preview = cli('cleanup', 'last', '--json')
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).removed, false)
  assert.deepEqual(JSON.parse((await mcp()).content[0].text), JSON.parse(preview.stdout))
  assert.equal((await mcp('true')).isError, true)
  assert.equal(await mcp(true, true), '')
  assert.equal(readFileSync(join(tree, 'tracked'), 'utf8'), 'feature')
  for (const name of ['ignored', 'untracked', 'other']) {
    writeFileSync(join(tree, name), 'keep')
    refuses(/uncommitted|ignored|untracked/)
    assert.equal((await mcp(true)).isError, true)
    assert.equal(readFileSync(join(tree, name), 'utf8'), 'keep')
    if (name === 'other') writeFileSync(join(tree, name), 'initial')
    else unlinkSync(join(tree, name))
  }
  git('-C', tree, 'update-index', '--assume-unchanged', 'tracked')
  refuses(/index/)
  git('-C', tree, 'update-index', '--no-assume-unchanged', 'tracked')
  git('worktree', 'lock', tree)
  refuses(/locked/)
  git('worktree', 'unlock', tree)
  git('-C', tree, 'switch', '-q', '--detach')
  refuses(/branch/)
  git('-C', tree, 'switch', '-q', 'delegate/first')
  add.run(
    'reader',
    tree,
    JSON.stringify({ cwd: tree, mode: 'read-only' }),
    'running',
    process.pid,
    Date.now(),
    null,
    null
  )
  refuses(/active/)
  db.exec("UPDATE jobs SET status='completed' WHERE id='reader'")
  add.run(
    'writer',
    root,
    JSON.stringify({ cwd: root, mode: 'workspace-write' }),
    'running',
    process.pid,
    Date.now(),
    null,
    null
  )
  refuses(/active writer/)
  db.exec("UPDATE jobs SET status='completed' WHERE id='writer'")
  // Pause a real Git status call while another process needs to record job progress.
  const monitor = join(home, 'monitor')
  writeFileSync(
    monitor,
    '#!/bin/sh\ntouch "$HOME/ready"\nwhile test ! -f "$HOME/release" && kill -0 "$WATCHER_PID"; do sleep 0.05; done\nprintf "token\\0/\\0"\n',
    { mode: 0o700 }
  )
  git('config', 'core.fsmonitor', monitor)
  const child = spawn(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), 'cleanup', 'last'], {
    cwd,
    env: { HOME: home, PATH: '/usr/bin:/bin', WATCHER_PID: String(process.pid) }
  })
  const finished = once(child, 'close')
  let errors = ''
  child.stderr.on('data', (chunk) => (errors += chunk))
  try {
    while (!existsSync(join(home, 'ready')) && child.exitCode === null) await sleep(10)
    assert.ok(existsSync(join(home, 'ready')), errors)
    db.exec('BEGIN IMMEDIATE; ROLLBACK')
    assert.match(cli('send', 'last', 'edit').stderr, /cleanup/)
    assert.match(cli('cleanup', 'last', '--apply').stderr, /cleanup/)
    assert.match(cli('run', 'codex', '--mode', 'workspace-write', 'edit').stderr, /cleanup/)
  } finally {
    writeFileSync(join(home, 'release'), '')
    const [exit] = await finished
    git('config', '--unset', 'core.fsmonitor')
    assert.equal(exit, 0, errors)
  }
  // A dead owner must not leave the checkout reserved.
  db.prepare('INSERT INTO cleanups VALUES (?,?,?)').run(tree, root, child.pid)
  add.run(
    'skipped',
    root,
    JSON.stringify({ cwd: tree, mode: 'worktree', queue: true }),
    'cancelled',
    1,
    1,
    '{}',
    'last'
  )
  const applied = cli('cleanup', 'last', '--apply', '--json')
  assert.equal(applied.status, 0, applied.stderr)
  assert.equal(JSON.parse(applied.stdout).removed, true)
  assert.throws(() => readFileSync(join(tree, 'tracked')), { code: 'ENOENT' })
  assert.equal(git('rev-parse', 'delegate/first').toString().trim(), revision.head)
  assert.equal(cli('result', 'last').status, 0)
  assert.match(cli('send', 'last', 'edit').stderr, /removed/)
  assert.match(cli('cleanup', 'last', '--apply').stderr, /removed/)
})

test('cleanup scans the full index beyond the child process output buffer', async (t) => {
  const { cleanupWorktree } = await import('../plugins/delegate/src/revision.mjs')
  const { cwd, git, write } = repository(t)
  // Exceed the default 1 MiB execFileSync buffer with real tracked paths.
  const prefix = 'x'.repeat(210)
  for (let i = 0; i < 5000; i++) write(prefix + i, 'data')
  git('add', '.')
  git('commit', '-qm', 'Large index')
  const tree = realpathSync(mkdtempSync(join(tmpdir(), 'delegate-large-')))
  t.after(() => rmSync(tree, { recursive: true, force: true }))
  git('worktree', 'add', '-q', '-b', 'delegate/large', tree)
  const revision = snapshot(tree).revision
  const preview = await cleanupWorktree(cwd, tree, 'delegate/large', revision, false)
  assert.equal(preview.removed, false)
  git('-C', tree, 'update-index', '--skip-worktree', prefix + '999')
  await assert.rejects(
    async () => cleanupWorktree(cwd, tree, 'delegate/large', revision, false),
    /index contains/
  )
})

test('review supplies two pinned patches and excludes unrelated files and edits', async (t) => {
  const { cwd, git, write } = repository(t)
  const base = git('rev-parse', 'HEAD').toString().trim()
  write('tracked', 'one')
  git('commit', '-qam', 'One')
  write('tracked', 'local edit')
  mkdirSync(join(cwd, 'api'))
  git('init', '-q', 'api')
  write('api/example', 'second baseline')
  git('-C', 'api', 'add', '.')
  git('-C', 'api', 'commit', '-qm', 'API baseline')
  write('api/example', 'two')
  git('-C', 'api', 'commit', '-qam', 'Two')
  git('config', 'diff.external', 'false')
  const { input: prompt } = await reviewTask(cwd, ['HEAD~1..HEAD', 'api:HEAD~1..HEAD'], 'Review both.', 'agy')
  assert.ok(prompt.includes(base))
  assert.match(prompt, /Review both\.[\s\S]*\+one\n[\s\S]*api[\s\S]*\+two\n/)
  assert.doesNotMatch(prompt, /local edit/)
  assert.match(prompt, /Do not run commands/)
  const { input: working } = await reviewTask(cwd, ['working'], 'Review.', 'claude')
  assert.match(working, /-one\n[\s\S]*\+local edit/)
})

test('review rejects invalid or incomplete inputs before sending a patch', async (t) => {
  const { cwd, write, git } = repository(t)
  const outside = repository(t)
  symlinkSync(outside.cwd, join(cwd, 'link'))
  mkdirSync(join(cwd, 'nested'))
  for (const spec of [
    '../other:working', '/tmp:working', 'link:working', 'nested:working',
    'HEAD...HEAD', '--help..HEAD', 'HEAD..', 'missing..HEAD', 'HEAD..HEAD', 'working'
  ])
    await assert.rejects(reviewTask(cwd, [spec], 'Review.', 'agy'), /diff|repository|commit|changes/i)
  write('tracked', Buffer.from([0, 1, 2]))
  await assert.rejects(reviewTask(cwd, ['working'], 'Review.', 'agy'), /binary/i)
  write('tracked', Buffer.from([0xff, 0xff]))
  await assert.rejects(reviewTask(cwd, ['working'], 'Review.', 'agy'), /non-UTF-8/)
  write('tracked', 'changed')
  write('.env.local', 'private')
  git('add', '.env.local')
  await assert.rejects(reviewTask(cwd, ['working'], 'Review.', 'opencode'), /OpenCode/)
})

test('diff results and waits recheck moving refs, fixed commits and tracked edits independently', async (t) => {
  const { cwd, git, write } = repository(t)
  const home = mkdtempSync(join(tmpdir(), 'delegate-diff-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cli = (...args) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), ...args, '--json'], {
      cwd, env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8'
    })
  const root = realpathSync(cwd)
  const base = git('rev-parse', 'HEAD').toString().trim()
  write('tracked', 'committed')
  git('commit', '-qam', 'Commit')
  const head = git('rev-parse', 'HEAD').toString().trim()
  write('tracked', 'dirty')
  const diffs = ['HEAD~1..HEAD', base + '..' + head, 'working']
  const { reviewedDiffs } = await reviewTask(root, diffs, 'Review.', 'agy')
  assert.deepEqual(reviewedDiffs.map((d) => [d.base, d.head]), [[base, head], [base, head], [head, null]])
  assert.equal(cli('list').status, 0)
  const db = new DatabaseSync(join(home, '.agent-delegate/jobs.db'))
  db.prepare("INSERT INTO jobs VALUES (?,?,?,'completed',1,1,1,NULL,?,NULL)").run(
    'review', root, JSON.stringify({ cwd: root, agent: 'agy', diffs }), JSON.stringify({ reviewedDiffs, result: 'done' })
  )
  db.close()
  function check(action, overall, expected) {
    const row = cli(action, 'review')
    const result = JSON.parse(row.stdout)
    const job = action === 'wait' ? result[0] : result
    assert.equal(job.freshness, overall)
    assert.deepEqual(job.reviewedDiffs.map((d) => d.freshness), expected)
    assert.equal(row.status, overall === 'current' ? 0 : 1)
  }
  check('result', 'current', ['current', 'current', 'current'])
  write('tracked', 'different')
  check('wait', 'stale', ['current', 'current', 'stale'])
  write('tracked', 'committed')
  check('result', 'stale', ['current', 'current', 'stale'])
  git('commit', '--allow-empty', '-qm', 'Moved')
  check('result', 'stale', ['stale', 'current', 'stale'])
  git('update-ref', '-d', 'HEAD')
  check('wait', 'unavailable', ['unavailable', 'current', 'unavailable'])
})

test('Codex may use commands to read surrounding code while agents without a shell may not', async (t) => {
  const { cwd, write } = repository(t)
  write('tracked', 'changed')
  for (const agent of ['claude', 'agy', 'opencode', 'codex']) {
    const { instructions } = await reviewTask(cwd, ['working'], 'Review.', agent)
    assert.match(instructions, /may read other project files/)
    assert.match(instructions, /checkout may differ/)
    assert.match(instructions, agent === 'codex' ? /commands only to read files and Git history/ : /Do not run commands/)
    assert.equal(/Do not run commands/.test(instructions), agent !== 'codex')
  }
})

test('a patch larger than the default 1 MiB child process buffer arrives intact', async (t) => {
  const { cwd, write } = repository(t)
  const content = 'start-' + 'a'.repeat(1024 * 1024) + '-end'
  write('tracked', content)
  const { input } = await reviewTask(cwd, ['working'], 'Review.', 'claude')
  assert.ok(input.includes('+' + content + '\n'))
  const review = await reviewTask(cwd, ['working'], 'Review.', 'agy')
  const { pages } = paginate({ agent: 'agy' }, review.input, review.instructions)
  assert.ok(pages.join('').includes('+' + content + '\n'))
})

test('a file selection is literal, complete and scoped to each patch', async (t) => {
  const { cwd, write, git } = repository(t)
  const files = ['a[1].js', 'name with space']
  mkdirSync(join(cwd, 'dir'))
  for (const name of [...files, 'a1.js', 'dir/hidden']) write(name, 'text for ' + name)
  git('add', '.')
  const selection = { range: 'working', files }
  const { input, reviewedDiffs } = await reviewTask(cwd, [selection], 'Review.', 'agy')
  for (const name of files) assert.ok(input.includes('text for ' + name))
  assert.doesNotMatch(input, /a1\.js|hidden/)
  const job = { cwd: realpathSync(cwd), reviewedDiffs, agent: 'agy' }
  write('a1.js', 'unrelated')
  await checkDiffs(job)
  assert.equal(job.freshness, 'current')
  write(files[0], 'changed')
  await checkDiffs(job)
  assert.equal(job.freshness, 'stale')
  for (const file of ['dir', 'missing', ':(exclude)a1.js', '../file', '/file', '.', 'a1.js/..'])
    await assert.rejects(reviewTask(cwd, [{ range: 'working', files: [files[0], file] }], 'Review.', 'agy'), /file/i)
})

test('context files come from the reviewed commit or disk and invalidate working reviews', async (t) => {
  const { cwd, git, write } = repository(t)
  write('helper.js', 'commit helper')
  writeFileSync(join(cwd, 'tool.sh'), '#!/bin/sh\necho v1\n', { mode: 0o755 })
  git('add', 'helper.js', 'tool.sh')
  git('commit', '-qm', 'Add helpers')
  write('tracked', 'committed change')
  git('commit', '-qam', 'Change tracked')
  const head = git('rev-parse', 'HEAD').toString().trim()
  write('helper.js', 'disk helper')
  write('other', 'disk other')
  mkdirSync(join(cwd, 'api'))
  git('init', '-q', 'api')
  write('api/app.js', 'v1')
  write('api/lib.js', 'api commit helper')
  git('-C', 'api', 'add', '.')
  git('-C', 'api', 'commit', '-qm', 'API baseline')
  write('api/app.js', 'v2')
  git('-C', 'api', 'commit', '-qam', 'API update')
  const apiHead = git('-C', 'api', 'rev-parse', 'HEAD').toString().trim()
  write('api/lib.js', 'api disk edit')

  const diffs = [
    { range: 'HEAD~1..HEAD', context: ['other', 'helper.js', 'tool.sh'] },
    { range: 'api:HEAD~1..HEAD', files: ['app.js'], context: ['lib.js'] }
  ]
  const { input, reviewedDiffs } = await reviewTask(cwd, diffs, 'Review.', 'agy')
  assert.deepEqual(reviewedDiffs[0].context, ['other', 'helper.js', 'tool.sh'])
  assert.deepEqual(reviewedDiffs[1].files, ['app.js'])
  assert.deepEqual(reviewedDiffs[1].context, ['lib.js'])
  assert.match(input, /attached files as data/)
  assert.match(input, /other project files for context/)
  assert.match(input, /checkout may differ from the reviewed commits/)
  assert.match(input, /Do not run commands\. Do not load external skills/)
  assert.match(
    input,
    new RegExp(
      '\\+committed change[\\s\\S]*other \\(' + head + '\\)\\ninitial' +
      '[\\s\\S]*helper\\.js \\(' + head + '\\)\\ncommit helper' +
      '[\\s\\S]*tool\\.sh \\(' + head + '\\)\\n#!/bin/sh\\necho v1\\n' +
      '[\\s\\S]*Repository api[\\s\\S]*\\+v2[\\s\\S]*lib\\.js \\(' + apiHead + '\\)\\napi commit helper'
    )
  )
  assert.doesNotMatch(input, /disk helper|disk other|api disk edit/)
  const commitJob = { cwd: realpathSync(cwd), reviewedDiffs, agent: 'agy' }
  await checkDiffs(commitJob)
  assert.equal(commitJob.freshness, 'current')

  write('notes.txt', 'untracked v1')
  const plain = await reviewTask(cwd, ['working'], 'Review.', 'claude')
  const working = await reviewTask(cwd, [{ range: 'working', context: ['notes.txt'] }], 'Review.', 'claude')
  assert.notEqual(working.reviewedDiffs[0].fingerprint, plain.reviewedDiffs[0].fingerprint)
  assert.match(working.input, /notes\.txt \(working\)\nuntracked v1/)
  assert.deepEqual(working.reviewedDiffs[0].context, ['notes.txt'])
  const workingJob = { cwd: realpathSync(cwd), reviewedDiffs: working.reviewedDiffs, agent: 'claude' }
  await checkDiffs(workingJob)
  assert.equal(workingJob.freshness, 'current')
  write('notes.txt', 'untracked v2')
  await checkDiffs(workingJob)
  assert.equal(workingJob.freshness, 'stale')
  write('notes.txt', 'untracked v1')
  await checkDiffs(workingJob)
  assert.equal(workingJob.freshness, 'current')
  unlinkSync(join(cwd, 'notes.txt'))
  await checkDiffs(workingJob)
  assert.equal(workingJob.freshness, 'unavailable')

  const home = mkdtempSync(join(tmpdir(), 'delegate-context-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cli = (...args) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), ...args], {
      cwd, env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8'
    })
  assert.equal(cli('list').status, 0)
  const db = new DatabaseSync(join(home, '.agent-delegate/jobs.db'))
  const root = realpathSync(cwd)
  db.prepare("INSERT INTO jobs VALUES (?,?,?,'completed',1,1,1,NULL,?,NULL)").run(
    'review', root, JSON.stringify({ cwd: root, agent: 'agy', diffs }), JSON.stringify({ reviewedDiffs, result: 'ok' })
  )
  db.close()
  const shown = cli('result', 'review')
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /\["app\.js"\]\s+context \["lib\.js"\]/)
  assert.match(shown.stdout, /HEAD~1\.\.HEAD\s+[0-9a-f]+\.\.[0-9a-f]+\s+context \["other","helper\.js","tool\.sh"\]/)
})

test('context files reject invalid paths, non-regular entries, binary data and OpenCode secrets', async (t) => {
  const { cwd, git, write } = repository(t)
  const outside = repository(t)
  const base = git('rev-parse', 'HEAD').toString().trim()
  mkdirSync(join(cwd, 'dir'))
  write('dir/nested', 'ok')
  symlinkSync('other', join(cwd, 'link'))
  symlinkSync(outside.cwd, join(cwd, 'escape'))
  write('bin', Buffer.from([0, 1, 2]))
  write('badutf8', Buffer.from([0xff, 0xff]))
  write('.env.local', 'secret')
  git('add', 'dir/nested', 'link', 'bin', 'badutf8', '.env.local')
  git('commit', '-qm', 'Fixtures')
  write('tracked', 'committed')
  git('add', 'tracked')
  git('commit', '-qm', 'Change')
  write('tracked', 'working edit')

  for (const diff of [
    { range: 'working' },
    { range: 'working', context: [] },
    { range: 'working', files: [], context: ['other'] },
    { range: 'working', files: ['tracked'], context: [] },
    { range: 'working', context: ['other'], extra: ['x'] }
  ])
    await assert.rejects(reviewTask(cwd, [diff], 'Review.', 'agy'), /files or context/i)

  for (const range of ['HEAD~1..HEAD', 'working']) {
    for (const bad of ['../outside', '/etc/passwd', '.', 'dir/..', 'dir/'])
      await assert.rejects(reviewTask(cwd, [{ range, context: [bad] }], 'Review.', 'agy'), /file path/i)
    for (const bad of ['dir', 'link', 'missing'])
      await assert.rejects(
        reviewTask(cwd, [{ range, context: [bad] }], 'Review.', 'agy'),
        new RegExp(bad)
      )
    await assert.rejects(reviewTask(cwd, [{ range, context: ['bin'] }], 'Review.', 'agy'), /binary/i)
    await assert.rejects(reviewTask(cwd, [{ range, context: ['badutf8'] }], 'Review.', 'agy'), /non-UTF-8/)
    await assert.rejects(reviewTask(cwd, [{ range, context: ['.env.local'] }], 'Review.', 'opencode'), /OpenCode/)
  }
  await assert.rejects(
    reviewTask(cwd, [{ range: 'working', context: ['escape/tracked'] }], 'Review.', 'agy'),
    /escape\/tracked/
  )
  git('update-index', '--add', '--cacheinfo', '160000', base, 'submod')
  git('commit', '-qm', 'Add submod')
  write('tracked', 'committed 2')
  git('add', 'tracked')
  git('commit', '-qm', 'Change 2')
  await assert.rejects(reviewTask(cwd, [{ range: 'HEAD~1..HEAD', context: ['submod'] }], 'Review.', 'agy'), /submod/)
})

test('large AGY reviews require complete private file reads and remove the pages after use', async (t) => {
  const { cwd, write } = repository(t)
  write('tracked', '€'.repeat(100000))
  const review = await reviewTask(cwd, ['working'], 'Review.', 'agy')
  const { input, pages } = paginate({ agent: 'agy' }, review.input, review.instructions)
  assert.ok(pages.length > 1)
  assert.ok(pages.every((page) => Buffer.byteLength(page) <= 46080))
  assert.ok(pages.join('').includes('€'.repeat(100000)))
  assert.ok(input.startsWith('Review.') && !input.includes('€'))
  let directory
  await assert.rejects(withPages(pages, async (dir, instruction, observe) => {
    directory = dir
    const path = join(dir, '1.txt')
    assert.ok(instruction.includes(path))
    assert.equal(readFileSync(path, 'utf8'), pages[0])
    observe({ state: 'DONE', tool_name: 'read_file', tool_info: { parameters: { Path: path, EndLine: 1 } } })
  }), new RegExp('missed ' + pages.length + ' of'))
  assert.ok(!existsSync(directory))
})

test('an AGY task above the inline limit is paged whole and other agents receive it unchanged', () => {
  // The limit covers the complete prompt, including criteria appended to the task.
  const limit = 191583
  const task = 'first ' + 'a'.repeat(limit - 10) + ' last'
  assert.deepEqual(paginate({ agent: 'claude' }, task), { input: task })
  const exact = 'x'.repeat(limit)
  assert.deepEqual(paginate({ agent: 'agy' }, exact), { input: exact })
  assert.ok(paginate({ agent: 'agy', criteria: ['one'] }, exact).pages)
  const paged = paginate({ agent: 'agy' }, task)
  assert.equal(paged.pages.join(''), task)
  assert.ok(!paged.input.includes('aaaa'))
  const short = 'x\n'.repeat(limit)
  const { pages } = paginate({ agent: 'agy' }, short)
  assert.equal(pages.join(''), short)
  assert.ok(pages.every((page) => page.split('\n').length <= 801))
  // Instructions move into the pages when criteria leave no room for them inline.
  const crowded = { agent: 'agy', criteria: ['c'.repeat(150000)] }
  const review = 'i'.repeat(45000)
  const moved = paginate(crowded, review + '\n\npatch', review)
  assert.equal(moved.pages.join(''), review + '\n\npatch')
  requireInline(crowded, moved.input)
  const many = paginate({ agent: 'agy' }, 'i'.repeat(140000) + '\n'.repeat(1280000), 'i'.repeat(140000))
  assert.ok(many.input.length < 1000)
  // Long instructions beside a patch must not stay inline above the limit either.
  const both = paginate({ agent: 'agy' }, task + '\n\npatch', task)
  assert.equal(both.pages.join(''), task + '\n\npatch')
})

test('the page list is sized by the resolved temporary directory', (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'delegate-tmp-')))
  const previous = process.env.TMPDIR
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
    rmSync(base, { recursive: true, force: true })
  })
  const long = join(base, 'd'.repeat(200))
  mkdirSync(long)
  symlinkSync(long, join(base, 't'))
  process.env.TMPDIR = join(base, 't')
  const instructions = 'i'.repeat(165000)
  const { input } = paginate({ agent: 'agy' }, instructions + '\n'.repeat(80000), instructions)
  assert.ok(input.length < 1000)
})

test('an inline AGY prompt above the limit fails instead of being cut', () => {
  const criteria = ['x'.repeat(191583)]
  const { input } = paginate({ agent: 'agy', criteria }, 'task')
  assert.throws(() => requireInline({ agent: 'agy', criteria }, input), /AGY/)
  requireInline({ agent: 'agy' }, 'x'.repeat(191583))
  requireInline({ agent: 'claude', criteria }, 'task')
})
