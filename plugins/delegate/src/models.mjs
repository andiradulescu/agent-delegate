import { createReadStream, globSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// Codex omits the model from its JSON events. Its session file records one turn_context per turn.
export async function codexModel(home, session, since) {
  const ran = { modelsUsed: [] }
  if (!/^[\w-]+$/.test(session)) return ran
  const root = join(home || join(homedir(), '.codex'), 'sessions')
  const [name] = globSync('*/*/*/rollout-*-' + session + '.jsonl', { cwd: root })
  if (!name) return ran
  try {
    for await (const line of createInterface({ input: createReadStream(join(root, name)) })) {
      if (!line.includes('"turn_context"')) continue
      const { type, timestamp, payload } = JSON.parse(line)
      // Earlier turns of a resumed session can have used another model.
      if (type !== 'turn_context' || !(Date.parse(timestamp) >= since) || typeof payload?.model !== 'string') continue
      if (!ran.modelsUsed.includes(payload.model)) ran.modelsUsed.push(payload.model)
      ran.effortUsed = typeof payload.effort === 'string' ? payload.effort : undefined
    }
  } catch {
    // The format belongs to Codex. A file that cannot be read leaves the model unknown and the answer valid.
    return { modelsUsed: [] }
  }
  return ran
}

export function describeModel({ model, effort, modelsUsed, effortUsed }) {
  if (!modelsUsed) return
  const requested = (value) => (value ? ' (requested ' + value + ')' : '')
  return [
    modelsUsed.length ? 'Ran ' + modelsUsed.join(', ') : 'Model unknown' + requested(model),
    effortUsed ? 'effort ' + effortUsed : 'effort not reported' + requested(effort)
  ].join(', ')
}
