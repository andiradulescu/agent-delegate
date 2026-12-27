import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'

// Bound both compressed and expanded batches. Never save raw OTLP payloads.
const maxBytes = 8 * 1024 * 1024
const sendTimeout = 5000
const paths = ['/v1/logs', '/v1/traces', '/v1/metrics']

export function destination(value) {
  const url = new URL(value)
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['/', ...paths].includes(url.pathname)
  )
    throw Error('Expected http://127.0.0.1:PORT with an optional OTLP signal path')
  return url
}

export function forwarder(targets, record) {
  return createServer(async (req, res) => {
    const reply = (code) => {
      res.writeHead(code, { 'content-type': type })
      res.end(type === 'application/json' ? '{}' : '')
    }
    const type = req.headers['content-type']?.split(';')[0] ?? ''
    const signal = req.url.replace(/^\/(claude|codex|agy)\/[0-9a-f-]{36}(?=\/v1\/)/, '')
    if (req.method !== 'POST' || !paths.includes(signal)) return reply(404)
    if (!['application/json', 'application/x-protobuf'].includes(type)) return reply(415)
    const encoding = req.headers['content-encoding'] ?? 'identity'
    if (!['identity', 'gzip'].includes(encoding)) return reply(415)
    if (req.headers['x-delegate-hop']) return reply(508)
    const chunks = []
    let size = 0
    try {
      for await (const chunk of req) {
        size += chunk.length
        if (size > maxBytes) return reply(413)
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks)
      const plain = encoding === 'gzip' ? gunzipSync(body, { maxOutputLength: maxBytes }) : body
      const events = new Map()
      if (type === 'application/json') {
        for (const resource of JSON.parse(plain).resourceLogs ?? []) {
          for (const scope of resource.scopeLogs ?? [])
            for (const log of scope.logRecords ?? []) {
              const attrs = new Map((log.attributes ?? []).map((a) => [a.key, a.value?.stringValue]))
              const name = log.eventName || attrs.get('event.name') || attrs.get('event_name')
              const label = typeof name === 'string' && /^[a-zA-Z0-9._:-]{1,120}$/.test(name) ? name : 'log'
              events.set(label, (events.get(label) ?? 0) + 1)
            }
        }
      }
      if (!events.size) events.set('batch', 1)
      const endpoints = targets.filter((t) => t.pathname === '/' || t.pathname === signal)
      if (!endpoints.length) return reply(404)
      const statuses = await Promise.all(
        endpoints.map(async (target) => {
          let status
          try {
            const response = await fetch(new URL(signal, target), {
              method: 'POST',
              body,
              redirect: 'error',
              signal: AbortSignal.timeout(sendTimeout),
              headers: { 'content-type': type, 'content-encoding': encoding, 'x-delegate-hop': '1' }
            })
            status = response.status
            await response.body?.cancel()
          } catch {
            status = 502
          }
          for (const [event, count] of events) record(req.url, event, count, target.origin, status, size)
          return status
        })
      )
      // A retry after partial delivery would duplicate events at healthy receivers.
      reply(statuses.some((s) => s >= 200 && s < 300) ? 200 : 503)
    } catch (error) {
      console.error('OTLP batch rejected:', error.name)
      reply(error instanceof SyntaxError || error instanceof TypeError ? 400 : 500)
    }
  })
}

if (import.meta.main) {
  process.umask(0o077)
  const dir = join(homedir(), '.agent-delegate')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'telemetry.db'), { timeout: 5000 })
  db.exec(
    'CREATE TABLE IF NOT EXISTS deliveries(time INTEGER,signal TEXT,event TEXT,count INTEGER,target TEXT,status INTEGER,bytes INTEGER)'
  )
  const [port, ...args] = process.argv.slice(2)
  if (port === 'search') {
    console.table(
      db
        .prepare(
          "SELECT datetime(time/1000,'unixepoch') as utc,signal,event,count,target,status,bytes FROM deliveries WHERE event LIKE ?1 OR signal LIKE ?1 ORDER BY rowid DESC LIMIT 50"
        )
        .all({ '?1': '%' + (args[0] ?? '') + '%' })
    )
  } else {
    const targets = args.map(destination)
    if (
      !targets.length ||
      !Number.isInteger(Number(port)) ||
      Number(port) < 1 ||
      targets.some((t) => Number(t.port || 80) === Number(port))
    )
      throw Error('Usage: node telemetry/forward.mjs PORT http://127.0.0.1:OTHER_PORT ...')
    const insert = db.prepare('INSERT INTO deliveries VALUES (?,?,?,?,?,?,?)')
    const server = forwarder(targets, (...row) => insert.run(Date.now(), ...row))
    server.listen(Number(port), '127.0.0.1', () => console.log('OTLP listening on 127.0.0.1:' + port))
    process.on('SIGTERM', () => server.close())
  }
}
