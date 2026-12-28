import { agents, invocation } from '../plugins/delegate/src/agents.mjs'

export function probeModels(selected) {
  const models = {
    claude: process.env.PROBE_MODEL_CLAUDE || 'haiku',
    agy: process.env.PROBE_MODEL_AGY || 'gemini-helium-low',
    codex: process.env.PROBE_MODEL_CODEX || 'gpt-5.6-luna'
  }
  const model = process.env.PROBE_MODEL_OPENCODE?.trim()
  if (model) {
    invocation({ agent: 'opencode', model }, 'check')
    models.opencode = model
  } else if (selected === 'opencode') throw Error('Set PROBE_MODEL_OPENCODE to a provider/model before testing')
  return { models, participants: agents.filter((agent) => models[agent]) }
}
