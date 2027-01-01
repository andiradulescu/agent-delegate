import { execFile } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'

const run = promisify(execFile)
const agent = 'delegate-worker'
// The answer already exists. Do not hold it back for long to learn the model.
const modelQueryMs = 10000

export function openCodeArgs({ model, effort, session }) {
  const args = ['--standalone', 'run', '--format', 'json', '--agent', agent]
  if (session) args.push('--session', session)
  if (effort && !model) throw Error('OpenCode requires --model provider/model with --effort')
  if (model) {
    if (effort && (model.includes('#') || effort.includes('#')))
      throw Error('Specify one OpenCode variant using #variant or --effort')
    if (!/^[^/#]+\/[^#]+(?:#[^#]+)?$/.test(model)) throw Error('Expected OpenCode provider/model[#variant]')
    args.push('--model', effort ? model + '#' + effort : model)
  }
  return args
}

export function workerPermissions(mode, cwd) {
  const actions = ['read', 'glob', 'grep']
  const write = mode === 'workspace-write' || mode === 'worktree'
  if (write) actions.push('edit')
  const rules = [
    { action: '*', resource: '*', effect: 'deny' },
    ...actions.map((action) => ({ action, resource: '*', effect: 'allow' })),
    { action: 'read', resource: '*.env*', effect: 'deny' },
    { action: 'edit', resource: '/*', effect: 'deny' }
  ]
  if (write) {
    // OpenCode matches relative resources and absolute aliases together. The last matching rule wins.
    if (!cwd?.startsWith('/') || cwd === '/' || /[*?\\]/.test(cwd))
      throw Error('OpenCode cannot safely scope edits to this project path')
    rules.push(
      { action: 'edit', resource: '../*', effect: 'deny' },
      { action: 'edit', resource: cwd + '/*', effect: 'allow' }
    )
  }
  return rules
}

export function checkPermissions(agents, permissions) {
  const rules = agents.find((a) => a.id === agent && a.mode === 'primary')?.permissions ?? []
  const start = rules.findLastIndex((rule) => isDeepStrictEqual(rule, permissions[0]))
  const end = start + permissions.length
  if (
    start < 0 ||
    !isDeepStrictEqual(rules.slice(start, end), permissions) ||
    rules.slice(end).some((rule) => rule.effect !== 'deny')
  )
    throw Error('OpenCode did not confirm the requested worker permissions')
}

export function checkSession(data, session, cwd) {
  if (
    data?.id !== session ||
    data.agent !== agent ||
    data.location?.workspaceID ||
    !data.location?.directory ||
    realpathSync(data.location.directory) !== realpathSync(cwd) ||
    data.permissions?.some((rule) => rule.effect !== 'deny')
  )
    throw Error('OpenCode session does not match the worker, checkout or permissions')
}

// Use the native credential and session store, but never the interactive server or its plugin config.
export async function withOpenCode({ mode, cwd, session }, env, signal, launch) {
  const permissions = workerPermissions(mode, realpathSync(cwd))
  const config = mkdtempSync(join(tmpdir(), 'delegate-opencode-'))
  try {
    Object.assign(env, {
      OPENCODE_CONFIG_DIR: config,
      OPENCODE_CONFIG_PROJECT_DISABLE: 'true',
      OPENCODE_DISABLE_CLAUDE_CODE: 'true',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        share: 'disabled',
        agents: { [agent]: { mode: 'primary', permissions } }
      })
    })
    async function query(args, timeout) {
      const { stdout } = await run('opencode', ['--standalone', ...args], { cwd, env, signal, timeout })
      return JSON.parse(stdout)
    }
    const agents = await query(['debug', 'agents'])
    checkPermissions(agents, permissions)
    // run --session creates a missing session and follows an existing session's directory.
    if (session) {
      const { data } = await query(['api', 'session.get', '--param', 'sessionID=' + session])
      checkSession(data, session, cwd)
    }
    signal?.throwIfAborted()
    const state = await launch()
    try {
      const { data } = await query(['api', 'session.get', '--param', 'sessionID=' + state.session], modelQueryMs)
      if (data?.model?.id && data.model.providerID) {
        state.modelsUsed = [data.model.providerID + '/' + data.model.id]
        state.effortUsed = data.model.variant ?? undefined
      }
    } catch {
      // The answer is complete. Without this record the model stays unknown.
    }
    return state
  } finally {
    rmSync(config, { recursive: true, force: true })
  }
}

export function consumeOpenCode(state, { sessionID, type, part, error }) {
  if (sessionID) {
    if (state.session && state.session !== sessionID) throw Error('Unexpected OpenCode session')
    state.session = sessionID
  }
  if (type === 'error') state.error = error?.message || 'OpenCode failed'
  if (type === 'step_start') {
    state.done = false
    state.result = ''
  }
  if (type === 'text' && typeof part?.text === 'string') state.result = (state.result ?? '') + part.text
  if (
    type === 'tool_use' &&
    part?.state?.status === 'error' &&
    /permission denied|request was rejected/i.test(part.state.error)
  )
    state.error =
      'OpenCode headless permission denied for ' + part.tool + '. Check for partial changes before retrying.'
  if (type === 'step_finish') {
    state.done = part?.reason === 'stop'
    if (!state.done && part?.reason !== 'tool-calls')
      state.error = 'OpenCode stopped without a final answer (' + (part?.reason ?? 'unknown') + ')'
  }
}
