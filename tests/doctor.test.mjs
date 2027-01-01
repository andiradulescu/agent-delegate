import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

function fixture(t, { signedIn = false, ssh = true, locked = true } = {}) {
  const HOME = mkdtempSync(join(tmpdir(), 'delegate-doctor-'))
  t.after(() => rmSync(HOME, { recursive: true, force: true }))
  function executable(name, script) {
    writeFileSync(join(HOME, name), '#!/bin/sh\n' + script, { mode: 0o755 })
  }
  executable('claude', `case "$*" in
    "auth status --json") echo '{"loggedIn":${signedIn}}' ;;
    --help) echo --verbose --output-format --strict-mcp-config --disable-slash-commands --permission-mode --tools --restricted --settings ;;
  esac`)
  executable('agy', `case "$*" in
    "login --help") echo --status ;;
    "login --status") ${signedIn ? 'exit 0' : 'echo "Not signed in" >&2; exit 1'} ;;
    --help) echo --no-server --sandbox --disable-slash-commands --input-format --output-format --mode --settings ;;
  esac`)
  executable('security', `[ "$*" = show-keychain-info ] || exit 2
    ${locked ? 'echo "User interaction is not allowed." >&2; exit 1' : 'exit 0'}`)
  const env = { HOME, PATH: HOME }
  if (ssh) env.SSH_CONNECTION = 'test'
  return (agent, ...args) =>
    spawnSync(process.execPath, [resolve('plugins/delegate/src/cli.mjs'), 'doctor', agent, ...args], {
      env,
      encoding: 'utf8',
      cwd: HOME,
      timeout: 10000
    })
}

const macOS = { skip: process.platform !== 'darwin' }
for (const agent of ['claude', 'agy']) {
  test(agent + ' signed out over SSH with a locked keychain is unverified', macOS, (t) => {
    const run = fixture(t)
    const result = run(agent, '--json')
    assert.equal(result.status, 1)
    const [row] = JSON.parse(result.stdout)
    assert.equal(row.authentication, 'unverified')
    assert.match(row.authenticationNote, /SSH.*macOS login keychain is locked.*desktop session.*jobs.*may fail to sign in/i)
    const text = run(agent).stdout
    assert.ok(text.includes('\n  ' + row.authenticationNote + '\n'))
    assert.doesNotMatch(text, /Sign in with/)
  })

  for (const [name, options, expected] of [
    ['signed in over SSH with a locked keychain', { signedIn: true }, 'signed-in'],
    ['signed out without SSH', { ssh: false }, 'signed-out'],
    ['signed out over SSH with an unlocked keychain', { locked: false }, 'signed-out']
  ]) {
    test(agent + ' ' + name, macOS, (t) => {
      const result = fixture(t, options)(agent, '--json')
      const [row] = JSON.parse(result.stdout)
      assert.equal(row.authentication, expected)
      assert.equal(Object.hasOwn(row, 'authenticationNote'), false)
      assert.equal(result.status, options.signedIn ? 0 : 1)
    })
  }
}
