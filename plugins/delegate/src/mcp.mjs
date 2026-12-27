#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { start, wait, get, list, catalog, cancel } from './jobs.mjs'
import { agents } from './agents.mjs'

const version = '0.3.0'
const string = { type: 'string', minLength: 1 }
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

tool('list_agents', 'Check installed local coding CLIs and versions.')
tool(
  'spawn_agent',
  'Start a background worker. Default read-only. Only use write modes with explicit user authorization.',
  {
    cwd,
    agent: { ...string, enum: agents },
    task: string,
    mode: { ...string, enum: ['read-only', 'workspace-write', 'worktree'] },
    model: string,
    effort: string,
    team: string,
    role: string,
    inspect: { ...string, description: 'Read-only inspection of a finished worktree job by ID' },
    timeout: seconds
  },
  ['cwd', 'agent', 'task']
)
tool(
  'get_agent',
  'Read job progress and final answer, or list project jobs if id is omitted. Filter the list by team.',
  { cwd, id: string, team: string },
  ['cwd']
)
tool(
  'wait_agent',
  'Wait up to timeout seconds for jobs. Defaults to 30 seconds.',
  { cwd, ids: { type: 'array', items: string, minItems: 1 }, timeout: seconds },
  ['cwd', 'ids']
)
tool(
  'send_message',
  'Continue the latest terminal job with a native session ID. Returns a new job ID.',
  { cwd, id: string, task: string, timeout: seconds },
  ['cwd', 'id', 'task']
)
tool('cancel_agent', 'Request termination of a job and its worker group.', { cwd, id: string }, ['cwd', 'id'])

function validate(schema, value) {
  if (schema.type === 'array')
    return Array.isArray(value) && value.length && value.every((v) => validate(schema.items, v))
  if (schema.type === 'integer')
    return Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum
  return typeof value === 'string' && value.trim() && (!schema.enum || schema.enum.includes(value))
}

async function call({ name, arguments: a = {} }, signal) {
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
    case 'list_agents':
      result = catalog()
      break
    case 'spawn_agent':
      result = await start(a, null, root)
      break
    case 'send_message':
      result = await start(a, a.id, root)
      break
    case 'get_agent':
      result = a.id ? get(a.id, root) : list(a.team, root)
      break
    case 'wait_agent':
      result = await wait(a.ids, a.timeout, signal, root)
      break
    case 'cancel_agent':
      result = cancel(a.id, root)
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

for (const controller of requests.values()) controller.abort()
