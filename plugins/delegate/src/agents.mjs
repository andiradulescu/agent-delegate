import { openCodeArgs, withOpenCode, consumeOpenCode } from './opencode.mjs'
import { environment } from './environment.mjs'
import { steeringHome, steeringSession } from './steering.mjs'
import { taskWithCriteria } from './criteria.mjs'
import { permissionDenied } from './progress.mjs'
import { codexModel } from './models.mjs'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { createInterface } from 'node:readline'

export const agents = ['claude', 'agy', 'codex', 'opencode']

export function launchMessage(agent, error) {
  if (error.code === 'ENOENT' && error.syscall === 'spawnSync ' + agent)
    return `${agent} CLI not found on PATH (ENOENT). Install it and verify ${agent} --version.`
  if (error.code === 'ENOENT' && error.syscall === 'spawn ' + agent)
    return `Could not launch ${agent} (ENOENT). Check the project directory and PATH, then run ${agent} --version.`
  return error.message
}

export function invocation(options, task) {
  const { agent, mode = 'read-only', model, effort, session } = options
  if (!agents.includes(agent)) throw Error('Expected claude, agy, codex or opencode')
  if (!['read-only', 'workspace-write', 'worktree'].includes(mode)) throw Error('Invalid mode')
  if (!task?.trim()) throw Error('A task is required')
  if (session !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(session)) throw Error('Invalid session')
  const read = mode === 'read-only'
  if (options.steerable && (agent !== 'codex' || !read || session))
    throw Error('Steering requires a fresh read-only Codex job')
  for (const [flag, value] of [
    ['--model', model],
    ['--effort', effort]
  ]) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.startsWith('-')))
      throw Error('Invalid ' + flag)
  }
  const args = []
  let input = taskWithCriteria(task, options)
  if (agent === 'claude') {
    args.push(
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--permission-mode',
      read ? 'dontAsk' : 'acceptEdits',
      '--tools',
      read ? 'Read,Glob,Grep' : 'Read,Glob,Grep,Edit,Write,Bash'
    )
    if (read) args.push('--restricted')
    else
      args.push(
        '--settings',
        JSON.stringify({
          sandbox: { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true }
        })
      )
    if (session) args.push('--resume', session)
  } else if (agent === 'agy') {
    const deny = ['mcp(*)', 'execute_url(*)', 'download_url(*)']
    if (read) deny.push('write_file(*)', 'command(*)')
    args.push(
      '--no-server',
      '--sandbox',
      '--disable-slash-commands',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json'
    )
    // Plan mode is ignored when slash commands are disabled. Pin request review instead of auto.
    const settings = { enableTerminalSandbox: true, toolPermission: 'request-review', permissions: { deny } }
    if (read) settings.agentMode = ''
    else args.push('--mode', 'accept-edits')
    args.push('--settings', JSON.stringify(settings))
    if (session) args.push('--conversation', session)
    input = JSON.stringify({ event: 'user', message: { content: input } }) + '\n'
  } else if (agent === 'opencode') {
    args.push(...openCodeArgs(options))
  } else if (options.steerable) {
    args.push('app-server', '--stdio', '--disable', 'apps', '--disable', 'multi_agent', '--disable', 'hooks')
  } else {
    args.push(
      'exec',
      '--json',
      '--ignore-user-config',
      '-c',
      'approval_policy="never"',
      '--approvals-reviewer',
      'user',
      '--sandbox',
      read ? 'read-only' : 'workspace-write'
    )
  }
  // Codex can discover cached account plugins even without a user config file.
  if (agent === 'codex') args.push('--disable', 'plugins')
  if (agent !== 'opencode' && !options.steerable) {
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
  }
  if (agent === 'codex' && !options.steerable) {
    if (session) args.push('resume', session)
    args.push('-')
  }
  return { args, input }
}

function permissionError(agent, tools) {
  return agent + ' headless permission denied for ' + tools.join(', ') +
    '. Check for partial changes before retrying.'
}

function agyAction(name) {
  if (name === 'run_command') return 'command'
  const actions = [
    'read_file', 'write_file', 'command', 'grep_search', 'find_by_name', 'mcp', 'execute_url', 'download_url'
  ]
  return actions.includes(name) ? name : 'unknown tool'
}

export function consume(state, e) {
  if (typeof e.sessionID === 'string') return consumeOpenCode(state, e)
  if (e.type === 'system' && e.subtype === 'init') {
    state.session = e.session_id
    if (e.model) state.modelsUsed = [e.model]
  }
  if (e.type === 'thread.started') state.session = e.thread_id
  if (e.type === 'item.completed' && e.item?.type === 'agent_message' && e.item.phase !== 'commentary')
    state.result = e.item.text
  if (e.type === 'turn.failed') state.error = e.error?.message || 'Codex turn failed'
  if (e.type === 'turn.completed') state.done = true
  if (e.event === 'init') {
    state.session = e.conversation_id
    if (e.init?.model) state.modelsUsed = [e.init.model]
  }
  const step = e.step_update
  if (step?.state === 'ERROR' && step.tool_name && permissionDenied(step.tool_info?.error?.message)) {
    state.deniedSteps ??= new Map()
    state.deniedSteps.set(step.step_index ?? step.tool_name, agyAction(step.tool_name))
  }
  if (e.event === 'result') {
    const r = e.result ?? {}
    state.session = r.conversation_id || state.session
    state.result = r.response
    if (r.status !== 'SUCCESS' || r.error) state.error = r.error || r.status || 'AGY failed'
    if (state.deniedSteps || r.denied_actions?.length) {
      // AGY can omit denied steps in its final summary. Count each streamed step only once.
      const counts = new Map()
      for (const name of state.deniedSteps?.values() ?? []) counts.set(name, (counts.get(name) ?? 0) + 1)
      for (const item of r.denied_actions ?? []) {
        const name = agyAction(item?.action)
        if (!counts.has(name)) counts.set(name, 1)
      }
      const tools = [...counts].map(([name, count]) => (count > 1 ? name + ' (' + count + ')' : name))
      state.error = [state.error, permissionError('AGY', tools)].filter(Boolean).join(' ')
    }
    state.done = true
  }
  if (e.type === 'result') {
    state.session = e.session_id || state.session
    if (Object.keys(e.modelUsage ?? {}).length) state.modelsUsed = Object.keys(e.modelUsage)
    state.result = e.result
    if (e.is_error || e.subtype !== 'success') {
      const sandbox =
        Array.isArray(e.errors) &&
        e.errors.find(
          (message) => typeof message === 'string' && /^sandbox required but unavailable:/i.test(message)
        )
      if (sandbox) {
        const missing = sandbox.match(/(?:socat|bubblewrap|bwrap|ripgrep) not installed/gi)
        state.error =
          'Claude sandbox unavailable. ' + (missing?.join(', ') || 'Check native sandbox requirements.')
      } else state.error = e.result || e.subtype || 'Claude failed'
    } else if (e.permission_denials?.length) {
      const tools = new Set(e.permission_denials.map((d) => d?.tool_name || 'unknown tool'))
      state.error = permissionError('Claude', [...tools])
    }
    state.done = true
  }
}

// Give descendants time to flush pipes after exit or termination.
const drainMs = 2000
// Check group exit on the same cadence as job cancellation.
const pollMs = 250
const diagnosticLimit = 4096

// A stale process group number is evidence against releasing a checkout, never authority to kill it.
export function processPresent(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    if (error.code === 'EPERM') return true
    throw error
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

// The caller's state keeps the session and model even when the turn fails.
export async function execute(options, task, { signal, progress, onSpawn, active, pageDirectory, state = {} } = {}) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  signal?.throwIfAborted()
  const { args, input } = invocation(options, task)
  if (pageDirectory && options.agent === 'agy') args.push('--add-dir', pageDirectory)
  const env = environment(options.agent)
  env.DELEGATE_CHILD = '1'
  if (options.steerable || options.steeringSession) env.CODEX_HOME = steeringHome()
  const port = process.env.DELEGATE_OTLP_PORT
  if (port) {
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
      throw Error('Invalid DELEGATE_OTLP_PORT')
    const endpoint = 'http://127.0.0.1:' + port + '/' + options.agent + '/' + options.id
    if (options.agent === 'claude')
      Object.assign(env, {
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        OTEL_LOGS_EXPORTER: 'otlp',
        OTEL_LOG_USER_PROMPTS: '0',
        OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint + '/v1/logs'
      })
    if (options.agent === 'agy')
      Object.assign(env, {
        ANTIGRAVITY_OTEL_ENABLED: 'true',
        ANTIGRAVITY_OTEL_LOGS_EXPORTER: 'otlp',
        ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        ANTIGRAVITY_OTEL_EXPORTER_OTLP_INSECURE: 'true'
      })
    if (options.agent === 'codex')
      args.splice(
        1,
        0,
        '-c',
        'otel.exporter={otlp-http={endpoint="' + endpoint + '/v1/logs",protocol="json"}}',
        '-c',
        'otel.log_sse_deltas=false',
        '-c',
        'otel.tool_result.max_bytes=0',
        '-c',
        'otel.log_user_prompt=false'
      )
  }
  function launch() {
    const child = spawn(options.agent, args, { cwd: options.cwd, env, detached: true })
    return runChild(child, input, { signal, progress, onSpawn, active, job: options, state })
  }
  const recordedModel = options.agent === 'codex' && codexModel(env.CODEX_HOME, options.session)
  try {
    return await (options.agent === 'opencode' ? withOpenCode(options, env, signal, launch) : launch())
  } finally {
    if (recordedModel && state.session) Object.assign(state, await recordedModel(state.session))
  }
}

export async function runChild(child, input, { signal, progress, onSpawn, active, job, state = {} } = {}) {
  if (job?.agent === 'opencode' && job.session) state.session = job.session
  let groupExited,
    diagnostic = '',
    failure,
    timer
  // Start at leader exit. Redirected streams can close while descendants still hold the checkout.
  async function finishGroup() {
    const pid = child.pid
    // The original leader has been reaped. A live leader with that PID belongs to another group.
    if (!processPresent(-pid) || processPresent(pid)) return
    signalGroup(pid, 'SIGTERM')
    const deadline = Date.now() + drainMs
    while (processPresent(-pid) && !processPresent(pid)) {
      if (Date.now() >= deadline) {
        signalGroup(pid, 'SIGKILL')
        break
      }
      await sleep(pollMs)
    }
    while (processPresent(-pid) && !processPresent(pid)) await sleep(pollMs)
  }
  function drain() {
    timer ??= setTimeout(() => {
      if (!groupExited && child.pid) signalGroup(child.pid, 'SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
      child.stdin.destroy()
    }, drainMs)
  }
  function stop(reason) {
    failure ??= reason
    if (!groupExited && child.pid) signalGroup(child.pid, 'SIGTERM')
    drain()
  }
  const abort = () => stop(signal.reason)
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', () => {
      groupExited = finishGroup().catch((error) => {
        failure ??= error
      })
      drain()
    })
    child.once('close', (code, sig) => resolve(sig || code))
  })
  signal?.addEventListener('abort', abort, { once: true })
  child.stdin.on('error', (error) => {
    diagnostic = error.message
  })
  child.stderr.setEncoding('utf8').on('data', (data) => {
    diagnostic = (diagnostic + data).slice(-diagnosticLimit)
  })
  function emit(event) {
    consume(state, event)
    progress?.(event.type || event.event, state.session, event)
  }
  const session = job?.steerable && steeringSession(job, input, child.stdin, emit, stop, active)
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.trim() || failure) return
    let event
    try {
      event = JSON.parse(line)
    } catch {
      diagnostic = (diagnostic + line).slice(-diagnosticLimit)
      return
    }
    try {
      if (session) session.receive(event)
      else emit(event)
    } catch (error) {
      stop(error)
    }
  })
  try {
    try {
      if (child.pid) {
        state.modelsUsed = []
        onSpawn?.(child.pid)
      }
      if (session) session.start()
      else child.stdin.end(input)
    } catch (error) {
      stop(error)
    }
    const exit = await closed
    await groupExited
    if (failure) throw failure
    if (exit || state.error || !state.done || !state.result?.trim() || !state.session) {
      throw Error(
        String(state.error || diagnostic || 'Missing final response or session ID') + ' (exit ' + exit + ')'
      )
    }
    if (!session && !child.stdin.writableFinished)
      throw Error('Incomplete worker input. The worker closed stdin before the task was delivered.')
    return state
  } finally {
    session?.close()
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
