---
name: delegate
description: Delegate to another local coding agent (Claude Code, Codex or Antigravity), inspect progress, continue a job or cancel it.
---

When the user authorizes delegation, use the delegate MCP tools. Never delegate from a delegated task.
Use list_agents to check availability. Use spawn_agent with the absolute project cwd, agent (claude, codex or agy) and a bounded task. Use native model IDs only when requested. Default to read-only. Require explicit permission for workspace-write or worktree. Worktrees start at HEAD and exclude uncommitted changes. Never give workers overlapping writes.
For background work that should wake this parent, follow [Parent wake-up](wake.md). This applies to implementation, verification and review.
Keep the job ID. Use wait_agent with ids and the same cwd, or get_agent with id. Use send_message on the latest completed job to continue its session. Use cancel_agent to stop it. Verify results and report actual checks.
After a permission denial, inspect any partial edits before continuing. Report the blocked operation. Do not retry with broader permissions.
If MCP is unavailable, run `node <absolute skill directory>/../../src/cli.mjs run <agent> --background "task"` from the project root and use `result <id>`, `send <id> "task"`, or `cancel <id>`. Worker authentication and network access may require scoped host permission. Never bypass approvals.
