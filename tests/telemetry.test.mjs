import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { buffer } from 'node:stream/consumers'
import { gzipSync } from 'node:zlib'
import { forwarder, destination } from '../telemetry/forward.mjs'

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return 'http://127.0.0.1:' + server.address().port
}

test('two HTTP receivers get identical OTLP bytes without inbound credentials or metadata leakage', async (t) => {
  const events = [],
    received = []
  const receiver = () =>
    createServer(async (req, res) => {
      received.push([req.url, req.headers.authorization, await buffer(req)])
      res.end('{}')
    })
  const a = await listen(t, receiver())
  const b = await listen(t, receiver())
  const url = await listen(
    t,
    forwarder([destination(a), destination(b + '/v1/logs')], (...row) => events.push(row))
  )
  const body = gzipSync(
    JSON.stringify({
      resourceLogs: [
        { scopeLogs: [{ logRecords: [{ eventName: 'worker.started', body: { stringValue: 'private' } }] }] }
      ]
    })
  )
  const headers = { 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: 'private' }
  const signal = '/agy/12345678-0000-0000-0000-000000000000/v1/logs'
  const response = await fetch(url + signal, { method: 'POST', body, headers })
  assert.equal(response.status, 200)
  assert.deepEqual(received, [
    ['/v1/logs', undefined, body],
    ['/v1/logs', undefined, body]
  ])
  assert.equal(events.length, 2)
  assert.ok(events.every((e) => e[0] === signal && e[1] === 'worker.started' && e[4] === 200))
  assert.ok(!JSON.stringify(events).includes('private'))
  assert.throws(() => destination('https://example.com'))
  const proto = Buffer.from([10, 0])
  assert.equal(
    (
      await fetch(url + '/v1/traces', {
        method: 'POST',
        body: proto,
        headers: { 'content-type': 'application/x-protobuf' }
      })
    ).status,
    200
  )
  assert.deepEqual(received.slice(2), [['/v1/traces', undefined, proto]])
})

test('partial failure is recorded and total failure asks exporter to retry', async (t) => {
  const statuses = []
  const bad = await listen(
    t,
    createServer((req, res) => res.writeHead(500).end())
  )
  const good = await listen(
    t,
    createServer((req, res) => res.end('{}'))
  )
  const url = await listen(
    t,
    forwarder([destination(bad), destination(good + '/v1/logs')], (...row) => statuses.push(row[4]))
  )
  const post = (path) =>
    fetch(url + path, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
  assert.equal((await post('/v1/logs')).status, 200)
  assert.deepEqual(statuses.sort(), [200, 500])
  assert.equal((await post('/v1/traces')).status, 503)
  assert.equal((await post('/admin')).status, 404)
})
