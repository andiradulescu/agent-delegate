import { createReadStream, globSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

function rolloutPath(home, session) {
  if (!/^[\w-]+$/.test(session)) return
  const cwd = join(home || join(homedir(), '.codex'), 'sessions')
  const [name] = globSync('*/*/*/rollout-*-' + session + '.jsonl', { cwd })
  return name && join(cwd, name)
}

// Codex omits the model from its JSON events but appends one turn_context per turn to its session file.
// Measure a resumed session before launch so that earlier turns are never read as this one.
// The format belongs to Codex. Any failure here leaves the model unknown and the answer valid.
export function codexModel(home, resumed) {
  let start = resumed ? undefined : 0
  try {
    const path = resumed && rolloutPath(home, resumed)
    if (path) start = statSync(path).size
  } catch {
    // Without a baseline an earlier turn could be mistaken for this one.
  }
  return async (session) => {
    const modelsUsed = []
    let effortUsed
    try {
      const path = start !== undefined && rolloutPath(home, session)
      if (!path || !statSync(path).isFile()) return { modelsUsed }
      for await (const line of createInterface({ input: createReadStream(path, { start }) })) {
        if (!line.includes('"turn_context"')) continue
        const { type, payload } = JSON.parse(line)
        if (type !== 'turn_context' || typeof payload?.model !== 'string') continue
        if (!modelsUsed.includes(payload.model)) modelsUsed.push(payload.model)
        effortUsed = typeof payload.effort === 'string' ? payload.effort : undefined
      }
    } catch {
      // Keep what was read before a truncated or unreadable record.
    }
    return { modelsUsed, effortUsed }
  }
}

export function describeModel({ model, effort, modelsUsed, effortUsed }) {
  if (!modelsUsed) return
  const requested = (value) => (value ? ' (requested ' + value + ')' : '')
  return [
    modelsUsed.length ? 'Ran ' + modelsUsed.join(', ') : 'Model unknown' + requested(model),
    effortUsed ? 'effort ' + effortUsed : 'effort not reported' + requested(effort)
  ].join(', ')
}
