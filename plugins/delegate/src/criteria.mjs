export function taskWithCriteria(task, { criteria, inspect, role }) {
  if (criteria === undefined) return task
  if (
    !Array.isArray(criteria) ||
    !criteria.length ||
    criteria.some((c) => typeof c !== 'string' || !c.trim()) ||
    new Set(criteria.map((c) => c.trim())).size !== criteria.length
  )
    throw Error('Expected distinct nonempty acceptance criteria')
  const numbered = criteria.map((criterion, i) => i + 1 + '. ' + criterion.trim()).join('\n')
  let prompt = task + '\n\nAcceptance criteria\n' + numbered
  if (inspect && role === 'verifier')
    prompt +=
      '\n\nReturn only a JSON array in criterion order. Each object must have criterion (one-based number), status (pass, fail or unverified), and evidence (nonempty string). Report observed checks and limitations. Use unverified when evidence is missing.'
  return prompt
}

// Incomplete or ambiguous model output cannot substantiate a pass.
export function assessment(criteria, result) {
  let rows
  try {
    const fenced = typeof result === 'string' && result.trim().match(/^```json\r?\n([\s\S]*)\r?\n```$/i)
    rows = JSON.parse(fenced ? fenced[1] : result)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  if (
    !Array.isArray(rows) ||
    rows.length !== criteria.length ||
    rows.some(
      (row, i) =>
        row?.criterion !== i + 1 ||
        !['pass', 'fail', 'unverified'].includes(row.status) ||
        typeof row.evidence !== 'string' ||
        !row.evidence.trim()
    )
  )
    return criteria.map((_, i) => ({
      criterion: i + 1,
      status: 'unverified',
      evidence: 'Invalid verifier report. Inspect the raw result.'
    }))
  return rows.map(({ criterion, status, evidence }) => ({ criterion, status, evidence }))
}
