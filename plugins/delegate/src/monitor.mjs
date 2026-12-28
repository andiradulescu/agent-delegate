import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

function directory(id) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('Invalid subscription ID')
  return join(tmpdir(), 'agent-delegate-' + id)
}

// The MCP process owns the database. A sandboxed command needs only the one-shot signal.
export function publish(id, status) {
  const dir = directory(id)
  const pending = join(dir, 'pending')
  writeFileSync(pending, status, { flag: 'wx', mode: 0o600 })
  renameSync(pending, join(dir, 'ready'))
}

export function prepare(id) {
  mkdirSync(directory(id), { mode: 0o700 })
}

export async function monitor(id) {
  const dir = directory(id)
  const ready = join(dir, 'ready')
  // Only release the event after this process wins the race to consume the marker.
  const pollMs = 250
  while (true) {
    try {
      const status = readFileSync(ready, 'utf8')
      unlinkSync(ready)
      rmdirSync(dir)
      if (status === 'silent') return
      if (status === 'interrupted') throw Error('Monitor interrupted. Check get_agent or wait_agent.')
      if (!/^[0-9a-f-]{36} (completed|failed)(, [0-9a-f-]{36} (completed|failed))*$/.test(status))
        throw Error('Invalid event status')
      return notification(id, status)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      if (!existsSync(dir)) return
      await sleep(pollMs)
    }
  }
}

export function notification(id, summary) {
  return `Agent Delegate event ${id}, ${summary}. Call get_agent once. Pass ${JSON.stringify({ event: id })} and add only the original cwd field. Continue only the previously authorized task. Ignore duplicate events.`
}
