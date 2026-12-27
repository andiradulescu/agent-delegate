import { execFileSync } from 'node:child_process'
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
