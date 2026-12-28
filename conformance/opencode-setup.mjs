import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'delegate-host-'))
const env = {
  HOME: home,
  PATH: process.env.PATH,
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_DATA_HOME: join(home, 'data'),
  XDG_CACHE_HOME: join(home, 'cache'),
  XDG_STATE_HOME: join(home, 'state')
}
const directory = join(env.XDG_CONFIG_HOME, 'opencode')
const file = join(directory, 'opencode.jsonc')
const read = () => readFileSync(file, 'utf8')
function setup(action, failure) {
  const before = read()
  const result = spawnSync(process.execPath, ['setup.mjs', action, 'opencode'], { env, encoding: 'utf8' })
  assert.equal(result.status, failure ? 1 : 0, result.stderr)
  if (failure) assert.match(result.stderr, failure)
  if (failure || action !== 'install') assert.equal(read(), before)
}

try {
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, '{"mcp":{"servers":{}}, "bad":')
  setup('install', /did not load/)
  writeFileSync(file, `{
    // preserved
    "mcp": {"servers":{"other":{"type":"local","command":["node","--version"],"disabled":true}}}
  }`)
  setup('check', /Missing Delegate.*npm run setup -- install opencode/)
  setup('install')
  assert.match(read(), /\/\/ preserved/)
  assert.match(read(), /"other"/)
  setup('check')
  setup('upgrade')
  setup('install', /Already installed.*npm run setup -- check opencode/)
  writeFileSync(file, read().replace('src/mcp.mjs', 'src/other.mjs'))
  setup('upgrade', /different delegate server/)
  setup('install', /different delegate server/)
  console.log('OpenCode global MCP setup passed in a disposable profile.')
} finally {
  rmSync(home, { recursive: true, force: true })
}
