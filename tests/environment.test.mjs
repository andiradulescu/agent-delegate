import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { environment } from '../plugins/delegate/src/environment.mjs'

test('actual child processes inherit only selected credentials, transport and toolchain settings', () => {
  const shared = {
    HOME: '/tmp',
    PATH: '/usr/bin',
    HTTPS_PROXY: 'https://proxy.invalid',
    NODE_EXTRA_CA_CERTS: '/dev/null',
    JAVA_HOME: '/jdk'
  }
  const source = {
    ...shared,
    DELEGATE_OTLP_PORT: '47318',
    SSH_CONNECTION: 'session',
    CODEX_HOME: '/codex',
    OPENAI_API_KEY: 'o',
    ANTHROPIC_API_KEY: 'a',
    CLAUDE_CONFIG_DIR: '/claude',
    DELEGATE_ENV_CLAUDE: 'AWS_PROFILE, AWS_REGION',
    AWS_PROFILE: 'work',
    AWS_REGION: 'region',
    DATABASE_URL: 'unrelated',
    GITHUB_TOKEN: 'unrelated',
    NODE_OPTIONS: '--inspect',
    OTEL_EXPORTER_OTLP_HEADERS: 'unrelated',
    CLAUDECODE: '1',
    CODEX_THREAD_ID: 'parent'
  }
  for (const [agent, scoped] of Object.entries({
    claude: {
      ANTHROPIC_API_KEY: 'a',
      CLAUDE_CONFIG_DIR: '/claude',
      AWS_PROFILE: 'work',
      AWS_REGION: 'region'
    },
    codex: { OPENAI_API_KEY: 'o', CODEX_HOME: '/codex' },
    agy: { SSH_CONNECTION: 'session' },
    opencode: {}
  })) {
    const supervisor = environment(agent, source, true)
    assert.equal(supervisor.CODEX_HOME, '/codex')
    assert.equal(supervisor.DELEGATE_OTLP_PORT, '47318')
    assert.equal(supervisor.DATABASE_URL, undefined)
    const env = environment(agent, supervisor)
    assert.deepEqual(env, { ...shared, ...scoped })
    const output = execFileSync('/usr/bin/env', [], { env, encoding: 'utf8' })
    assert.doesNotMatch(output, /unrelated|DELEGATE_|CLAUDECODE|CODEX_THREAD_ID/)
    assert.match(output, /JAVA_HOME=\/jdk/)
  }
})

test('extra variables require exact names and cannot change Delegate controls', () => {
  for (const value of ['*', 'TOKEN=secret', 'X,,Y', 'DELEGATE_CHILD', 'CLAUDECODE']) {
    assert.throws(() => environment('codex', { DELEGATE_ENV_CODEX: value }), {
      message: 'Expected comma-separated variable names in DELEGATE_ENV_CODEX'
    })
  }
})
