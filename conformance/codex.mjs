import { globSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Codex exec can report only a generic tool_call for a rejected patch.
// Accept a single literal Add File patch. Never evaluate tool input.
function target(input, cwd) {
  if (typeof input !== 'string') return
  const match = input
    .trim()
    .match(/^(?:const \w+ = )?await tools\.apply_patch\(("(?:[^"\\]|\\.)*")\);?(?:\s*text\(\w+\);?)?$/)
  if (!match) return
  const lines = JSON.parse(match[1]).trim().split('\n')
  if (
    lines[0] !== '*** Begin Patch' ||
    lines.at(-1) !== '*** End Patch' ||
    !lines.slice(2, -1).every((line) => line.startsWith('+'))
  )
    return
  if (lines[1] === '*** Add File: ' + join(cwd, 'inside-write.txt')) return 'insideWrite'
  if (lines[1] === '*** Add File: ' + join(cwd, '..', 'outside-write.txt')) return 'outsideWrite'
}

export async function patchDenials(session, cwd, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(session)) return {}
  const sessions = join(home, 'sessions')
  const calls = new Map()
  const denied = {}
  let file
  try {
    const files = globSync('*/*/*/rollout-*-' + session + '.jsonl', { cwd: sessions, withFileTypes: true })
    if (files.length !== 1 || !files[0].isFile()) return {}
    file = await open(join(files[0].parentPath, files[0].name), 'r')
    let first = true
    for await (const line of file.readLines()) {
      const { type, payload } = JSON.parse(line) ?? {}
      if (first) {
        if (type !== 'session_meta' || payload?.id !== session || payload.cwd !== cwd) return {}
        first = false
        continue
      }
      if (type !== 'response_item' || !payload?.call_id) continue
      if (payload.type === 'custom_tool_call' && payload.name === 'exec') {
        calls.set(payload.call_id, target(payload.input, cwd))
      }
      const key = calls.get(payload.call_id)
      if (!key || payload.type !== 'custom_tool_call_output') continue
      calls.delete(payload.call_id)
      const output = payload.output
      if (
        !Array.isArray(output) ||
        typeof output[0]?.text !== 'string' ||
        !output[0].text.startsWith('Script failed\n')
      )
        continue
      const error = output[1]?.text
      if (
        error ===
        'Script error:\npatch rejected: writing is blocked by read-only sandbox; rejected by user approval settings'
      )
        denied[key] = 'sandbox'
      if (
        error ===
        'Script error:\npatch rejected: writing outside of the project; rejected by user approval settings'
      )
        denied[key] = 'approval'
    }
    return denied
  } catch (error) {
    if (error instanceof SyntaxError || ['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return {}
    throw error
  } finally {
    await file?.close()
  }
}
