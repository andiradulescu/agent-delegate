import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { agents, invocation } from './agents.mjs'

const home = join(homedir(), '.agent-delegate')
const path = join(home, 'defaults.json')

function validate(agent, { model, effort }) {
  if (agent === 'opencode' && model?.includes?.('#')) throw Error('Save the OpenCode variant with --effort')
  invocation({ agent, model, effort }, 'check')
}

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value)

export function savedDefaults() {
  let data
  try {
    data = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  try {
    const saved = JSON.parse(data)
    if (!isObject(saved)) throw Error('Expected an object')
    return saved
  } catch (error) {
    throw Error('Cannot use ' + path + '. ' + error.message, { cause: error })
  }
}

// An effort belongs to the model of its own level or to one chosen further down, never to a model named above it.
function choose(levels) {
  const end = levels.findIndex((level) => level.model !== undefined)
  const applicable = end < 0 ? levels : levels.slice(0, end + 1)
  return {
    model: levels[end]?.model,
    effort: applicable.find((level) => level.effort !== undefined)?.effort
  }
}

export function selectModel({ agent, model, effort, review }) {
  // A named model stops the search, so a damaged file cannot affect it.
  if (model !== undefined) return { model, effort }
  const saved = savedDefaults()[agent]
  if (saved === undefined) return { model, effort }
  try {
    const override = review && saved.review !== undefined ? saved.review : {}
    if (!isObject(saved) || !isObject(override)) throw Error('Expected settings')
    const chosen = choose([override, saved])
    validate(agent, chosen)
    return choose([{ effort }, chosen])
  } catch (error) {
    throw Error('Cannot use the saved default for ' + agent + ' in ' + path + '. ' + error.message, { cause: error })
  }
}

function usable(agent, entry, general = {}) {
  try {
    if (!isObject(entry)) return false
    validate(agent, choose([entry, general]))
    return true
  } catch {
    return false
  }
}

export function saveDefault(agent, { model, effort, review, clear }) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  if (!agents.includes(agent)) throw Error('Expected claude, agy, codex or opencode')
  if (clear ? model !== undefined || effort !== undefined : model === undefined && effort === undefined)
    throw Error('Pass either --model, --effort or --clear')
  const saved = savedDefaults()
  // Saving or clearing repairs a damaged entry.
  const entry = isObject(saved[agent]) ? saved[agent] : {}
  if (clear) {
    const { review: removed, ...general } = entry
    if (review && Object.keys(general).length) saved[agent] = general
    else delete saved[agent]
  } else {
    const general = review ? entry : { model, effort }
    const override = review ? { model, effort } : usable(agent, entry.review, entry) ? entry.review : undefined
    validate(agent, general)
    if (override) validate(agent, choose([override, general]))
    saved[agent] = { ...general, review: override }
  }
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const draft = path + '.' + randomUUID()
  writeFileSync(draft, JSON.stringify(saved, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(draft, path)
  return savedDefaults()
}

export function describeDefaults(saved) {
  const line = (label, { model, effort }) =>
    [label, model && 'model ' + model, effort && 'effort ' + effort].filter(Boolean).join('  ')
  function describe(agent, label, entry, general = {}) {
    if (!usable(agent, entry, general)) return label + '  invalid settings'
    return (entry.model || entry.effort) && line(label, entry)
  }
  return Object.entries(saved)
    .flatMap(([agent, entry]) => [
      describe(agent, agent, entry),
      entry?.review !== undefined && describe(agent, agent + ' reviews', entry.review, entry)
    ])
    .filter(Boolean)
    .join('\n')
}
