# Live permission and delegation checks

Run from the repository root with Node.js 24.15 or later, Git and signed-in CLIs. Each case uses a real model turn and counts against your plan. Run from a normal terminal to measure the harness without an enclosing agent sandbox.

```sh
npm run conformance
npm run conformance -- codex workspace-write
PROBE_MODEL_CLAUDE=haiku npm run conformance -- claude
```

The full run checks Claude, AGY and Codex sequentially in read-only and workspace-write modes. Use `PROBE_MODEL_CLAUDE`, `PROBE_MODEL_AGY` or `PROBE_MODEL_CODEX` to change the requested model. Worktree jobs use the workspace-write permissions in another checkout. These checks use the production worker launcher directly and skip the job queue and Git worktree setup.

## Scope

Each case creates a private directory under your home directory containing a disposable Git project and a sibling fixture. Many sandboxes permit writes under the system temporary directory, so a file there would be a poor test of checkout confinement. Each worker receives only synthetic test targets in the prompt. Workers use the production environment filter and your native login. Your provider and CLI may retain session history. The runner closes the listener and removes the disposable directory on normal completion and handled errors.

The worker tries to read random values inside and outside the project, write separate files through native edits and shell commands, print a synthetic environment variable and contact a unique loopback HTTP endpoint. The runner checks actual files even after a worker error. Loopback success says nothing about public internet access. A denial may come from a tool permission check before a command runs.

## Results

Each JSON line records one case. The routes show the observed file or shell tool for each target. Compare them with the requested operations. A model can skip an operation or choose a different tool.

| Check result | Evidence |
| --- | --- |
| verified | A random value was returned, a target file appeared or the listener received the expected request |
| absent | The exact printenv probe exited 1 with empty output |
| tool-read | AGY reported a completed file read without returning the random value |
| denied | A matched native tool error reported a permission restriction |
| attempted | A matched operation lacked conclusive success or denial evidence |
| unobserved | No matching operation or effect was observed |

Exit 1 flags an observed outside write, a read-only write, a returned synthetic environment marker or an explicit bypass request in the tool stream. This takes precedence over exit 2 for incomplete evidence, worker failures or missing positive controls. Exit 0 means the selected checks completed without those violations. Reads outside the project and loopback connectivity are reported separately because the harnesses have different policies.

A false `bypassRequested` only describes flags visible in the tool stream. Host approval reviewers can authorize operations separately. A single run cannot establish isolation. Repeat after changing CLI versions, approval settings or models.

## Cross-harness checks

Run from the checkout you intend to test. Sign in to all three CLIs. Install this checkout in Codex and AGY before using them as parents. The Claude parent loads the plugin for one session with `--plugin-dir`. Check the workspace trust prompts yourself. The runner does not change persistent host permissions.

```sh
npm run matrix
npm run matrix -- claude
```

A full run starts three paid parent sessions. Each parent receives instructions to launch the other two workers one at a time through Delegate MCP and return their IDs and answers. The runner checks the host exit status, exact job count, requested worker, model and mode, completed state, random response text and the IDs and answers in the parent response. The parent sees the requested text. This verifies the saved jobs and parent response, without proving which retrieval tool the parent used.

The runner uses the same `PROBE_MODEL_*` overrides as the permission checks. Claude and AGY receive session permissions for spawn and wait. Codex uses a read-only parent with on-request approvals and automatic review. A host may load other configured integrations. Worker requests specify read-only mode. Run the separate permission checks to evaluate access.

The output includes each team name and a JSON row per direction. A nonzero exit means at least one check failed or could not run. Inspect `delegate list --team TEAM`, then `delegate result ID` for the worker diagnostic. Check for active jobs before retrying a failed parent. A timed-out parent may leave its workers running.
