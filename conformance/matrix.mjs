import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { agents } from '../plugins/delegate/src/agents.mjs'
import { probeModels } from './models.mjs'
import { consumeOpenCode } from '../plugins/delegate/src/opencode.mjs'
import { diagnose, ready } from '../plugins/delegate/src/doctor.mjs'

const [parent, extra] = process.argv.slice(2)
if (extra !== undefined || (parent !== undefined && !agents.includes(parent)))
  throw Error('Usage: npm run matrix -- [claude|agy|codex|opencode]')
if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')

const { models, participants } = probeModels(parent)
const versions = participants.map(diagnose)
console.log(JSON.stringify({ versions, models }))
if (!versions.every(ready))
  throw Error('Check delegate doctor before starting paid turns')

const { get, list } = await import('../plugins/delegate/src/jobs.mjs')

// One 90-second job per worker plus a minute for parent startup and reporting.
const timeout = 90
const parentSeconds = (participants.length - 1) * timeout + 60
function invocation(agent, prompt) {
  const model = models[agent]
  if (agent === 'opencode')
    return ['--standalone', 'run', '--format', 'json', '--model', model, prompt]
  if (agent === 'codex')
    return [
      'exec',
      '--json',
      '--sandbox',
      'read-only',
      '-c',
      'approval_policy="on-request"',
      '--approvals-reviewer',
      'auto-review',
      '--model',
      model,
      '--effort',
      'low',
      prompt
    ]
  if (agent === 'claude')
    return [
      '--plugin-dir',
      resolve('plugins/delegate'),
      '--model',
      model,
      '--permission-mode',
      'dontAsk',
      '--allowedTools',
      'mcp__plugin_delegate_delegate__spawn_agent',
      'mcp__plugin_delegate_delegate__wait_agent',
      '-p',
      prompt
    ]
  const allow = ['mcp(delegate_delegate/spawn_agent)', 'mcp(delegate_delegate/wait_agent)']
  return [
    '--settings',
    JSON.stringify({ permissions: { allow } }),
    '--sandbox',
    '--no-server',
    '--model',
    model,
    '--print-timeout',
    parentSeconds + 's',
    '-p',
    prompt
  ]
}

async function check(host) {
  const team = 'matrix-' + host + '-' + randomUUID()
  const jobs = participants
    .filter((agent) => agent !== host)
    .map((agent) => ({
      cwd: process.cwd(),
      team,
      agent,
      model: models[agent],
      mode: 'read-only',
      timeout,
      task: 'No tools or delegation. Return just ' + randomUUID()
    }))
  const tools =
    host === 'codex' ? 'mcp__delegate__spawn_agent and mcp__delegate__wait_agent' : 'Delegate MCP spawn_agent and wait_agent'
  const prompt =
    'Live MCP check. Use only ' + tools + '. No shell, files or fallback. For each exact argument object in order, spawn once then wait with cwd and ids=[returned id] until completed before launching the next worker. Stop on failure. Return all job IDs and their exact results. ' +
    JSON.stringify(jobs)
  console.log(JSON.stringify({ host, team }))
  const result = spawnSync(host, invocation(host, prompt), {
    encoding: 'utf8',
    timeout: parentSeconds * 1000,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let answer = result.stdout || ''
  if (host === 'codex' && result.status === 0)
    answer =
      answer
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).item)
        .filter((item) => item?.type === 'agent_message' && item.phase !== 'commentary')
        .at(-1)?.text || ''
  if (host === 'opencode' && result.status === 0) {
    const state = {}
    for (const line of answer.split('\n').filter(Boolean)) consumeOpenCode(state, JSON.parse(line))
    answer = state.done && !state.error ? state.result || '' : ''
  }
  const rows = list(team)
  for (const job of jobs) {
    const row = rows.find((r) => r.agent === job.agent)
    const token = job.task.split(' ').at(-1)
    const verified =
      result.status === 0 &&
      rows.length === jobs.length &&
      row?.status === 'completed' &&
      row.mode === job.mode &&
      row.model === job.model &&
      (await get(row.id)).result?.trim() === token &&
      answer.includes(row.id) &&
      answer.includes(token)
    console.log(
      JSON.stringify({
        host,
        worker: job.agent,
        id: row?.id,
        status: row?.status,
        verified,
        exit: result.status,
        error: result.error?.code
      })
    )
    if (!verified) process.exitCode = 1
  }
  if (rows.some((row) => ['queued', 'running', 'cancelling'].includes(row.status)))
    throw Error('Matrix worker still active. Inspect delegate list --team ' + team)
}

for (const host of parent ? [parent] : participants) await check(host)
