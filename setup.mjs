import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, readdirSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join, relative } from 'node:path'
import { agents } from './plugins/delegate/src/agents.mjs'
import pkg from './package.json' with { type: 'json' }

const [action, host, ...extra] = process.argv.slice(2)
function validate() {
  if (!['install', 'upgrade', 'check'].includes(action) || !agents.includes(host) || extra.length)
    throw Error('Usage: npm run setup -- install|upgrade|check claude|agy|codex|opencode')
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
}
const root = realpathSync(import.meta.dirname)
const plugin = join(root, 'plugins/delegate')
const id = 'delegate@agent-delegate'
const codex = host === 'codex'
const claude = host === 'claude'
const run = (...args) =>
  execFileSync(host, ['plugin', ...args], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] })
const query = (...args) => JSON.parse(run(...args, '--json'))

function installed() {
  const rows = codex ? query('list', '--marketplace', 'agent-delegate') : query('list')
  if (codex) return rows.installed.find((row) => row.pluginId === id)
  if (claude) return rows.find((row) => row.id === id && row.scope === 'user')
  return rows.find((row) => row.name === 'delegate')
}

function marketplace() {
  const rows = query('marketplace', 'list')
  const entry = (codex ? rows.marketplaces : rows).find((row) => row.name === 'agent-delegate')
  if (!entry) {
    if (action !== 'install') throw Error('Missing local marketplace. Run setup install first.')
    run('marketplace', 'add', root)
  } else if (realpathSync(codex ? entry.root : entry.installLocation) !== root) {
    throw Error('Marketplace agent-delegate belongs to another checkout. Review it in ' + host + '.')
  }
}

function checkFiles(result) {
  let directory = claude ? (result.readFromFolder ?? result.installPath) : result.path
  if (codex) {
    const servers = JSON.parse(execFileSync(host, ['mcp', 'list', '--json'], { encoding: 'utf8' }))
    directory = servers.find((row) => row.name === 'delegate' && row.enabled)?.transport?.cwd
  }
  if (!directory) throw Error('Missing Delegate plugin directory or disabled MCP server.')
  for (const entry of readdirSync(plugin, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    const file = relative(plugin, path)
    if (!readFileSync(path).equals(readFileSync(join(directory, file))))
      throw Error('Installed file differs from this checkout: ' + file + '. Run setup upgrade.')
  }
}

// OpenCode runs MCP directly from the checkout. Its native editor preserves JSONC and other servers.
function setupOpenCode() {
  const command = ['node', join(plugin, 'src/mcp.mjs')]
  const invoke = (...args) =>
    execFileSync(host, args, {
      encoding: 'utf8',
      env: { ...process.env, OPENCODE_CONFIG_PROJECT_DISABLE: 'true' },
      stdio: ['ignore', 'pipe', 'inherit']
    })
  const directory = invoke('debug', 'paths', 'config').trim()
  const paths = [directory, join(directory, '.opencode')].flatMap((base) =>
    ['opencode.json', 'opencode.jsonc'].map((name) => join(base, name))
  )
  if (process.env.OPENCODE_CONFIG_DIR && process.env.OPENCODE_CONFIG_DIR !== directory)
    throw Error('OpenCode configuration directory differs from the native global install location.')
  function configured() {
    const output = invoke('--standalone', 'debug', 'config')
    let sources
    try {
      sources = JSON.parse(output)
    } catch (error) {
      // Config documents may contain credentials. Do not include parse excerpts in diagnostics.
      throw Error('Cannot read OpenCode configuration. Check your CLI version.', { cause: error })
    }
    if (!Array.isArray(sources)) throw Error('Expected OpenCode configuration documents')
    // The native editor can rewrite malformed JSONC that debug config silently skipped.
    const target = paths.find(existsSync)
    if (target && !sources.some((source) => source.type === 'document' && source.path === target))
      throw Error('OpenCode did not load ' + target + '. Check the file before installing.')
    const matches = sources.filter((source) => source.info?.mcp?.servers?.delegate)
    if (!matches.length) return false
    const { path, info } = matches[0]
    const server = info.mcp.servers.delegate
    if (
      matches.length !== 1 ||
      !paths.includes(path) ||
      server.type !== 'local' ||
      !isDeepStrictEqual(server.command, command)
    )
      throw Error('OpenCode already has a different delegate server. Review its configuration.')
    if (server.disabled) throw Error('Delegate is disabled in OpenCode.')
    return true
  }
  if (configured()) {
    if (action === 'install') throw Error('Already installed. Use check or upgrade.')
  } else {
    if (action !== 'install') throw Error('Missing Delegate server. Use install.')
    invoke('mcp', 'add', 'delegate', '--global', '--', ...command)
    if (!configured()) throw Error('OpenCode did not register the Delegate server.')
  }
  console.log('OpenCode Delegate ' + pkg.version + ' configured from ' + root + '. Restart OpenCode to reload.')
}

function main() {
  validate()
  if (host === 'opencode') return setupOpenCode()
  const before = installed()
  if (action === 'install' && before) throw Error('Already installed. Use check or upgrade.')
  if (action !== 'install' && !before) throw Error('Missing Delegate plugin. Use install.')
  if (before && !before.enabled) throw Error('Delegate is disabled. Review it in ' + host + '.')
  if (host !== 'agy') marketplace()
  if (action !== 'check') {
    if (codex) run('add', id)
    if (claude) run(action === 'install' ? 'install' : 'update', id, '--scope', 'user')
    if (host === 'agy') {
      // AGY replaces the entire directory on install. Refuse an unrelated plugin of the same name.
      if (before) {
        const manifest = JSON.parse(readFileSync(join(before.path, '.codex-plugin/plugin.json'), 'utf8'))
        if (manifest.name !== 'delegate' || manifest.interface?.displayName !== 'Agent Delegate')
          throw Error('The AGY plugin named delegate does not match Agent Delegate.')
      }
      run('install', plugin)
    }
  }
  const result = action === 'check' ? before : installed()
  const version = result?.folderVersion ?? result?.version
  if (!result?.enabled || version !== pkg.version)
    throw Error(
      'Expected enabled Delegate ' + pkg.version + ' in ' + host + '. Observed ' + (version || 'no version')
    )
  checkFiles(result)
  console.log(host + ' Delegate ' + version + ' enabled. Start a fresh session to load changes.')
  if (action === 'install') {
    const workers = agents.filter((agent) => agent !== host)
    console.log('Check a worker before delegating. Run one of these commands from this checkout.')
    for (const worker of workers) console.log('  node plugins/delegate/src/cli.mjs doctor ' + worker)
  }
}
try {
  main()
} catch (error) {
  if (error.code === 'ENOENT' && error.syscall === 'spawnSync ' + host)
    console.error(`${host} CLI not found on PATH. Install it and verify ${host} --version before retrying setup.`)
  else console.error(error.message)
  process.exitCode = 1
}
