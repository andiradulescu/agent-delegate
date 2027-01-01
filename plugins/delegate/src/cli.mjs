#!/usr/bin/env node
import { version } from './version.mjs'
import { parseArgs } from 'node:util'
import { text } from 'node:stream/consumers'
import { describeModel } from './models.mjs'

const help = `Agent Delegate · local coding agents

  delegate --version                      Print the Delegate version
  delegate doctor [agent]                 Check installation, login and worker flags
  delegate steering-login [status]       Sign in to Codex for live corrections or check login
  delegate agents                         Check installed CLIs and read-only tools
  delegate defaults [agent]               Show or save the default model and effort
    [--review] [--model ID] [--effort LEVEL] | [--review] --clear
  delegate run <agent> <task>             Run claude, codex, agy or opencode
  delegate list [--team NAME]             Show jobs in this project
  delegate handoff <team>                 Recover current turns and parent notes
    [--max-turns N] [--max-tokens N]     Set or tighten team limits
    [--note TEXT | --decision TEXT | --question TEXT | --answer TEXT --to ID]
  delegate status <id>                    Show current status and latest activity
  delegate logs <id> [--follow]           Show activity without task or result text
  delegate result <id>                    Read progress or the final answer
  delegate cleanup <id> [--apply]       Preview or remove an integrated worktree, keeping its branch
  delegate check <id>                   Check implementation evidence and integration blockers
  delegate steer <id> [--request-id ID] <task>  Correct an active steerable turn
  delegate send <id> [--queue [--durable]] <task>  Continue now or after success
  delegate recover <id>                  Resume an interrupted durable queue
  delegate wait <id> [id...]              Wait up to 30 seconds for results
  delegate watch <id> [id...]            Print a single completion event
  delegate cancel <id>                    Request cancellation

Run options
  --steerable      Enable live corrections for a fresh read-only Codex job
  --model ID       Native model or alias (omit for the saved or worker default)
  --effort LEVEL   Native effort or OpenCode model variant
  --mode MODE      read-only (default), workspace-write or worktree
  --criterion TEXT Acceptance criterion, repeat for each check
  --inspect ID     Review a completed implementation by job ID
  --diff RANGE     Attach [REPO:]BASE..HEAD or [REPO:]working, repeat for each diff
  --file PATH      Limit the preceding diff to a changed file, repeat for more files
  --context PATH   Attach a whole file next to the preceding diff, repeat for more files
  --team NAME      Group related jobs
  --role NAME      Label a worker, for example reviewer

Use --background on run or send to return immediately. Use --timeout SECONDS
on run, send or wait. Worker deadline defaults to 1800 seconds. Pass - to read
the task from stdin. Add --json for structured output.

  delegate run claude --background --team api --role reviewer "Review routes.ts"
  delegate run agy --diff HEAD~1..HEAD "Review this commit for regressions"
  git diff | delegate run codex -
  delegate run agy "Explain the caching policy in README.md"`

function display(job, detail) {
  const label = [job.team, job.role].filter(Boolean).join('/')
  const title = [
    job.id,
    job.status,
    job.agent,
    job.model,
    label,
    job.event,
    job.needsAnswer && 'needs answer',
    detail
  ]
    .filter(Boolean)
    .join('  ')
  return [
    title,
    describeModel(job),
    job.mode === 'worktree' ? job.cwd : null,
    job.freshness && 'Review revision: ' + job.freshness,
    job.reviewedDiffs
      ?.map((d) =>
        [
          d.range,
          d.base + '..' + (d.head ?? 'working'),
          d.files && JSON.stringify(d.files),
          d.context && 'context ' + JSON.stringify(d.context),
          d.freshness
        ]
          .filter(Boolean)
          .join('  ')
      )
      .join('\n'),
    job.revisionError,
    job.revision && 'Revision ' + job.revision.fingerprint,
    job.changedPaths?.length && 'Changed paths ' + JSON.stringify(job.changedPaths),
    job.assessment
      ? job.assessment
          .map(
            ({ criterion, status, evidence }) =>
              criterion + '. ' + status + '  ' + job.criteria[criterion - 1] + '\n   ' + evidence
          )
          .join('\n')
      : job.freshness && job.freshness !== 'current'
        ? 'Review no longer applies. Use --json for the historical result.'
        : job.error || job.result
  ]
    .filter(Boolean)
    .join('\n')
}

function formatEvent(entry) {
  return [
    new Date(entry.time).toISOString(),
    entry.kind,
    entry.tool,
    entry.inputTokens !== undefined ? 'input=' + entry.inputTokens : null,
    entry.outputTokens !== undefined ? 'output=' + entry.outputTokens : null
  ]
    .filter(Boolean)
    .join('  ')
}

function unsuccessful(job) {
  return (
    job.needsAnswer ||
    ['failed', 'cancelled'].includes(job.status) ||
    (job.freshness && job.freshness !== 'current') ||
    job.assessment?.some((row) => row.status !== 'pass')
  )
}

function diffOptions(tokens) {
  const diffs = []
  for (const { name, value } of tokens) {
    if (name === 'diff') diffs.push(value)
    if (name === 'file' || name === 'context') {
      if (!diffs.length) throw Error('Pass --' + name + ' after --diff')
      const last = diffs.length - 1
      if (typeof diffs[last] === 'string') diffs[last] = { range: diffs[last] }
      const key = name === 'file' ? 'files' : 'context'
      diffs[last][key] ??= []
      diffs[last][key].push(value)
    }
  }
  return diffs.length ? diffs : undefined
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--version') return console.log(version)
  const entries = ['max-turns', 'max-tokens', 'note', 'decision', 'question', 'answer', 'to']
  const strings = ['model', 'effort', 'mode', 'timeout', 'team', 'role', 'inspect']
  const {
    values,
    tokens,
    positionals: [action, id, ...rest]
  } = parseArgs({
    tokens: true,
    options: {
      policy: { type: 'string' },
      subscription: { type: 'string' },
      criterion: { type: 'string', multiple: true },
      diff: { type: 'string', multiple: true },
      file: { type: 'string', multiple: true },
      context: { type: 'string', multiple: true },
      ...Object.fromEntries([...strings, ...entries].map((k) => [k, { type: 'string' }])),
      steerable: { type: 'boolean' },
      review: { type: 'boolean' },
      clear: { type: 'boolean' },
      'request-id': { type: 'string' },
      queue: { type: 'boolean' },
      durable: { type: 'boolean' },
      apply: { type: 'boolean' },
      follow: { type: 'boolean' },
      background: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    },
    allowPositionals: true
  })
  if (!action || values.help || action === 'help') return console.log(help)
  if (action === 'steering-login') {
    if (Object.keys(values).length || rest.length || (id !== undefined && id !== 'status'))
      throw Error('Usage: delegate steering-login [status]')
    if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
    const { steeringHome } = await import('./steering.mjs')
    const { environment } = await import('./environment.mjs')
    const { spawnSync } = await import('node:child_process')
    const cwd = steeringHome()
    const result = spawnSync('codex', id ? ['login', 'status'] : ['login'], {
      cwd,
      env: { ...environment('codex'), CODEX_HOME: cwd },
      stdio: 'inherit'
    })
    if (result.error) throw result.error
    if (result.signal) throw Error('Codex login terminated by ' + result.signal)
    process.exitCode = result.status
    return
  }
  const flags = {
    agents: [],
    doctor: [],
    defaults: ['model', 'effort', 'review', 'clear'],
    list: ['team'],
    handoff: entries,
    status: [],
    logs: ['follow'],
    cleanup: ['apply'],
    check: [],
    result: [],
    cancel: [],
    wait: ['timeout'],
    watch: ['policy', 'subscription'],
    steer: ['request-id'],
    run: [...strings, 'steerable', 'background', 'criterion', 'diff', 'file', 'context'],
    recover: [],
    send: ['timeout', 'background', 'queue', 'durable']
  }
  if (!Object.hasOwn(flags, action)) throw Error('Unknown command. Run delegate --help')
  for (const [key, value] of Object.entries(values)) {
    if (key !== 'json' && !flags[action].includes(key)) throw Error('Unexpected --' + key + ' for ' + action)
    if (typeof value === 'string' && !value.trim()) throw Error('Empty --' + key)
  }
  if (action === 'defaults') {
    if (rest.length) throw Error('Expected one agent')
    const { agents } = await import('./agents.mjs')
    const { describeDefaults, saveDefault, savedDefaults } = await import('./defaults.mjs')
    const { json, ...settings } = values
    const change = Object.keys(settings).length > 0
    if ((change || id !== undefined) && !agents.includes(id)) throw Error('Expected claude, agy, codex or opencode')
    const saved = change ? saveDefault(id, settings) : savedDefaults()
    const shown = id === undefined ? saved : id in saved ? { [id]: saved[id] } : {}
    console.log(json ? JSON.stringify(shown, null, 2) : describeDefaults(shown) || 'No saved defaults.')
    return
  }
  if (action === 'agents' || action === 'doctor') {
    if (action === 'agents' && id !== undefined) throw Error('Unexpected argument for agents')
    const { agents } = await import('./agents.mjs')
    const { catalog, diagnose, ready } = await import('./doctor.mjs')
    if (rest.length || (id !== undefined && !agents.includes(id)))
      throw Error('Expected claude, agy, codex or opencode')
    const rows = action === 'agents' ? catalog() : (id ? [id] : agents).map(diagnose)
    if (action === 'doctor' && !rows.every(ready)) process.exitCode = 1
    if (values.json) return console.log(JSON.stringify(rows, null, 2))
    for (const row of rows) {
      if (!row.available) {
        console.log(row.error || `Could not check ${row.agent}. Run ${row.agent} --version.`)
        continue
      }
      const version = row.agent + '  ' + row.version
      if (action === 'agents') {
        console.log(version + '  read-only tools: read, search' + (row.readOnly.shell ? ', sandboxed shell' : ''))
        continue
      }
      const flags = row.missingFlags?.length ? ' ' + row.missingFlags.join(' ') : ''
      console.log(`${version}  login ${row.authentication}  worker ${row.capabilities}${flags}`)
      if (row.authenticationNote) console.log('  ' + row.authenticationNote)
      else if (row.authentication === 'signed-out')
        console.log('  Sign in with ' + (row.agent === 'claude' ? 'claude auth login' : row.agent + ' login'))
    }
    return
  }
  if (action === 'list') {
    if (id !== undefined) throw Error('Unexpected argument for ' + action)
  } else if (action === 'handoff') {
    if (!id?.trim() || rest.length) throw Error('Expected one team name')
  } else if (action === 'watch' && values.subscription) {
    if (id || values.policy) throw Error('A subscription already specifies the watched jobs and policy')
  } else if (!id?.trim())
    throw Error('Expected ' + (action === 'run' ? 'agent' : 'job ID') + ' after ' + action)
  if (['result', 'cleanup', 'check', 'cancel', 'logs', 'status', 'recover'].includes(action) && rest.length)
    throw Error('Expected one job ID')
  const timeout = values.timeout === undefined ? undefined : Number(values.timeout)
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 1))
    throw Error('Expected positive integer seconds')
  if (action === 'watch' && values.subscription) {
    if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
    const { monitor } = await import('./monitor.mjs')
    const message = await monitor(values.subscription)
    if (message) console.log(values.json ? JSON.stringify({ message }) : message)
    return
  }
  const jobs = await import('./jobs.mjs')
  let output
  switch (action) {
    case 'list':
      output = jobs.list(values.team)
      break
    case 'handoff':
      output = jobs.handoff(id, {
        ...values,
        maxTurns: values['max-turns'] === undefined ? undefined : Number(values['max-turns']),
        maxTokens: values['max-tokens'] === undefined ? undefined : Number(values['max-tokens'])
      })
      if (!values.json) {
        console.log('Team ' + output.team)
        if (output.budget) {
          const { turns, maxTurns, tokens, maxTokens, missingUsage } = output.budget
          console.log(
            'Turns ' +
              turns +
              '/' +
              (maxTurns ?? 'unlimited') +
              '  Reported tokens ' +
              tokens +
              '/' +
              (maxTokens ?? 'unlimited')
          )
          if (output.budget.blocked) console.log(output.budget.blocked)
          else if (missingUsage) console.log('Missing usage for ' + missingUsage + ' turn(s)')
        }
        for (const job of output.jobs)
          console.log(
            [
              job.id,
              job.status,
              job.agent,
              job.model,
              job.role,
              job.mode,
              job.inspect && 'inspect ' + job.inspect,
              job.freshness,
              job.needsAnswer && 'needs answer',
              job.event === 'queue-interrupted' && job.event,
              job.removed ? 'removed' : job.canResume && 'resumable',
              job.mode === 'worktree' && job.cwd
            ]
              .filter(Boolean)
              .join('  ')
          )
        for (const entry of output.entries) {
          const label =
            entry.kind === 'question'
              ? (entry.answeredBy ? 'answered' : 'open') + ' ' + entry.id
              : entry.kind === 'answer'
                ? 'answer to ' + entry.to
                : entry.kind
          console.log(label + '  ' + entry.text)
        }
        return
      }
      break
    case 'status':
      output = jobs.status(id)
      if (!values.json)
        return console.log(
          display(output, output.mode) + (output.latest ? '\n' + formatEvent(output.latest) : '')
        )
      break
    case 'logs':
      for await (const entry of jobs.follow(id, values.follow))
        console.log(values.json ? JSON.stringify(entry) : formatEvent(entry))
      return
    case 'cleanup':
      output = await jobs.cleanup(id, values.apply)
      if (!values.json)
        return console.log(
          [
            (output.removed ? 'Removed ' : 'Would remove ') + output.cwd,
            'Keep branch ' + output.branch + ' at ' + output.head,
            'Integrated into ' + output.target,
            output.removed ? null : 'Run delegate cleanup ' + id + ' --apply to remove this checkout.'
          ]
            .filter(Boolean)
            .join('\n')
        )
      break
    case 'check':
      output = jobs.check(id)
      if (output.blockers.length) process.exitCode = 1
      if (!values.json) {
        console.log(output.cwd + '  ' + output.freshness)
        for (const item of output.checks) {
          console.log(item.criterion + '. ' + item.status + '  ' + item.text)
          if (item.priorFailures.length) console.log('   Prior failures  ' + item.priorFailures.join(', '))
          for (const r of item.reports) console.log('   ' + r.id + '  ' + r.status + '  ' + r.evidence)
        }
        for (const r of output.reviews) console.log(r.id + '  ' + (r.role || 'inspection') + '  ' + r.status)
        for (const reason of output.blockers) console.log('Blocked  ' + reason)
        return
      }
      break
    case 'result':
      output = await jobs.get(id)
      break
    case 'recover':
      output = await jobs.recoverQueue(id)
      break
    case 'cancel':
      output = await jobs.cancel(id)
      break
    case 'watch': {
      const ids = [id, ...rest]
      const policy = values.policy ?? (rest.length ? 'when-all-finished' : 'on-completion')
      const subscription = (await jobs.watch(ids, policy)).id
      const message = subscription && (await jobs.listen(subscription))?.message
      if (message) console.log(values.json ? JSON.stringify({ message }) : message)
      return
    }
    case 'wait':
      output = await jobs.wait([id, ...rest], timeout)
      break
    default: {
      const piped = (!rest.length && !process.stdin.isTTY) || (rest.length === 1 && rest[0] === '-')
      const task = piped ? await text(process.stdin) : rest.join(' ')
      if (action === 'steer') {
        output = await jobs.steer(id, task, values['request-id'])
        if (output.status !== 'accepted') process.exitCode = 1
        if (!values.json) return console.log(display(output) + '  request ' + output.requestId)
        break
      }
      if (action === 'send' && !task.trim()) throw Error('A follow-up task is required')
      const options = { ...values, task, timeout, criteria: values.criterion, diffs: diffOptions(tokens) }
      if (action === 'run') options.agent = id
      const job = await jobs.start(options, action === 'send' ? id : null)
      output = job
      if (values.background || values.queue) break
      const stop = () => jobs.cancel(job.id)
      process.once('SIGINT', stop)
      try {
        if (!values.json) console.error(display(job))
        const [result] = await jobs.wait([job.id], job.timeout + 10)
        output = result
        if (result.status !== 'completed' || unsuccessful(result)) process.exitCode = 1
        if (action === 'run' && !values.json && !job.model)
          console.error('No model was named or saved. Save one with delegate defaults ' + id + ' --model ID')
      } finally {
        process.off('SIGINT', stop)
      }
    }
  }
  if (action === 'result' && unsuccessful(output)) process.exitCode = 1
  if (action === 'wait' && output.some((job) => job.status !== 'completed' || unsuccessful(job)))
    process.exitCode = 1
  if (values.json) console.log(JSON.stringify(output, null, 2))
  else if (Array.isArray(output)) console.log(output.map((job) => display(job)).join('\n') || 'No jobs in this project.')
  else console.log(display(output))
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
