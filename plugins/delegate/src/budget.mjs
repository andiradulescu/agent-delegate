// Callers hold the same transaction used for job admission or handoff updates.
export function teamBudget(db, root, team, { maxTurns, maxTokens } = {}) {
  if (!team) return
  const limits = db.prepare('SELECT maxTurns,maxTokens FROM budgets WHERE root=? AND team=?').get(root, team)
  const setting = maxTurns !== undefined || maxTokens !== undefined
  if (!limits && !setting) return
  for (const [name, value] of Object.entries({ maxTurns, maxTokens })) {
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 1) throw Error('Expected a positive integer for ' + name)
    if (limits?.[name] && value > limits[name])
      throw Error('Cannot increase ' + name + ' for an existing team')
  }
  maxTurns ??= limits?.maxTurns ?? null
  maxTokens ??= limits?.maxTokens ?? null
  const rows = db
    .prepare(
      `SELECT j.status,json_extract(j.options,'$.processGroup') AS pid,
    count(p.seq) AS reports, count(json_extract(p.data,'$.inputTokens')) AS inputs,
    count(json_extract(p.data,'$.outputTokens')) AS outputs,
    total(json_extract(p.data,'$.inputTokens')) + total(json_extract(p.data,'$.outputTokens')) AS tokens
    FROM jobs j LEFT JOIN progress p ON p.job=j.id AND json_extract(p.data,'$.kind')='usage'
    WHERE j.root=? AND json_extract(j.options,'$.team')=? GROUP BY j.id`
    )
    .all(root, team)
  let tokens = 0,
    missingUsage = 0
  for (const row of rows) {
    tokens += row.tokens
    const finished = row.status === 'completed' || (row.pid && ['failed', 'cancelled'].includes(row.status))
    if (finished && (!row.reports || row.inputs !== row.reports || row.outputs !== row.reports))
      missingUsage++
  }
  if (!Number.isSafeInteger(tokens)) throw Error('Reported team usage exceeds the exact integer range')
  const turns = rows.length
  if (setting) {
    if (maxTurns && turns > maxTurns) throw Error('Team already has ' + turns + ' admitted turns')
    db.prepare(
      `INSERT INTO budgets VALUES (?,?,?,?) ON CONFLICT(root,team) DO UPDATE SET
      maxTurns=excluded.maxTurns,maxTokens=excluded.maxTokens`
    ).run(root, team, maxTurns, maxTokens)
  }
  const budget = { maxTurns, turns, maxTokens, tokens, missingUsage }
  budget.blocked = reason(budget, false)
  return budget
}

function reason({ maxTurns, turns, maxTokens, tokens, missingUsage }, reserved) {
  if (!reserved && maxTurns && turns >= maxTurns)
    return 'Team turn limit reached (' + turns + '/' + maxTurns + ')'
  if (maxTokens && tokens >= maxTokens) return 'Team token limit reached (' + tokens + '/' + maxTokens + ')'
  if (maxTokens && missingUsage)
    return 'Cannot check team token limit. Missing usage for ' + missingUsage + ' turn(s).'
}

export function enforceBudget(budget, reserved = false) {
  const block = budget && reason(budget, reserved)
  if (block) throw Error(block)
}
