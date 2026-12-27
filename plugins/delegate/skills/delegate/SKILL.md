---
name: delegate
description: Delegate a task to another local coding harness (Claude Code, Codex or Antigravity) when the user requests it.
---

Use the script relative to this skill directory. Keep the working directory at the project root.
Run `node ../../src/cli.mjs run claude "task"`, substituting codex or agy as requested.
Pass only relevant context. Treat worker output as advice and verify it. Never delegate from a delegated task.
