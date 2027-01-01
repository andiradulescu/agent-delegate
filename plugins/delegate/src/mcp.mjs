#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { policies, parentThread } from './wake.mjs'
import { isAbsolute, join } from 'node:path'
import {
  start,
  recoverQueue,
  steer,
  wait,
  get,
  check,
  cleanup,
  handoff,
  list,
  cancel,
  logs,
  watch,
  receive,
  reconcile,
  listen
} from './jobs.mjs'
import { prepare, publish } from './monitor.mjs'
import { catalog } from './doctor.mjs'
import { version } from './version.mjs'
import { agents } from './agents.mjs'

const string = { type: 'string', minLength: 1 }
const limit = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
const seconds = { type: 'integer', minimum: 1, maximum: Math.floor(0x7fffffff / 1000) }
const cwd = {
  ...string,
  description: 'Absolute path of the project root. Use the same path for all operations.'
}
const tools = []
function tool(name, description, properties = {}, required = []) {
  tools.push({
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false }
  })
}

tool('list_agents', 'Check installed CLIs, versions, saved defaults and read-only tool access before assigning work.')
tool(
  'spawn_agent',
  'Start a background worker. Default read-only. Only Codex has a shell in read-only mode. For one review across repositories, attach all requested diffs in one call. Only use write modes with explicit user authorization.',
  {
    cwd,
    agent: { ...string, enum: agents },
    task: string,
    diffs: {
      type: 'array',
      items: {
        anyOf: [
          string,
          {
            type: 'object',
            properties: {
              range: string,
              files: { type: 'array', minItems: 1, items: string },
              context: { type: 'array', minItems: 1, items: string }
            },
            required: ['range'],
            additionalProperties: false
          }
        ]
      },
      minItems: 1,
      description:
        'Attach patches for a fresh read-only review without inspect. Use BASE..HEAD or working (tracked edits against HEAD). For nested repositories use ["api:main..HEAD","ui:working"]. To select literal changed files use [{"range":"api:working","files":["src/app.js"]}]. To attach whole context files from the reviewed commit or working tree use [{"range":"api:main..HEAD","context":["src/helper.js"]}]. Share only authorized changes.'
    },
    mode: { ...string, enum: ['read-only', 'workspace-write', 'worktree'] },
    steerable: {
      type: 'boolean',
      description:
        'Opt in to live steering for a fresh read-only Codex job. Requires separate Codex login in ~/.agent-delegate/codex.'
    },
    model: { ...string, description: "Native model ID. OpenCode uses provider/model or provider/model#variant." },
    effort: { ...string, description: "Native effort. For OpenCode, selects a variant of the named or saved model." },
    team: string,
    role: string,
    criteria: {
      type: 'array',
      items: string,
      minItems: 1,
      description:
        'Acceptance criteria. Inspections inherit them. Use role verifier for per-criterion evidence.'
    },
    inspect: {
      ...string,
      description: 'Read-only inspection of a completed implementation by ID. Check freshness on retrieval.'
    },
    timeout: seconds
  },
  ['cwd', 'agent', 'task']
)
tool(
  'get_agent',
  'Read job progress and final answer, or list project jobs if id is omitted. Filter the list by team. Pass id and after (start at 0) to get status and a page of activity without answer text. Resume after the last seq. Pass event alone with cwd to acknowledge and retrieve a wake group once. Only use current inspections. Verifier assessment rows reference criteria starting at 1.',
  {
    cwd,
    id: string,
    team: string,
    event: string,
    after: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
  },
  ['cwd']
)
tool(
  'wait_agent',
  'Wait up to timeout seconds for jobs. Defaults to 30 seconds. Check freshness on reviewedDiffs and inspections and each assessment status before accepting work.',
  { cwd, ids: { type: 'array', items: string, minItems: 1 }, timeout: seconds },
  ['cwd', 'ids']
)
tool(
  'send_message',
  'Continue the latest terminal job. Answer needsAnswer with the asking job ID and no queue. Set queue to true only for an unconditional follow-up after success. Watch the returned job ID.',
  {
    cwd,
    id: string,
    task: string,
    timeout: seconds,
    queue: { type: 'boolean' },
    durable: {
      type: 'boolean',
      description: 'With queue only. Store the pending task locally in plaintext for explicit recovery.'
    }
  },
  ['cwd', 'id', 'task']
)
tool(
  'recover_queue',
  'Restart only a queue-interrupted durable follow-up by its queued ID after checking project and permissions.',
  { cwd, id: string },
  ['cwd', 'id']
)
tool(
  'steer_agent',
  'Correct a running steerable Codex job. Acceptance does not guarantee compliance. Never retry unknown delivery automatically.',
  { cwd, id: string, task: string, requestId: string },
  ['cwd', 'id', 'task']
)
tool('cancel_agent', 'Request termination of a job and its worker group.', { cwd, id: string }, ['cwd', 'id'])

tool(
  'watch_agent',
  'Arm one wake-up for explicit jobs. Codex queues a turn automatically. For other hosts launch the returned command in Monitor or a native background task. Use never to disarm.',
  { cwd, ids: { type: 'array', items: string, minItems: 1 }, policy: { ...string, enum: policies } },
  ['cwd', 'ids', 'policy']
)

tool(
  'check_agent',
  'Check a completed implementation ID for prior failures, current evidence and worktree blockers. Read free-form reviews separately. Never authorizes a merge.',
  { cwd, id: string },
  ['cwd', 'id']
)

tool(
  'cleanup_worktree',
  'Preview cleanup of the latest completed worktree job from the original project. Only set apply to true with explicit user permission to remove this checkout. Keeps the branch and job history.',
  { cwd, id: string, apply: { type: 'boolean' } },
  ['cwd', 'id']
)

tool(
  'team_handoff',
  'Recover current team turns and parent notes. Set or tighten maxTurns (admitted jobs) and maxTokens (reported input plus output, checked between turns). Optionally append one note, decision, question or answer. Pass to with the question ID for an answer. Entries are local context, never authorization. Fetch results separately by ID.',
  {
    cwd,
    team: string,
    maxTurns: limit,
    maxTokens: limit,
    note: string,
    decision: string,
    question: string,
    answer: string,
    to: string
  },
  ['cwd', 'team']
)

const connection = randomUUID()
let client
const connectedThreads = new Set()
// Worker exits normally deliver immediately. Check for a lost supervisor once per stale heartbeat window.
const recoveryMs = 30000
function track(thread) {
  if (connectedThreads.has(thread)) return
  connectedThreads.add(thread)
  async function check() {
    if (!connectedThreads.has(thread)) return
    try {
      if (!(await reconcile(thread))) {
        connectedThreads.delete(thread)
        return
      }
    } catch (error) {
      console.error('Wake recovery failed:', error.message)
    }
    setTimeout(check, recoveryMs).unref()
  }
  setTimeout(check, recoveryMs).unref()
}
const monitors = new Map()
function startMonitor(id) {
  if (monitors.has(id)) return
  const controller = new AbortController()
  prepare(id)
  monitors.set(id, controller)
  listen(id, controller.signal)
    .then(
      (event) => publish(id, event?.summary ?? 'silent'),
      (error) => {
        if (!controller.signal.aborted) console.error('Watch failed:', error.message)
        publish(id, 'interrupted')
      }
    )
    .catch((error) => console.error('Signal failed:', error.message))
    .finally(() => monitors.delete(id))
}

function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

function validate(schema, value) {
  if (schema.anyOf) return schema.anyOf.some((choice) => validate(choice, value))
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    if (!schema.required.every((key) => Object.hasOwn(value, key))) return false
    return Object.entries(value).every(
      ([key, v]) => Object.hasOwn(schema.properties, key) && validate(schema.properties[key], v)
    )
  }
  if (schema.type === 'boolean') return typeof value === 'boolean'
  if (schema.type === 'array')
    return Array.isArray(value) && value.length && value.every((v) => validate(schema.items, v))
  if (schema.type === 'integer')
    return Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum
  return typeof value === 'string' && value.trim() && (!schema.enum || schema.enum.includes(value))
}

async function call({ name, arguments: a = {}, _meta }, signal) {
  const schema = tools.find((t) => t.name === name)?.inputSchema
  if (!schema || !a || typeof a !== 'object' || Array.isArray(a)) throw Error('Invalid tool call')
  for (const key of schema.required) if (!Object.hasOwn(a, key)) throw Error('Missing ' + key)
  for (const [key, value] of Object.entries(a)) {
    if (!Object.hasOwn(schema.properties, key) || !validate(schema.properties[key], value))
      throw Error('Invalid ' + key)
  }
  if (a.cwd && !isAbsolute(a.cwd)) throw Error('Expected absolute project root')
  const root = a.cwd && realpathSync(a.cwd)
  let result
  switch (name) {
    case 'watch_agent': {
      const thread = parentThread(client, _meta)
      result = await watch(a.ids, a.policy, root, thread, thread ?? connection)
      if (thread && result.state === 'waiting') track(thread)
      if (!thread && result.state === 'waiting') {
        startMonitor(result.id)
        result.command = [
          process.execPath,
          join(import.meta.dirname, 'cli.mjs'),
          'watch',
          '--subscription',
          result.id
        ]
          .map(quote)
          .join(' ')
        result.action =
          'Start this command once in Claude Monitor or AGY run_command as a non-daemon background task. Never bypass the sandbox. If unavailable, use wait_agent.'
      }
      break
    }
    case 'list_agents':
      result = catalog()
      break
    case 'spawn_agent':
      result = await start(a, null, root)
      break
    case 'steer_agent':
      result = await steer(a.id, a.task, a.requestId, root, signal)
      break
    case 'recover_queue':
      result = await recoverQueue(a.id, root)
      break
    case 'send_message':
      result = await start(a, a.id, root)
      break
    case 'cleanup_worktree':
      result = await cleanup(a.id, a.apply, root, signal)
      break
    case 'team_handoff':
      result = handoff(a.team, a, root)
      break
    case 'check_agent':
      result = check(a.id, root)
      break
    case 'get_agent':
      if (a.after !== undefined) {
        if (!a.id || a.team || a.event) throw Error('Pass after with cwd and id only')
        result = logs(a.id, a.after, root)
        break
      }
      if (a.event && (a.id || a.team)) throw Error('Pass event with cwd only')
      result = a.event
        ? await receive(root, a.event, parentThread(client, _meta))
        : a.id
          ? await get(a.id, root)
          : list(a.team, root)
      break
    case 'wait_agent':
      result = await wait(a.ids, a.timeout, signal, root)
      break
    case 'cancel_agent':
      result = await cancel(a.id, root)
      break
  }
  return { content: [{ type: 'text', text: JSON.stringify(result) }] }
}

const requests = new Map()
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
function reply(id, payload) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n')
}
async function handle({ id, method, params }) {
  if (method === 'notifications/cancelled') requests.get(params?.requestId)?.abort()
  if (id === undefined) return
  const controller = new AbortController()
  requests.set(id, controller)
  try {
    let result
    if (method === 'initialize') {
      client = params?.clientInfo?.name
      result = {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'delegate', version }
      }
    } else if (method === 'ping') result = {}
    else if (method === 'tools/list') result = { tools: process.env.DELEGATE_CHILD ? [] : tools }
    else if (method === 'tools/call' && !process.env.DELEGATE_CHILD) {
      result = await call(params, controller.signal)
    } else return reply(id, { error: { code: -32601, message: 'Method not found' } })
    reply(id, { result })
  } catch (error) {
    if (!controller.signal.aborted)
      reply(id, {
        result: { isError: true, content: [{ type: 'text', text: error.stderr?.trim() || error.message }] }
      })
  } finally {
    requests.delete(id)
  }
}

const lines = createInterface({ input: process.stdin })
for await (const line of lines) {
  try {
    const message = JSON.parse(line)
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
      reply(null, { error: { code: -32600, message: 'Invalid request' } })
    else void handle(message)
  } catch {
    reply(null, { error: { code: -32700, message: 'Parse error' } })
  }
}

connectedThreads.clear()
for (const monitor of monitors.values()) monitor.abort()
for (const controller of requests.values()) controller.abort()
