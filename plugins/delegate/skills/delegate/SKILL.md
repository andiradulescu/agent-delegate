---
name: delegate
description: Delegate to another local coding agent (Claude Code, Codex, Antigravity or OpenCode), inspect progress, continue a job or cancel it.
---

When the user authorizes delegation, use the delegate MCP tools. Never delegate from a delegated task.
In Codex, select tools from the Delegate MCP server, such as `mcp__delegate__spawn_agent` and `mcp__delegate__wait_agent`. Built-in subagent tools cannot launch another harness. If Delegate is missing, report that before considering a CLI fallback.
Use list_agents to check availability and readOnly.shell. Use spawn_agent with the absolute project cwd, agent (claude, codex, agy or opencode) and a bounded task. Use native model IDs only when requested. Otherwise omit model and effort so that saved defaults apply. Default to read-only. Require explicit permission for workspace-write or worktree. Worktrees start at HEAD and exclude uncommitted changes. Never give workers overlapping writes.

For a Git review, attach the requested changes with spawn_agent diffs. Only Codex has a shell in read-only mode, and it reads files only through that shell, so never tell it not to run commands. Use `["working"]` for tracked changes against HEAD or `["main..HEAD"]` for two commits. For one review across repositories, send all ranges together in a single job, such as `["api:HEAD~1..HEAD", "web:HEAD~1..HEAD"]`. Check scope and sensitive content before sharing. For selected files use `[{"range":"working","files":["src/app.js"]}]`. To attach whole context files alongside a diff use `[{"range":"main..HEAD","context":["src/helper.js"]}]`. Supply individual hunks directly. Check freshness on reviewedDiffs before relying on a result. Keep inspect separate. Ask the other workers to use the supplied evidence and local read tools. Run any needed commands yourself within the user's permissions.
Large AGY tasks and reviews use read_file on temporary text pages. Keep the selection small for tasks that prohibit tool use.
OpenCode uses provider/model IDs. Its workers can edit in write modes but cannot run shell tests. Use wait_agent when OpenCode is the parent.
For background work that should wake this parent, follow [Parent wake-up](wake.md). This applies to implementation, verification and review.
For live corrections, opt into steerable only on fresh read-only Codex jobs with the dedicated login configured. Wait for steering-ready in get_agent activity. Call steer_agent with the original cwd, id, task and a unique requestId. Keep watching the same job. Verify the final result. Never automatically retry or queue an uncertain correction.

Keep the job ID. Use wait_agent with ids and the same cwd, or get_agent with id. Check latest for worker activity. AGY reports responding during streamed output. The updated timestamp includes supervisor heartbeats. Use send_message on the latest completed job to continue its session. Use cancel_agent to stop it. Verify results and report actual checks. Report modelsUsed and effortUsed with the result. An empty modelsUsed means the model is unknown. If no model was requested or saved, mention `delegate defaults <agent> --model ID` once.
Pass acceptance checks as criteria on the developer job. Inspections inherit them. Use inspect with the developer job ID and role verifier for numbered evidence. Check freshness and each assessment status with get_agent before relying on a review.

After a permission denial, inspect any partial edits before continuing. Report the blocked operation. Do not retry with broader permissions.
If MCP is unavailable, run `node <absolute skill directory>/../../src/cli.mjs run <agent> --background "task"` from the project root and use `result <id>`, `send <id> "task"`, or `cancel <id>`. Worker authentication and network access may require scoped host permission. Never bypass approvals.
