import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { agents } from './plugins/delegate/src/agents.mjs'
import pkg from './package.json' with { type: 'json' }

const [action, host, ...extra] = process.argv.slice(2)
function validate() {
  if (!['install', 'upgrade', 'check'].includes(action) || !agents.includes(host) || extra.length)
    throw Error('Usage: npm run setup -- install|upgrade|check claude|agy|codex')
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

function main() {
  validate()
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
