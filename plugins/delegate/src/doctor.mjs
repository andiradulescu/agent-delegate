import { environment } from './environment.mjs'
import { spawnSync } from 'node:child_process'
import { agents, invocation, launchMessage } from './agents.mjs'
import { savedDefaults } from './defaults.mjs'

// Bound local CLI diagnostics even if a credential helper cannot respond.
const timeout = 5000
function probe(agent, ...args) {
  const { HOME, PATH } = process.env
  const env = agent === 'security' ? { HOME, PATH } : environment(agent)
  return spawnSync(agent, args, { env, encoding: 'utf8', timeout, killSignal: 'SIGKILL' })
}

function installation(agent) {
  const result = probe(agent, '--version')
  return {
    agent,
    available: result.status === 0,
    version: result.stdout?.trim(),
    error: result.error && launchMessage(agent, result.error)
  }
}

export function catalog() {
  let saved = {},
    defaultsError
  try {
    saved = savedDefaults()
  } catch (error) {
    defaultsError = error.message
  }
  return agents.map((agent) => ({
    ...installation(agent),
    defaults: saved[agent],
    defaultsError,
    readOnly: {
      read: true,
      search: true,
      shell: agent === 'codex',
      gitReview: agent === 'codex' ? undefined :
        'Cannot run Git. Pass diffs to spawn_agent for commit reviews. For the last commit use ["HEAD~1..HEAD"]. For one review across repositories use one job with ["api:HEAD~1..HEAD","web:HEAD~1..HEAD"].'
    }
  }))
}

function authentication(agent) {
  // OpenCode can run anonymous models and has no single login covering its providers.
  if (agent === 'opencode') return 'provider-specific'
  if (agent === 'agy') {
    const help = probe(agent, 'login', '--help')
    if (help.status !== 0 || !(help.stdout + help.stderr).includes('--status')) return 'unverified'
    const result = probe(agent, 'login', '--status')
    if (result.status === 0) return 'signed-in'
    if (result.status === 1 && /not (logged|signed) in/i.test(result.stdout + result.stderr))
      return 'signed-out'
  }
  if (agent === 'codex') {
    const result = probe(agent, 'login', 'status')
    if (result.status === 0) return 'signed-in'
    if (/not logged in/i.test(result.stdout + result.stderr)) return 'signed-out'
  }
  if (agent === 'claude') {
    const result = probe(agent, 'auth', 'status', '--json')
    try {
      const data = JSON.parse(result.stdout)
      if (data?.loggedIn === false) return 'signed-out'
      if (data?.loggedIn === true && result.status === 0) return 'signed-in'
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return 'unverified'
    }
  }
  return 'unverified'
}

export function diagnose(agent) {
  const row = { ...installation(agent), authentication: 'unverified', capabilities: 'unverified' }
  if (!row.available) return row
  row.authentication = authentication(agent)
  if (row.authentication === 'signed-out' && (agent === 'claude' || agent === 'agy') &&
      process.platform === 'darwin' && process.env.SSH_CONNECTION) {
    const result = probe('security', 'show-keychain-info')
    if (result.status > 0 && (result.stdout + result.stderr).includes('User interaction is not allowed')) {
      row.authentication = 'unverified'
      row.authenticationNote =
        'Cannot check login over SSH while the macOS login keychain is locked. ' +
        'Check from a desktop session. Jobs started from this SSH session may fail to sign in.'
    }
  }
  const command = agent === 'codex' ? ['exec'] : agent === 'opencode' ? ['run'] : []
  const help = probe(agent, ...command, '--help')
  if (help.status === 0) {
    const flags = new Set(
      ['read-only', 'workspace-write'].flatMap((mode) =>
        invocation({ agent, mode }, 'check').args.filter((a) => a.startsWith('--'))
      )
    )
    if (agent === 'opencode') {
      flags.add('--session')
      flags.add('--model')
    }
    const advertised = new Set((help.stdout + help.stderr).match(/--[a-z][a-z-]*/g))
    row.missingFlags = [...flags].filter((flag) => !advertised.has(flag))
    row.capabilities = row.missingFlags.length ? 'missing-flags' : 'flags-present'
  }
  return row
}

export function ready(row) {
  const login = row.agent === 'opencode' ? 'provider-specific' : 'signed-in'
  return row.authentication === login && row.capabilities === 'flags-present'
}
