# Local OTLP forwarding

Send a copy of each OTLP/HTTP batch to multiple loopback receivers. Keep existing receivers on their current ports. Start the forwarder on a separate port, then point only the processes you want to observe at it.

```sh
node telemetry/forward.mjs 47319 http://127.0.0.1:47318/v1/logs http://127.0.0.1:4318
```

This example sends logs to both receivers. The second receiver also gets metrics and traces if a client exports them. Omit the second URL if that receiver is unavailable. The server accepts JSON and binary protobuf, including gzip, over HTTP. It does not accept gRPC. Each batch is limited to 8 MiB before and after decompression.

In another terminal, opt in per command or start the parent harness with the environment variable set if it passes the variable to its MCP servers.

```sh
DELEGATE_OTLP_PORT=47319 delegate run codex "Summarize README.md"
node telemetry/forward.mjs search
node telemetry/forward.mjs search JOB_ID
node telemetry/forward.mjs search api_request
```

The forwarder strips the worker and job prefix before delivery. A standalone client can also post directly to `/v1/logs`, `/v1/metrics` or `/v1/traces`. Only the local process environment changes. AGY telemetry variables are undocumented and may change between releases.

The last 50 matching rows come from `~/.agent-delegate/telemetry.db`. Rows contain time, signal path, event label when available, count, target, HTTP status and size. Protobuf is indexed at batch level. The database retains rows until removed. No raw payloads or inbound credentials are saved by the forwarder.

Only route to receivers you trust. Payloads reach them unchanged and can include identifiers, tool arguments and other sensitive data. Redirects and non-loopback targets are rejected. A partial failure is recorded and acknowledged to avoid duplicate deliveries. If all applicable targets fail, the forwarder returns 503. It has no persistent retry queue.

Stop the foreground process with Ctrl-C. Remove the environment override from any clients before stopping the listener.
