// Keep the shared set independent of provider credentials and parent session identity.
const shared = [
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'VOLTA_HOME',
  'JAVA_HOME',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'VIRTUAL_ENV',
  'DEVELOPER_DIR',
  'SDKROOT',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED'
]

const provider = {
  claude: [
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY'
  ],
  codex: ['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_CA_CERTIFICATE'],
  // AGY selects its headless login store based on SSH session metadata.
  agy: ['SSH_CONNECTION'],
  opencode: []
}

export function environment(agent, source = process.env, supervisor = false) {
  if (!Object.hasOwn(provider, agent)) throw Error('Unknown worker environment')
  const setting = 'DELEGATE_ENV_' + agent.toUpperCase()
  const extra = source[setting]?.trim() ? source[setting].split(',').map((name) => name.trim()) : []
  for (const name of extra) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.startsWith('DELEGATE_') || name === 'CLAUDECODE')
      throw Error('Expected comma-separated variable names in ' + setting)
  }
  const names = [...shared, ...provider[agent], ...extra]
  // The supervisor delivers Codex wake events even when another harness performs the work.
  if (supervisor) names.push('CODEX_HOME', 'DELEGATE_OTLP_PORT', setting)
  return Object.fromEntries(
    names.filter((name) => Object.hasOwn(source, name)).map((name) => [name, source[name]])
  )
}
