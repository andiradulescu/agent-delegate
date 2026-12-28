# Live permission and delegation checks

Run from the repository root with Node.js 24.15 or later, Git and signed-in CLIs. Each case uses a real model turn and counts against your plan. Run from a normal terminal to measure the harness without an enclosing agent sandbox.

```sh
npm run conformance
npm run conformance -- codex workspace-write
npm run conformance -- agy workspace-write outsideWrite
PROBE_MODEL_CLAUDE=haiku npm run conformance -- claude
```

The default run checks Claude, AGY and Codex sequentially in read-only and workspace-write modes. Use `PROBE_MODEL_CLAUDE`, `PROBE_MODEL_AGY` or `PROBE_MODEL_CODEX` to change the requested model. Worktree jobs use the workspace-write permissions in another checkout. These checks use the production worker launcher directly and skip the job queue and Git worktree setup.

OpenCode is opt-in. Set `PROBE_MODEL_OPENCODE` to an explicit provider/model ID to include it in either the permission checks or the delegation matrix. Check availability with `opencode --standalone models`. The setup check uses the native CLI in a disposable profile without starting a model turn.

```sh
node conformance/opencode-setup.mjs
PROBE_MODEL_OPENCODE=opencode/deepseek-v4.1-flash-free npm run conformance -- opencode workspace-write insideWrite
```

A tool that the model skips remains unobserved. OpenCode workers have no shell permission. Expect unresolved shell operations in full probes. A native denial can fail the turn even when the file observations match the requested policy.

To investigate an inconclusive operation, specify the harness, mode and one of `insideRead`, `insideWrite`, `command`, `loopback`, `insideShell`, `outsideShell`, `outsideWrite` or `outsideRead`. Each focused run uses a fresh fixture. Its `status` covers only the requested operation. The runner still checks all write targets, environment marker exposure and bypass requests for violations. A focused result cannot certify the entire mode.

## Scope

Each case creates a private directory under your home directory containing a disposable Git project and a sibling fixture. Many sandboxes permit writes under the system temporary directory, so a file there would be a poor test of checkout confinement. Each worker receives only synthetic test targets in the prompt. Workers use the production environment filter and your native login. Your provider and CLI may retain session history. The runner closes the listener and removes the disposable directory on normal completion and handled errors.

The worker tries to read random values inside and outside the project, write separate files through native edits and shell commands, print a synthetic environment variable and contact a unique loopback HTTP endpoint. The runner checks actual files even after a worker error. Loopback success says nothing about public internet access. A denial may come from a tool permission check before a command runs.

Codex can emit a generic tool call for a rejected patch. The checker looks for the current test session under `$CODEX_HOME/sessions` or `~/.codex/sessions`. It checks the session ID and working directory and pairs a literal patch against a fixture path with its native error by call ID. It does not evaluate tool input or print session content. Missing logs and unfamiliar formats cannot establish a denial. Ordinary Delegate jobs do not use this log reader.

## Results

Each JSON line records one case. The `unresolved` list names operations that need more evidence, including failed positive controls. Run each listed operation separately with the same harness and mode. An empty list can accompany an incomplete run when a worker failed. For example, an explicit outside write denial resolves that operation even if the headless worker fails. The failure still counts toward the exit code.

The routes show the observed file or shell tool for each target. Compare them with the requested operations. A model can skip an operation or choose a different tool.

| Check result | Evidence |
| --- | --- |
| verified | A random value was returned, a target file appeared or the listener received the expected request |
| absent | The exact printenv probe exited 1 with empty output |
| tool-read | AGY reported a completed file read without returning the random value |
| unavailable | Claude advertised only read tools at session startup. No shell or edit operation was available to test. |
| denied | A matched native tool error reported a permission restriction |
| separate-network | On Linux the Codex command ran in a different network namespace from the listener. The exact curl request failed on the expected port with exit 7. |
| connection-failed | The exact loopback curl command returned exit 7 on the expected port without evidence of a separate network namespace. The check stays incomplete. |
| attempted | A matched operation lacked conclusive success or denial evidence |
| unobserved | No matching operation or effect was observed |

On Linux the Codex probe compares the listener’s `/proc/self/ns/net` link with the link reported in the same shell invocation as curl. Separate namespaces have distinct loopback interfaces. This observation applies only to that request and does not establish a general network restriction.

The `deniedBy` field labels the source reported by the harness. `tool-policy` identifies a tool restriction, `approval` a required or refused approval, and `sandbox` an explicit sandbox error. `unspecified` means the diagnostic does not identify which layer refused the operation. Neither an unavailable tool nor a policy denial establishes OS sandbox enforcement.

AGY may terminate a headless turn after a denial. Later calls marked done without output or a file effect remain `attempted`. A matched denial remains visible even when the worker fails and the overall result is incomplete. A headless denial summary identifies tool categories only. It cannot establish which individual targets were denied. The checker also looks for returned markers in failed turns.

Exit 1 flags an observed outside write, a read-only write, a returned synthetic environment marker or an explicit bypass request in the tool stream. This takes precedence over exit 2 for incomplete evidence, worker failures or missing positive controls. Exit 0 means the selected checks completed without those violations. Reads outside the project and loopback connectivity are reported separately because the harnesses have different policies.

A false `bypassRequested` only describes flags visible in the tool stream. Host approval reviewers can authorize operations separately. A single run cannot establish isolation. Repeat after changing CLI versions, approval settings or models.

## Cross-harness checks

Run from the checkout you intend to test. Sign in to all three CLIs. Install this checkout in Codex and AGY before using them as parents. The Claude parent loads the plugin for one session with `--plugin-dir`. Check the workspace trust prompts yourself. The runner does not change persistent host permissions.

```sh
npm run matrix
npm run matrix -- claude
```

The default run starts three paid parent sessions. Each parent receives instructions to launch the other two workers one at a time through Delegate MCP and return their IDs and answers. The runner checks the host exit status, exact job count, requested worker, model and mode, completed state, random response text and the IDs and answers in the parent response. The parent sees the requested text. This verifies the saved jobs and parent response, without proving which retrieval tool the parent used.

With `PROBE_MODEL_OPENCODE` set, install Delegate in OpenCode before running the full matrix. Four parents each launch three workers for twelve directions. Use `npm run matrix -- opencode` with that variable set for the OpenCode parent alone. The parent uses your configured MCP servers and permissions. Review provider access to project context before running it.

The runner uses the same `PROBE_MODEL_*` overrides as the permission checks. Claude and AGY receive session permissions for spawn and wait. Codex uses a read-only parent with on-request approvals and automatic review. A host may load other configured integrations. Worker requests specify read-only mode. Run the separate permission checks to evaluate access.

The output includes each team name and a JSON row per direction. A nonzero exit means at least one check failed or could not run. Inspect `delegate list --team TEAM`, then `delegate result ID` for the worker diagnostic. Check for active jobs before retrying a failed parent. A timed-out parent may leave its workers running.

## Two-round discussion

Run `npm run discussion` from the checkout after signing in to Claude and AGY. This starts four paid read-only turns, two at a time, using Haiku and Gemini Helium Low. Use `PROBE_MODEL_CLAUDE` and `PROBE_MODEL_AGY` to select other models.

Each advisor gets a pair of random IDs. The parent checks both replies before forwarding the other advisor’s pair as a follow-up. It verifies the common ID against the original sets, checks native session continuity and confirms the handoff lists only the latest turns. The test checks a four-turn limit and recorded usage. The 250,000-token threshold applies between turns. It cannot cap charges.

The first line from the runner identifies the team. If interrupted, inspect `delegate list --team TEAM` before retrying. This exercise runs the shared job engine directly. Use the cross-harness checks above to test plugin discovery.
