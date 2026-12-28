import { createServer, createConnection } from 'node:net'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync, lstatSync, unlinkSync } from 'node:fs'

const home = join(homedir(), '.agent-delegate')
const uncertain = 'Delivery unknown. Check the job before sending anything else.'

function socketPath(id) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('Invalid steering job ID')
  return join(home, id + '.sock')
}

export function removeOrphanSocket(id) {
  const path = socketPath(id)
  try {
    if (lstatSync(path).isSocket()) unlinkSync(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export function steeringHome() {
  const dir = join(home, 'codex')
  for (const path of [home, dir]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    const info = lstatSync(path)
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077))
      throw Error('Steering requires a private directory owned by you (mode 700): ' + path)
  }
  if (lstatSync(join(dir, 'config.toml'), { throwIfNoEntry: false }))
    throw Error('Steering requires a config-free Delegate Codex home')
  const auth = lstatSync(join(dir, 'auth.json'), { throwIfNoEntry: false })
  if (auth && (!auth.isFile() || auth.nlink !== 1 || auth.uid !== process.getuid()))
    throw Error('Steering requires a dedicated auth.json owned by you without links')
  return dir
}

export async function sendCorrection(job, task, requestId = randomUUID(), signal) {
  if (!job.steerable || job.status !== 'running' || job.event === 'supervisor-lost')
    throw Error('Expected a running steerable Codex job')
  if (!task?.trim() || !requestId?.trim()) throw Error('Expected a correction and request ID')
  signal?.throwIfAborted()
  const socket = createConnection({ path: socketPath(job.id), signal })
  let sent = false
  try {
    socket.once('connect', () => {
      sent = true
      socket.end(JSON.stringify({ task, requestId }))
    })
    let reply = ''
    for await (const data of socket.setEncoding('utf8')) reply += data
    const receipt = JSON.parse(reply)
    if (receipt.requestId !== requestId) throw Error(uncertain)
    return { id: job.id, ...receipt }
  } catch (error) {
    if (sent) throw Error(uncertain, { cause: error })
    throw Error('No active steering connection. Check job status. ' + error.message)
  } finally {
    socket.destroy()
  }
}

// One app-server, one thread and one turn per supervisor. Only the supervisor writes to stdin.
export function steeringSession(job, input, stdin, emit, stop, active) {
  let sequence = 0,
    threadId,
    turnId,
    usage,
    finished = false
  const replies = new Map()
  const receipts = new Map()
  const clients = new Set()
  const write = (message) => stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  function call(method, params, receive) {
    const id = ++sequence
    replies.set(id, receive)
    write({ id, method, params })
  }
  const prompt = (text) => [{ type: 'text', text }]
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    socket.on('error', () => socket.destroy())
    let message = ''
    socket.setEncoding('utf8').on('data', (chunk) => {
      message += chunk
    })
    socket.once('end', () => {
      let request
      try {
        request = JSON.parse(message)
      } catch {
        return socket.destroy()
      }
      const { task, requestId } = request ?? {}
      if (typeof task !== 'string' || !task.trim() || typeof requestId !== 'string' || !requestId.trim())
        return socket.destroy()
      try {
        const reply = (status) => socket.end(JSON.stringify({ requestId, status, turnId }))
        if (finished || !turnId || !active()) return reply('rejected')
        const prior = receipts.get(requestId)
        if (prior) return reply(prior.task === task ? prior.status : 'rejected')
        const receipt = { task, status: 'unknown' }
        receipts.set(requestId, receipt)
        call('turn/steer', { threadId, expectedTurnId: turnId, input: prompt(task) }, (result, error) => {
          receipt.status = error ? 'rejected' : result?.turnId === turnId ? 'accepted' : 'unknown'
          reply(receipt.status)
        })
      } catch (error) {
        socket.destroy()
        stop(error)
      }
    })
  })
  server.on('error', stop)

  function start() {
    call('initialize', { clientInfo: { name: 'agent_delegate', version: '1' } }, () => {
      write({ method: 'initialized' })
      call('account/read', {}, ({ account, requiresOpenaiAuth }) => {
        if (requiresOpenaiAuth && !account)
          throw Error('Sign in for steering with delegate steering-login')
        startThread()
      })
    })
  }

  function startThread() {
    call(
      'thread/start',
      {
        cwd: job.cwd,
        model: job.model,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        approvalsReviewer: 'user'
      },
      (result) => {
        if (
          result.sandbox?.type !== 'readOnly' ||
          result.sandbox.networkAccess ||
          result.approvalPolicy !== 'never' ||
          result.approvalsReviewer !== 'user'
        )
          throw Error('Codex did not confirm the requested read-only policy')
        threadId = result.thread.id
        if (!threadId) throw Error('Missing Codex thread ID')
        call('mcpServerStatus/list', {}, openSocket)
      }
    )
  }

  function openSocket({ data, nextCursor }) {
    if (data.length || nextCursor) throw Error('Unexpected MCP servers in steering session')
    const path = socketPath(job.id)
    // Darwin sockaddr_un.sun_path holds 104 bytes including the terminator.
    const pathBytes = 104
    if (Buffer.byteLength(path) >= pathBytes) throw Error('Delegate steering socket path is too long')
    server.listen(path, () => {
      try {
        if (finished || !active()) throw Error('Worker no longer active')
        call('turn/start', { threadId, input: prompt(input), effort: job.effort }, ({ turn }) => {
          turnId = turn.id
          if (!turnId) throw Error('Missing Codex turn ID')
          emit({ type: 'thread.started', thread_id: threadId })
          emit({ type: 'steering.ready' })
        })
      } catch (error) {
        stop(error)
      }
    })
  }

  function receive({ id, method, params, result, error }) {
    if (finished) return
    if (id !== undefined) {
      if (method) return write({ id, error: { code: -32601, message: 'Unsupported worker request' } })
      const callback = replies.get(id)
      replies.delete(id)
      if (!callback) throw Error('Unexpected Codex response')
      if (error && !turnId) throw Error(error.message || 'Codex request failed')
      callback(result, error)
      return
    }
    if (!turnId || params?.threadId !== threadId) return
    if (method === 'turn/completed' && params.turn.id === turnId) {
      finished = true
      server.close()
      if (params.turn.status !== 'completed') throw Error(params.turn.error?.message || 'Codex turn failed')
      emit({ type: 'turn.completed', usage })
      stdin.end()
      return
    }
    if (params.turnId !== turnId) return
    if (method === 'thread/tokenUsage/updated') {
      const total = params.tokenUsage.total
      usage = { input_tokens: total.inputTokens, output_tokens: total.outputTokens }
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item
      const type = item.type.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())
      emit({
        type: method.replace('/', '.'),
        item: { ...item, type, exit_code: item.exitCode, aggregated_output: item.aggregatedOutput }
      })
    }
  }

  function close() {
    finished = true
    server.close()
    for (const socket of clients) socket.destroy()
  }
  return { start, receive, close }
}
