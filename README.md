# Agent Delegate

Ask Claude Code, Codex or Antigravity to work with the other two. Start in one harness, follow up in another, and check the result from a terminal. Each worker uses a local CLI and its own native session.

> Ask Claude and AGY to review the design independently. Send each the strongest objection from the other. Check the disputed assumption and recommend an approach.

> Have Codex implement the fix in a worktree. Ask Claude to verify the acceptance criteria and AGY to review the diff. Return failures to Codex and show me the final evidence.

## Install

Use Node.js 24.15 or later on macOS and sign in to the CLIs you want to use. The plugin has no npm dependencies. Run these commands from the repository root for each host you use.

**Codex**

```sh
codex plugin marketplace add "$PWD"
codex plugin add delegate@agent-delegate
```

**Claude Code**

```sh
claude plugin marketplace add "$PWD"
claude plugin install delegate@agent-delegate
```

For one session, use `claude --plugin-dir "$PWD/plugins/delegate"`.

**Antigravity**

```sh
agy plugin validate --strict ./plugins/delegate
agy plugin install "$PWD/plugins/delegate"
```

Start a fresh session. Ask the host to list available agents with the delegate tools. An installed CLI can still require sign-in. AGY scopes this server as `delegate_delegate`. In headless mode grant only the needed MCP tools for the session.

**Terminal**

```sh
npm install --global .
delegate agents
delegate --help
```

Or run `node plugins/delegate/src/cli.mjs` directly. Other MCP clients can start `node` with the absolute path to `plugins/delegate/src/mcp.mjs` as its sole argument over stdio.

## Working with a team

The [delegate skill](plugins/delegate/skills/delegate/SKILL.md) handles individual tasks. The [orchestrate skill](plugins/delegate/skills/orchestrate/SKILL.md) guides the parent through planning, independent recommendations, implementation, verification and review. The parent decides what to do next. It must remain active to coordinate further turns. A background worker can finish after the parent exits.

Run commands from the same project directory. Replace the sample IDs with those printed by the CLI.

```sh
delegate run codex --background --mode worktree --team login --role developer "Fix the failing login test"
delegate list --team login
delegate wait JOB_ID
delegate run claude --inspect JOB_ID --role verifier "Check the login behavior against the spec"
delegate run agy --inspect JOB_ID --role reviewer "Review the changed files for regressions"
delegate send JOB_ID "Address the verifier's finding about expired sessions"
```

Each follow-up gets a new job ID and reuses the native session. Continue from the latest turn. A cancelled or failed turn can be retried if the harness supplied a usable session ID. Check the files first. A worker may have written changes before it stopped.

| MCP tool | CLI | Purpose |
| --- | --- | --- |
| `list_agents` | `delegate agents` | Probe installed CLI versions |
| `spawn_agent` | `delegate run AGENT --background "task"` | Start a worker |
| `get_agent` | `delegate result ID` or `delegate list` | Read progress, results or team history |
| `wait_agent` | `delegate wait ID [ID...]` | Wait for all requested turns |
| `send_message` | `delegate send ID "task"` | Continue a session |
| `cancel_agent` | `delegate cancel ID` | Request termination of the worker group |

Pass the absolute project directory as `cwd` to each MCP operation except `list_agents`. The plugin accepts up to two active workers across projects. Jobs using the same exact checkout directory can run together only if both are read-only. Keep each project at one canonical root. Different subdirectories are distinct scopes.

Use `--json` for scripts. Pipe a task on stdin with `git diff | delegate run claude -`. The default worker deadline is 1,800 seconds. A wait returns current state after 30 seconds and leaves unfinished jobs running. Override either with `--timeout SECONDS`. The CLI exits nonzero for failed or cancelled results and incomplete waits.

## Models and permissions

Use `--model` and `--effort` with values accepted by the worker CLI. Omit them to let the worker choose. No model catalog is bundled. Some AGY model IDs include effort. The requested model and any models reported by the harness are separate fields in JSON.

| Mode | Scope |
| --- | --- |
| `read-only` | Default. Claude gets Read, Glob and Grep. AGY denies commands, writes and MCP. Codex uses its read-only sandbox. |
| `workspace-write` | Authorize changes in the current checkout using the worker's native edit permissions. |
| `worktree` | Create a branch and Git worktree from HEAD. Uncommitted edits are excluded. Review with `--inspect ID` from the original directory. |

Worktrees and branches remain for inspection. Integrate changes deliberately and use Git's normal worktree removal command after preserving the work. No automatic merge or cleanup runs.

Workers use Claude print mode, Codex exec or AGY stream JSON. Codex workers skip user config to avoid inheriting integrations and settings. Claude read-only workers use restricted mode. AGY uses an embedded server. Worker defaults may therefore differ from an interactive session.

Only use trusted projects and clients. The server runs with your OS identity and accepts an absolute project path from the host. A worktree does not isolate credentials, hooks, network access or other files. Worker processes inherit environment variables and can use existing provider accounts. The plugin blocks recursive use of its own tools in child processes. It cannot police unrelated tools or programs.

Job state and final answers are local in `~/.agent-delegate/jobs.db`. Native harnesses retain their own histories. The optional [OTLP forwarder](telemetry/README.md) records delivery metadata separately. No forwarder starts on plugin installation.

## Development

Run `npm test` with loopback access. The tests exercise parsing, argument construction, CLI errors, persistent history, MCP negotiation and HTTP forwarding without paid model calls. For live checks, open each host in a disposable Git clone, ask it to spawn the two peers with distinct test phrases, then check the recorded job IDs and follow up on each session. Live calls count toward the configured provider plans.

[MIT license](LICENSE)
