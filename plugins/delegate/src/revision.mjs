import { constants as bufferLimits } from 'node:buffer'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readlinkSync, readSync } from 'node:fs'
import { join } from 'node:path'

function git(cwd, ...args) {
  const bytes = execFileSync('git', ['--no-optional-locks', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

// Git records index object IDs but only a status flag for unstaged and untracked content.
function fileDigest(file, record, buffer) {
  const hash = createHash('sha256').update(record).update('\0')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return hash.update('missing').digest('hex')
  if (stat.isSymbolicLink())
    return hash
      .update('link')
      .update(readlinkSync(file, { encoding: 'buffer' }))
      .digest('hex')
  if (!stat.isFile()) throw Error('Cannot fingerprint a nested repository or special file')
  hash.update('file' + stat.mode + '\0')
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    let n
    while ((n = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, n))
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

export function snapshot(cwd) {
  const root = git(cwd, 'rev-parse', '--show-toplevel').replace(/\n$/, '')
  // Status omits edits hidden by assume-unchanged or skip-worktree. Git quotes embedded newlines.
  const index = execFileSync('git', ['--no-optional-locks', 'ls-files', '-v', '--cached'], {
    cwd: root,
    maxBuffer: bufferLimits.MAX_STRING_LENGTH,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  if (/(?:^|\n)[^H]/.test(index)) throw Error('Git index contains hidden or nonstandard entries')
  const records = git(
    root,
    'status',
    '--porcelain=v2',
    '--branch',
    '--no-renames',
    '--untracked-files=all',
    '--ignore-submodules=none',
    '-z'
  ).split('\0')
  const oid = records.find((r) => r.startsWith('# branch.oid '))?.slice('# branch.oid '.length)
  if (!oid) throw Error('Missing Git HEAD identity')
  const head = oid === '(initial)' ? null : oid
  const files = new Map()
  // Reuse a single 64 KiB filesystem read buffer regardless of file size.
  const buffer = Buffer.allocUnsafe(64 * 1024)
  for (const record of records) {
    if (!record || record.startsWith('# ')) continue
    // Porcelain v2 emits eight fields before an ordinary path, one before an untracked path.
    const path = record.startsWith('? ') ? record.slice(2) : record.match(/^1 (?:[^ ]+ ){7}([\s\S]+)$/)?.[1]
    if (!path) throw Error('Unsupported or unmerged Git status record')
    files.set(path, fileDigest(join(root, path), record, buffer))
  }
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([head, ...files]))
    .digest('hex')
  return { revision: { head, fingerprint }, files }
}

export function changes(cwd, before, after) {
  const paths = new Set([...before.files.keys(), ...after.files.keys()])
  for (const path of paths) if (before.files.get(path) === after.files.get(path)) paths.delete(path)
  const from = before.revision.head,
    to = after.revision.head
  if (from !== to) {
    const names =
      from && to
        ? git(cwd, 'diff', '--no-renames', '--name-only', '-z', from, to, '--')
        : git(cwd, 'ls-tree', '-rz', '--full-tree', '--name-only', from ?? to)
    for (const path of names.split('\0')) if (path) paths.add(path)
  }
  return [...paths].sort()
}

export function freshness(cwd, revision) {
  if (!revision?.fingerprint) return 'unavailable'
  try {
    return snapshot(cwd).revision.fingerprint === revision.fingerprint ? 'current' : 'stale'
  } catch {
    // Removed worktrees and unreadable checkouts cannot substantiate a prior review.
    return 'unavailable'
  }
}

export function requireCurrent(cwd, revision) {
  const state = freshness(cwd, revision)
  if (state !== 'current')
    throw Error('Inspection revision is ' + state + '. Check the checkout and the developer job ID.')
}

// Ordinary edits can run outside Git. Only a measured checkout supports revision-bound inspection.
export function baseline(cwd) {
  try {
    return snapshot(cwd)
  } catch (error) {
    return { error: 'Cannot capture Git baseline (' + (error.code ?? error.status ?? error.message) + ')' }
  }
}

export function delivery(cwd, before) {
  if (before.error) return { revisionError: before.error }
  const baseline = before.revision
  try {
    const after = snapshot(cwd)
    return { baseline, revision: after.revision, changedPaths: changes(cwd, before, after) }
  } catch (error) {
    return {
      baseline,
      revisionError: 'Cannot capture Git changes (' + (error.code ?? error.status ?? error.message) + ')'
    }
  }
}

export function integrationBlockers(root, cwd, base, revision) {
  const blockers = []
  const source = baseline(cwd)
  const target = baseline(root)
  if (!base || !source.revision || !target.revision)
    return ['Cannot verify the worktree and original checkout against the starting commit.']
  if (source.revision.fingerprint !== revision?.fingerprint)
    blockers.push('The worktree changed during inspection.')
  if (source.files.size) blockers.push('The worktree has uncommitted changes.')
  if (target.files.size) blockers.push('The original checkout has uncommitted changes.')
  if (target.revision.head !== base) blockers.push('Original HEAD differs from the starting commit.')
  if (source.revision.head === base) blockers.push('The worktree has no new commits.')
  else {
    try {
      git(cwd, 'merge-base', '--is-ancestor', base, source.revision.head)
    } catch (error) {
      blockers.push(
        error.status === 1
          ? 'The worktree diverged from the starting commit.'
          : 'Cannot verify worktree ancestry.'
      )
    }
  }
  return blockers
}

// With newline output Git quotes unusual filenames, so each line starts with one status tag.
async function checkFiles(cwd) {
  const child = spawn(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'core.untrackedCache=false',
      '-c',
      'core.fsmonitor=false',
      'ls-files',
      '-v',
      '--cached',
      '--others'
    ],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let error = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => (error += chunk))
  let problem
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    if (line.startsWith('? ')) problem = 'Worktree contains ignored or untracked files'
    else if (!line.startsWith('H ')) problem = 'Worktree index contains hidden or nonstandard entries'
  })
  const [code] = await once(child, 'close')
  if (code !== 0) throw Error(error.trim() || 'Cannot inspect worktree files')
  if (problem) throw Error(problem)
}

// Git worktree remove can discard ignored files and trusts index visibility flags.
export async function cleanupWorktree(root, cwd, branch, revision, apply, signal) {
  if (
    process.env.GIT_DIR ||
    process.env.GIT_WORK_TREE ||
    process.env.GIT_INDEX_FILE ||
    process.env.GIT_COMMON_DIR
  )
    throw Error('Unset Git directory and index overrides before cleanup')
  const entries = git(root, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
  const fields = entries.map((entry) => entry.split('\0')).find((row) => row[0] === 'worktree ' + cwd)
  if (!fields?.includes('branch refs/heads/' + branch))
    throw Error('Expected the original linked worktree and branch')
  if (fields.some((field) => field === 'locked' || field.startsWith('locked ')))
    throw Error('Worktree is locked')
  if (git(root, 'symbolic-ref', 'HEAD').trim() === 'refs/heads/' + branch)
    throw Error('Expected a separate integration branch')
  if (
    git(cwd, 'rev-parse', '--show-toplevel') !== cwd + '\n' ||
    git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir') !==
      git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  )
    throw Error('Worktree no longer belongs to the original repository')
  const head = git(cwd, 'rev-parse', 'HEAD').trim()
  if (!revision?.head || head !== revision.head || !fields.includes('HEAD ' + head))
    throw Error('Worktree HEAD differs from the recorded delivery')
  const target = git(root, 'rev-parse', 'HEAD').trim()
  try {
    git(root, '--no-replace-objects', 'merge-base', '--is-ancestor', head, target)
  } catch (error) {
    if (error.status !== 1) throw error
    throw Error('Worktree commit is not integrated into the original checkout')
  }
  await checkFiles(cwd)
  signal?.throwIfAborted()
  const source = snapshot(cwd)
  if (source.files.size || source.revision.fingerprint !== revision.fingerprint)
    throw Error('Worktree has uncommitted changes or differs from the recorded delivery')
  if (apply) git(root, 'worktree', 'remove', '--', cwd)
  return { cwd, branch, head, target, removed: apply }
}
