// Only fixed categories and numeric counts cross into the progress log.
function category(name) {
  switch (name) {
    case 'read':
    case 'Read':
    case 'read_file':
      return 'read'
    case 'glob':
    case 'grep':
    case 'Glob':
    case 'Grep':
    case 'grep_search':
    case 'find_by_name':
      return 'search'
    case 'edit':
    case 'write':
    case 'apply_patch':
    case 'Edit':
    case 'Write':
    case 'write_file':
    case 'file_change':
      return 'write'
    case 'shell':
    case 'Bash':
    case 'run_command':
    case 'command_execution':
    case 'command':
      return 'command'
    default:
      return 'other'
  }
}

export function permissionDenied(diagnostic) {
  return /permission denied|denied by sandbox|denied permission|requires approval|needs approval|operation not permitted/i.test(
    diagnostic
  )
}

function outcome(failed, diagnostic) {
  if (!failed) return 'tool-finished'
  return permissionDenied(diagnostic) ? 'permission-denied' : 'tool-failed'
}

export function activity(e) {
  const events = []
  if (e.type === 'steering.ready') events.push({ kind: 'steering-ready' })
  const tool = (kind, name) => events.push({ kind, tool: category(name) })
  if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
    for (const block of e.message.content) if (block.type === 'tool_use') tool('tool-started', block.name)
  }
  if (e.type === 'user' && Array.isArray(e.message?.content)) {
    for (const block of e.message.content)
      if (block.type === 'tool_result') events.push({ kind: outcome(block.is_error, block.content) })
  }
  const item = e.item
  if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(item?.type)) {
    if (e.type === 'item.started') tool('tool-started', item.type)
    if (e.type === 'item.completed')
      tool(outcome(item.status === 'failed' || item.exit_code > 0, item.aggregated_output), item.type)
  }
  const step = e.step_update
  if (step?.step_type === 'agent_response' && step.state === 'ACTIVE' && step.text_delta)
    events.push({ kind: 'responding' })
  if (step?.tool_name) {
    if (step.state === 'ACTIVE') tool('tool-started', step.tool_name)
    if (['DONE', 'ERROR'].includes(step.state))
      tool(outcome(step.state === 'ERROR', step.tool_info?.error?.message), step.tool_name)
  }
  if (e.event === 'result') {
    for (const denied of e.result?.denied_actions ?? []) tool('permission-denied', denied.action)
  }
  if (e.type === 'tool_use' && e.part?.state) {
    const { state, tool: name } = e.part
    tool(outcome(state.status === 'error', state.error), name)
  }
  let usage
  if (e.type === 'step_finish' && e.part?.tokens) {
    const { input, output } = e.part.tokens
    usage = { input_tokens: input, output_tokens: output }
  } else if (e.event === 'result') usage = e.result?.usage
  else if (['turn.completed', 'result'].includes(e.type)) usage = e.usage
  if (usage) {
    const counts = {}
    if (Number.isSafeInteger(usage.input_tokens) && usage.input_tokens >= 0)
      counts.inputTokens = usage.input_tokens
    if (Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0)
      counts.outputTokens = usage.output_tokens
    if (Object.keys(counts).length) events.push({ kind: 'usage', ...counts })
  }
  return events
}

// Triggers record transitions atomically, including cancellation and supervisor recovery.
export function setupProgress(db, sampleMs) {
  db.exec(`CREATE TABLE IF NOT EXISTS progress(
    seq INTEGER PRIMARY KEY, job TEXT NOT NULL, time INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS job_progress ON progress(job,seq);
    CREATE TRIGGER IF NOT EXISTS job_created AFTER INSERT ON jobs BEGIN
      INSERT INTO progress(job,time,data) VALUES(NEW.id,NEW.created,json_object('kind',NEW.status));
    END;
    CREATE TRIGGER IF NOT EXISTS job_status AFTER UPDATE OF status ON jobs WHEN OLD.status<>NEW.status BEGIN
      INSERT INTO progress(job,time,data) VALUES(NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER),json_object('kind',NEW.status));
    END;
    CREATE TRIGGER IF NOT EXISTS supervisor_lost AFTER UPDATE OF event ON jobs WHEN NEW.event='supervisor-lost' BEGIN
      INSERT INTO progress(job,time,data) VALUES(NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER),json_object('kind','supervisor-lost'));
    END;`)
  const insert = db.prepare('INSERT INTO progress(job,time,data) VALUES (?,?,?)')
  const responses = new Map()
  return (id, event, time = Date.now()) => {
    for (const entry of activity(event)) {
      if (entry.kind === 'responding') {
        if (responses.has(id) && time - responses.get(id) < sampleMs) continue
        responses.set(id, time)
      } else responses.delete(id)
      insert.run(id, time, JSON.stringify(entry))
    }
  }
}

function unpack(row) {
  return { seq: row.seq, time: row.time, ...JSON.parse(row.data) }
}

// Bound each MCP response to one page. CLI followers drain all pages.
const pageSize = 100
export function page(db, id, after) {
  const rows = db
    .prepare('SELECT seq,time,data FROM progress WHERE job=? AND seq>? ORDER BY seq LIMIT ?')
    .all(id, after, pageSize + 1)
  return { events: rows.slice(0, pageSize).map(unpack), more: rows.length > pageSize }
}

export function latest(db, id) {
  const row = db.prepare('SELECT seq,time,data FROM progress WHERE job=? ORDER BY seq DESC LIMIT 1').get(id)
  return row ? unpack(row) : null
}
