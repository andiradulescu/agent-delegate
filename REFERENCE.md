# Agent Delegate reference

Start with the [installation guide and example prompts](README.md). This reference covers the terminal CLI, MCP tools and how Delegate handles jobs.

- [Installation details](#installation-details) and [troubleshooting](#troubleshooting)
- [CLI and MCP commands](#commands)
- [Teams](#working-with-a-team), [handoffs](#continuing-from-another-parent) and [budgets](#team-limits)
- [Live corrections](#live-corrections-for-codex) and [queued follow-ups](#queued-follow-ups)
- [Verification](#verification), [rechecking a fix](#rechecking-a-fix) and [worktree cleanup](#worktree-cleanup)
- [Following a job](#following-a-job) and [wake-up](#waking-a-parent)
- [Models and permissions](#models-and-permissions), [worker environment](#worker-environment) and [telemetry](telemetry/README.md)
- [Development](#development) and [live checks](conformance/README.md)

## Installation details

Run setup commands from the Agent Delegate checkout. Run job commands in the project you want the agent to work on.

On Ubuntu, install Git, bubblewrap, socat and ripgrep before using Claude write modes. Claude refuses to launch if its required sandbox is unavailable. On Linux over SSH, sign in to AGY from the same session type you use for delegation. The Codex plugin forwards `SSH_CONNECTION` when present so AGY can select its SSH login storage. This variable contains client and server addresses and ports.

After updating the checkout, use `npm run setup -- upgrade codex` or substitute `claude` or `agy`. The command runs the host installer and compares the installed files with this checkout. AGY replaces the entire installed plugin directory. Keep local edits in your source checkout. Claude can load the source directory directly. Start a fresh session after upgrading.

Run `npm run setup -- check codex` to check the enabled version and plugin files without requesting an install. Use `delegate --version` to compare the terminal version. The CLI installs separately.

### OpenCode

Use OpenCode as a worker from any parent with Delegate installed. The commands below assume the [terminal CLI](#terminal) is installed. To try a free model, first check which IDs your CLI lists. Replace the example ID if needed. Send only data you trust the selected provider to process.

```sh
opencode --standalone models | grep -- '-free$'
delegate doctor opencode
delegate run opencode --model opencode/deepseek-v4.1-flash-free "No tools. Reply with the word ready."
```

With MCP, pass `agent: "opencode"` and the same `model` to `spawn_agent`. Use `provider/model` or `provider/model#variant`. With a named or saved model, `--effort` selects a variant instead of adding it to the ID yourself. Omitting the model uses your saved default or lets OpenCode choose, which can incur charges. Free models have usage limits. Delegate reports provider errors without switching models.

To delegate **from** OpenCode, run `npm run setup -- install opencode` and restart OpenCode. This registers the local Delegate MCP server in the global OpenCode config. Keep Node on PATH and this checkout in place. No skills are copied. The `check` and `upgrade` commands verify the registration points here. They refuse a disabled server or a different command under the same name. To remove it, delete the `mcp.servers.delegate` entry in your global OpenCode configuration and restart OpenCode.

Tested with OpenCode 2.6.7. Workers require standalone mode, structured permission diagnostics and the native session API.

### Manual setup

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

On first launch, Claude Code or AGY may ask whether you trust the workspace before the plugin starts. Review the exact project path in the host. Agent Delegate never grants trust or changes host permissions. A separate command approval may still appear for wake-ups.

### Terminal

```sh
npm install --global .
delegate agents
delegate --help
```

Or run `node plugins/delegate/src/cli.mjs` directly. Other MCP clients can start `node` with the absolute path to `plugins/delegate/src/mcp.mjs` as its sole argument over stdio.

## Working with a team

The [delegate skill](plugins/delegate/skills/delegate/SKILL.md) handles individual tasks. The [orchestrate skill](plugins/delegate/skills/orchestrate/SKILL.md) guides the parent through planning, independent recommendations, implementation, verification and review. The parent decides what to do next. A worker can finish after its parent exits. Use a wake subscription when the parent should continue automatically.

Run commands from the same project directory. Replace the sample IDs with those printed by the CLI.

```sh
delegate run codex --background --mode worktree --team login --role developer \
  --criterion "Expired sessions require login" --criterion "Valid sessions stay active" \
  "Fix the failing login test"
delegate list --team login
delegate wait JOB_ID
delegate run claude --inspect JOB_ID --role verifier "Check the login behavior against the spec"
delegate run agy --inspect JOB_ID --role reviewer "Review the changed files for regressions"
delegate check JOB_ID
```

If verification fails, run `delegate send JOB_ID "Address the verifier's finding about expired sessions"`. Repeat both inspections and `delegate check` with the returned developer ID. A worktree needs a commit before the integration check can pass. Review the diff before authorizing a commit.

Each follow-up gets a new job ID and reuses the native session. Continue from the latest turn. A cancelled or failed turn can be retried if the harness supplied a usable session ID. Check the files first. A worker may have written changes before it stopped.

### Two rounds of independent advice

Ask the parent to run a bounded discussion. For example, give it this task.

> Use Delegate with a fresh team name, a four-turn limit and a 100,000 reported token threshold. Have Claude and AGY independently inspect the cache invalidation logic in read-only mode. Ask each for a counterexample and a fix. Check both replies, then send each worker the strongest objection to its proposal. If they agree, challenge the assumption both rely on. Verify the disputed behavior yourself. Record your decision and evidence in the handoff.

The parent spends one turn per advisor in each round. If a launch fails, it still uses an admitted turn. Read the remaining budget before sending follow-ups. For a repeatable exercise with synthetic inputs, see [Two-round discussion](conformance/README.md#two-round-discussion).

### Continuing from another parent

Use a distinct team name for each task. Once the first job exists, record the goal, constraints and next step. From another terminal or harness on the same machine, open the same project directory and read the handoff.

```sh
delegate handoff login --note "Keep the public API unchanged. Check expired sessions next."
delegate handoff login --question "Which test covers an expired session?"
delegate handoff login
delegate handoff login --answer "login.test.ts covers expiry" --to QUESTION_ID
delegate handoff login --decision "Keep the existing cookie lifetime"
```

With MCP, call `team_handoff` with `cwd` and `team`. Add one of `note`, `decision`, `question` or `answer` to append an entry. An answer also needs `to` with the question ID. Each question accepts one answer. A parent records these entries explicitly. They stay in the local jobs database and never authorize actions or send messages to workers. Keep secrets out of them.

The handoff shows active jobs, latest turns and retry points. `canResume` indicates a recorded session eligible for a follow-up. The harness must still recognize that session. Read results by ID, confirm permissions and recheck the checkout before resuming. Use `delegate list --team login` for full history. Wake subscriptions stay with their original parent.

### Worker questions

For a team job that may need a decision, include this instruction in the task.

> If blocked, stop and return only one line starting with `DELEGATE_QUESTION: ` followed by your question.

The turn completes and releases its worker slot. Use a completion watch. Status, list and MCP activity show `needsAnswer: true` for the turn that asked. The question text stays in the result. Historical turns keep this flag after a reply. Use the team handoff to find the current turn before answering. CLI `run`, `result`, `wait` and foreground `send` return exit code 1 when an answer is needed.

```sh
delegate handoff login
delegate result JOB_ID
delegate send JOB_ID "Use the existing session lifetime. Continue with the agreed checks."
```

With MCP, read the result with `get_agent`, then use `send_message` with that job ID and the original `cwd`. Check the request against the authorized scope first. The reply consumes a new turn in the same session and keeps its permissions. Watch the returned job ID. A queued follow-up stops before launch if the worker asks a question. A handoff note alone cannot answer a worker.

### Team limits

Set either limit before launching workers or tighten it during the task. This example allows six jobs on team `login` and stops further launches once workers report 100,000 tokens.

```sh
delegate handoff login --max-turns 6 --max-tokens 100000
delegate handoff login --json
```

With MCP, pass positive integers as `maxTurns` and `maxTokens` to `team_handoff`. Read `budget` for current totals and `budget.blocked` for the reason further work cannot start. The limits apply to one project directory and team name across parent sessions. They persist locally and can only decrease. Untagged jobs, other teams and the parent’s own usage are outside this budget.

Every admitted job consumes one turn, including reviews, queued follow-ups, failures and cancellations. Rejected requests consume none. One turn can involve several model calls.

Delegate adds the input and output token counts reported in worker progress. Harnesses account for cached and reasoning tokens differently. The total cannot predict charges. A running job can exceed the threshold before it reports usage. Delegate checks again before starting queued work. Missing input or output counts from a finished worker block further launches when a token limit applies.

### Live corrections for Codex

The experimental `--steerable` option starts a fresh read-only Codex worker. Sign in once in a dedicated Codex home. Delegate runs native Codex login inside `~/.agent-delegate/codex`. Keep that directory and its parent private (mode 700). Leave out `config.toml` and do not link your regular credentials. Ordinary jobs still use your regular login.

```sh
delegate steering-login
delegate steering-login status
delegate run codex --background --steerable "Review session handling"
delegate logs JOB_ID
delegate steer JOB_ID --request-id focus-1 "Focus on refresh token expiry"
delegate wait JOB_ID
```

Wait for `steering-ready` in the activity log. With MCP, pass `steerable: true` to `spawn_agent`, check activity with `get_agent` and `after: 0`, then call `steer_agent` with the original `cwd`, job `id`, correction in `task` and optional `requestId`.

An `accepted` receipt confirms that Codex accepted input on the active turn. Check the final answer for compliance. The correction cannot undo earlier actions. It keeps the same job, deadline, budget turn and wake subscription. The supervisor remembers request IDs until the turn ends. Reusing an ID with different text returns `rejected`. If delivery is unknown, inspect the result before taking further action. Delegate never automatically retries or queues a correction.

Steerable jobs use Codex app-server over stdio and a local Unix socket under `~/.agent-delegate`. The worker checks its read-only sandbox and approval policy and refuses unexpected MCP servers before sending the task. Codex stores the session in the dedicated home. Follow-ups resume it through ordinary Codex exec and cannot be steered.

For Claude, AGY and OpenCode, use a queued follow-up. In local tests, a Claude ACP correction during final text generation produced two native results under one response. AGY returned separate turn completions for concurrent prompts. Delegate counts each queued follow-up as a separate turn.

### Queued follow-ups

```sh
delegate send JOB_ID --queue "After this turn, check the expired-session case too"
```

Set `queue` to `true` on MCP `send_message` for the same behavior. The call returns a separate job ID immediately. Wait on or watch that ID. One follow-up can wait per active worker. It inherits the session, mode, checkout and criteria after the preceding turn completes. Completion alone does not establish that checks passed. Wait for the evidence before requesting work that depends on a verdict.

The next worker deadline starts when its turn starts. Cancelling the queued ID leaves the current turn running. Cancelling the current turn cancels the waiting message. A failed turn or missing session prevents launch. By default the waiting process keeps the message in memory. Losing that process loses the instruction.

### Recoverable follow-ups

Use `delegate send JOB_ID --queue --durable "task"` or set both `queue` and `durable` to true on MCP `send_message` to survive loss of the waiting process. This stores the pending task **in plaintext** in `~/.agent-delegate/jobs.db`. Keep secrets out of it. Delegate deletes the row when the job leaves the queue, before launching the harness. Database journals and backups may retain copies.

If the waiting process disappears, check `delegate status QUEUED_ID` or `get_agent`. Once the heartbeat is stale and the owner and process group are gone, the event becomes `queue-interrupted`. The job still reserves its slot and checkout. Review the project, permissions and current login before continuing.

- Resume with `delegate recover QUEUED_ID` or MCP `recover_queue` with the original `cwd` and queued `id`. Recovery uses the same ID, mode, budget turn and predecessor. The new supervisor uses the current environment and login.
- Discard with `delegate cancel QUEUED_ID`.

Recovery is explicit. Delegate refuses replay once the job has entered the running state, even if the harness never started. Inspect the result and workspace before deciding how to proceed.

### Verification

Repeat `--criterion` or pass an ordered `criteria` array to MCP `spawn_agent`. Delegate saves these checks with the job and sends them to follow-ups and inspections. Keep secrets out of the criteria. Use `--inspect` with the latest completed developer job ID from either write mode. Add `--role verifier` to get an `assessment` with evidence and a status for each numbered check, starting at 1. Incomplete or malformed reports count as `unverified`.

A completed worker can report a failed check. Read the evidence and run any missing checks. The CLI returns a nonzero exit code for failed or unverified criteria and for stale or unavailable inspections. MCP callers should require `freshness: current` and check every assessment row for `pass`. Use `delegate result REVIEW_ID --json` or `get_agent` by ID before integration. Job lists and activity logs do not recheck the checkout.

Delegate records the Git baseline and final revision for each successful write turn. `changedPaths` covers observed differences during that turn, including concurrent edits. It cannot establish authorship. Inspections require a recorded revision. A job with `revisionError` needs manual review.

Delegate compares HEAD, staging state and Git-visible dirty and untracked files across the checkout at inspection start, finish and result retrieval. Git index flags that hide tracked edits (`assume-unchanged` or `skip-worktree`) make verification unavailable, including in sparse checkouts that use them. A mismatch invalidates the assessment. The raw answer remains available as history. These checks do not lock the checkout, cover ignored files or detect changes undone between checks.

### Rechecking a fix

Run `delegate check JOB_ID` on the latest **developer** turn. With MCP, pass its ID and the original project directory to `check_agent`. Each check shows current verifier evidence and earlier failed inspection IDs from the same developer session. Use `delegate result ID --json` to read a historical report.

After a fix, start fresh inspections with the new developer ID. Missing evidence counts as unverified. Any current failure takes precedence over a pass. An active inspection blocks the check. A failed or cancelled inspection remains visible and needs a completed inspection in the same role. Read free-form reviews yourself. Delegate cannot decide whether their findings are resolved.

The CLI exits nonzero for blockers. For worktrees it also checks that both checkouts are clean, the original HEAD still matches the starting commit and the worktree has commits descending from that base. A clean report covers those checks only. Inspect the diff, run integration tests and obtain authorization before merging. The command never merges or removes files.

### Worktree cleanup

After integration, run these commands from the original project with the latest completed developer job ID. Review the path and commit IDs before applying.

```sh
delegate cleanup JOB_ID
delegate cleanup JOB_ID --apply
```

With MCP, call `cleanup_worktree` with `cwd` and `id` to preview. Set `apply` to the boolean `true` only with explicit permission. Cleanup keeps the branch and job history. Removed sessions cannot resume.

The linked checkout must still match the recorded clean delivery on its original Delegate branch. The current branch in the original checkout must contain that commit in its history. Squash merges, rebases or commits made after delivery may require manual inspection and cleanup.

Cleanup refuses locked worktrees, hidden index entries, local changes, untracked or ignored files and conflicting Delegate jobs. Stop external writers first. Delegate cannot lock out editors or other Git processes. It runs `git worktree remove` without force.

## Attaching Git diffs

Use a fresh read-only job when the reviewer needs the exact patch. Only Codex workers have a shell in read-only mode. Delegate runs Git locally and sends the selected patches to the worker in its task. Reviewers may also read other project files for context. Codex does this with read-only commands, the other workers with their file tools. They see the current checkout, which can differ from the reviewed commits. Attach files with `--context` when a reviewer must see them. Check the changes for sensitive material before sharing them with a provider.

```sh
delegate run claude --diff working "Review my tracked edits"
delegate run agy --diff api:main..HEAD --diff web:HEAD~1..HEAD "Check the API contract"
```

In MCP, pass `diffs: ["api:main..HEAD", "web:HEAD~1..HEAD"]` to `spawn_agent`. Each repository must be the project root or a repository under it. Omit the prefix at the root. Use two commits, branches or tags separated by `..` for a direct comparison. Delegate resolves them when the job starts and includes the commit IDs with the patch. Use full IDs for a fixed baseline. `working` compares HEAD with the tracked working tree, including staged edits and excluding untracked files.

Read `reviewedDiffs` on a completed job to see each resolved `base` and `head`. For `working`, `head` is null and a fingerprint identifies the patch. Results, waits and wake deliveries recheck the original ranges, including on follow-ups. A moved ref or changed patch is `stale`. A missing repository or ref is `unavailable`. Fixed commit IDs remain current when the branch moves. Freshness covers only the requested comparisons. The CLI exits nonzero for stale or unavailable results. Use `--json` to see the historical answer.

To limit a patch, repeat `--file` after the corresponding `--diff`. Each path must name a changed file relative to that repository. Delegate treats names literally and rejects directories and missing changes. The selection limits the attached patch. The worker retains its normal read permissions.

```sh
delegate run agy --diff api:working --file src/routes.js --diff web:main..HEAD --file src/client.js "Check compatibility"
```

The equivalent MCP argument is `diffs: [{"range":"api:working","files":["src/routes.js"]},{"range":"web:main..HEAD","files":["src/client.js"]}]`.

To attach whole files next to a patch, repeat `--context` after the corresponding `--diff`, for example `delegate run agy --diff api:main..HEAD --context src/helper.js "Check compatibility"`, or pass `diffs: [{"range":"api:main..HEAD","context":["src/helper.js"]}]` in MCP. Context paths follow the same literal repository-relative rules and may name unchanged files, read from the range head commit or from disk for `working` (including untracked files, excluding symlinks and files outside the repository). Editing a `working` context file marks the review `stale`, removing it `unavailable`.

Delegate normally sends the whole task inline, including selected patches. A live AGY 1.6.7 test exposed only 191,583 bytes of a larger prompt to the model. Above that measured size Delegate gives AGY a private temporary directory with numbered text files using its session-only `--add-dir` option. This covers patches, text piped on stdin, ordinary tasks and follow-ups. Each file fits AGY's read limits of 46,080 bytes and 800 lines. Allow the worker to use `read_file` for these pages. Delegate requires a completed full-file read of every page and removes the directory after the run. An abrupt supervisor exit can leave temporary files behind. Native clients and providers may retain session content.

Input limits of the other workers have not been measured. Successful delivery cannot establish how much the model considered. Node's string capacity, available memory and the worker's context window still apply. Narrow the selection for very large changes. An empty range, binary patch or invalid UTF-8 fails before launch. OpenCode also excludes paths matching `*.env*`. Use `inspect` separately for revision checks on a completed implementation.

## Commands

| MCP tool | CLI | Purpose |
| --- | --- | --- |
| `list_agents` | `delegate agents` | Check installed CLI versions and read-only tool access |
| `spawn_agent` | `delegate run AGENT --background "task"` | Start a worker |
| `team_handoff` | `delegate handoff TEAM` | Recover current turns, decisions and open questions |
| `get_agent` | `delegate list` | List job summaries without answer text |
| `get_agent` with `id` | `delegate result ID` | Read one job’s final answer or failure |
| `check_agent` | `delegate check ID` | Check developer evidence and integration blockers |
| `cleanup_worktree` | `delegate cleanup ID [--apply]` | Preview or remove an integrated worktree |
| `wait_agent` | `delegate wait ID [ID...]` | Wait for all requested turns |
| `steer_agent` | `delegate steer ID "correction"` | Correct an active steerable Codex job |
| `send_message` | `delegate send ID [--queue [--durable]] "task"` | Continue a session or queue a follow-up |
| `recover_queue` | `delegate recover QUEUED_ID` | Resume a durable follow-up after the waiting process was lost |
| `watch_agent` | `delegate watch ID [ID...]` | Arm a host notification or print a one-shot terminal event |
| `cancel_agent` | `delegate cancel ID` | Request termination of the worker group |

Pass the absolute project directory as `cwd` to each MCP operation except `list_agents`. The plugin accepts up to two active workers across projects. Jobs in one Git checkout or overlapping directories can run together only if both are read-only. Separate non-overlapping worktrees can run independently. Use the original project directory for job lookup and follow-ups.

If a supervisor disappears and a worker group still exists, the job shows `supervisor-lost` after the heartbeat expires. It keeps its checkout and worker slot. Cancellation and deadlines need a live supervisor. Recovery never kills a process based on a recorded ID. Once the groups exit, the next status check marks the job failed. Inspect the checkout before retrying. Processes that detach into another group can escape this check.

Use `--json` for scripts. Pipe a task on stdin with `git diff | delegate run claude -`. The default worker deadline is 1,800 seconds. A wait returns current state after 30 seconds and leaves unfinished jobs running. Override either with `--timeout SECONDS`. The CLI exits nonzero for failed or cancelled results and incomplete waits.

## Checking the installation

Run `delegate doctor` for all four workers or `delegate doctor claude` for one. Add `--json` for scripts. The command checks versions, native login status and advertised worker flags without starting model turns. It returns a nonzero exit code for a missing CLI, missing flags, missing login or an unverified check. Use the single-worker form if you only have one CLI. OpenCode reports `provider-specific` because login requirements vary by model. The diagnostic does not establish model access or quota. Over SSH on macOS, if Claude or agy reports `signed-out` and the login keychain is locked, doctor reports `unverified`. Check from a desktop session because jobs started from this SSH session may fail to sign in.

### Troubleshooting

| Symptom | Next check |
| --- | --- |
| Delegate tools are missing | Run `npm run setup -- check HOST` with the parent CLI name. Restart the host and review workspace trust for the project. |
| Codex lists only its own models for an OpenCode request | Check that the parent used `mcp__delegate__spawn_agent`. Codex has a separate built-in `spawn_agent`. Start a fresh session with the same home as the plugin installation. |
| A worker is signed in but cannot start | Check `delegate result ID` for the native error. Confirm model access and quota with that CLI. |
| A worker reports a denied tool | Inspect partial changes. Confirm that the task fits the worker mode and that the target belongs to its checkout. |
| Verification is unavailable | Read `revisionError` on the developer job. Check Git status and look for lowercase or `S` tags in `git ls-files -v`. Use a full checkout for verification. |
| A correction cannot connect | Check for `steering-ready` in the logs and confirm that the original job is still running. Steering uses a separate login. |
| No parent notification arrives | Use `delegate wait ID` and check the host requirements under [Waking a parent](#waking-a-parent). |
| The host reports the right version but files differ | Check the marketplace path, upgrade that host from the intended checkout and start a fresh session. |

## Following a job

```sh
delegate status JOB_ID
delegate logs JOB_ID --follow
delegate logs JOB_ID --json
```

Status shows the latest activity. Logs begin at the first recorded event. Add `--follow` to continue until the job ends. Ctrl-C stops the viewer and leaves the worker running. JSON logs emit one object per line. Use `delegate result JOB_ID` for the final answer or failure.

For running jobs, `get_agent` with an ID and `wait_agent` include the latest activity in `latest`. AGY's `responding` events record incoming response text at most once every five seconds during continuous output. The log stores only the timestamp and event type. A supervisor heartbeat advances `updated` even when the worker is silent.

For a full log, call `get_agent` with `cwd`, `id` and `after: 0`. Each response includes status, the latest event and up to 100 events. Use the last returned `events` entry's `seq` as the next cursor. Drain pages while `more` is true. When `active` is false and no pages remain, the log is complete.

The local job database records lifecycle transitions, tool categories, reported failures and token counts when available. It excludes prompts, arguments, file contents and answers from the activity log. Results remain separately accessible. Historical jobs have no backfilled events. Hosts report tool failures and cached tokens differently. Counts are provider reports and do not determine cost.

## Waking a parent

> Ask AGY to implement the fix in a worktree. Wake this conversation when it finishes, inspect the diff and run the acceptance checks.

Use `watch_agent` after `spawn_agent` or `send_message`. Supply the original absolute `cwd`, a list of explicit job `ids` and a `policy`. The plugin stores subscriptions with the jobs in SQLite. A job that finishes before registration still qualifies. No subscription is created by default.

| Policy | Delivery |
| --- | --- |
| `on-completion` | One job succeeds or fails |
| `on-failure` | One job fails, including a worker deadline |
| `when-all-finished` | All specified jobs finish, in one notification |
| `never` | Disarm the pending subscription for that set in this session |

Cancelling a watched job suppresses the pending group event. Disarming a watch leaves workers running. An event already handed to a host may still arrive. Each follow-up has its own job ID.

**Codex** supplies the thread ID on the MCP call. The supervisor uses `codex queue --resume` for that thread, which can start a new paid turn even after the original CLI exits. A queue receipt does not guarantee resumption. The daemon must be available and the resumed agent needs access to the plugin. If per-call identity is missing, use `wait_agent`.

**Claude Code and AGY** receive a command from `watch_agent`. Run it once in the originating interactive session using Claude Monitor or AGY's non-daemon background command tool. Keep that session and its MCP server running. The server writes a one-time signal to a private temporary directory. The command reads only job IDs and statuses. If the sandbox blocks it, use `wait_agent` without bypassing the sandbox. When a host reports command completion without an event, check the job status. Use `wait_agent` for headless parents or if native tools cannot start. See the [host instructions](plugins/delegate/skills/delegate/wake.md).

**OpenCode** parents use `wait_agent` with the original project directory and job IDs. Automatic wake-up is unavailable.

**Terminal** users can run `delegate watch ID` or `delegate watch ID1 ID2` from the project directory. The command waits for one event and prints only IDs, statuses and fixed instructions. Use `--policy on-failure` to stay silent on success. A standalone command does not address a Codex conversation.

After a notification, call `get_agent` with `cwd` and `event` to claim the results once. A duplicate receipt returns `duplicate: true`. If a session is interrupted, read the individual jobs before taking more action. For Codex, repeating the same watch in the originating thread checks its saved state. Delivery retries cover transient process launch failures. Ambiguous queue outcomes are never resent automatically. A crash during delivery may require manual reconciliation. After an MCP restart, check the saved job IDs and register another watch for unfinished work.

## Models and permissions

Use `--model` and `--effort` with values accepted by the worker CLI. Omit them to use your [saved default](#saved-defaults) or, without one, the worker's own. No model catalog is bundled. Some AGY model IDs include effort. The requested model and any models reported by the harness are separate fields in JSON.

Text results show a line such as `Ran MODEL, effort LEVEL`. In JSON, `model` and `effort` are the requested values, `modelsUsed` and `effortUsed` are the values the worker reported. An empty `modelsUsed` means the worker ran and its model is unknown. Claude and AGY do not report effort. Codex omits both from its events, so Delegate reads them from the session file Codex writes. Codex records an effort only when one was set. OpenCode reports its variant as the effort.

### Saved defaults

Defaults are optional. Without them each worker uses its own.

Codex jobs do not read the model or effort in your `~/.codex/config.toml`, because Delegate starts Codex without the user configuration. Without a named or saved value they use the built-in Codex default. Save a default here if you want your usual Codex choice.

```sh
delegate defaults codex --model MODEL --effort high
delegate defaults codex --review --model REVIEW_MODEL
delegate defaults
delegate defaults codex --review --clear
```

The order is the value named for the task, the review default, the general default, then the worker's own default. The review default applies to jobs with `--diff`, `--inspect` or the role `reviewer`. A saved effort is ignored when a more specific level names the model. Saving replaces both values at that level. `--clear` without `--review` removes both levels. Follow-ups keep the model of their job. MCP jobs use the same defaults, and `list_agents` shows them. They are stored in `~/.agent-delegate/defaults.json`.

| Mode | Scope |
| --- | --- |
| `read-only` | Default. Claude and OpenCode get read, glob and grep tools. AGY denies commands, writes and MCP. Codex uses its read-only sandbox. |
| `workspace-write` | Authorize changes in the current checkout using the worker's native edit permissions. |
| `worktree` | Create a branch and Git worktree from HEAD. Uncommitted edits are excluded. Review with `--inspect ID` from the original directory. |

Codex workers set `approval_policy="never"` and select the user as reviewer on every turn, including resumes. This prevents unattended approval of out-of-project patches. Codex may still read outside the checkout, access inherited environment variables and reach loopback services.

AGY workers request review for commands and use `accept-edits` for implementation. Headless workers cannot answer permission prompts. Agent Delegate marks a turn as failed if Claude, AGY or OpenCode reports denied actions, even when the CLI exits successfully. Check the checkout for partial edits before retrying.

OpenCode workers run in standalone mode with an isolated configuration and the native credential and session store. Delegate verifies the worker's permission rules before sending the prompt. Write modes allow native edits in the checkout. OpenCode interprets `*`, `?` and backslashes as pattern syntax, so Delegate refuses write mode when the checkout path contains those characters or is the filesystem root.

The policy denies shell commands, external directories, MCP and nested delegation. These rules operate at the tool level. They provide no OS sandbox. Assign test execution and commits to the parent or another authorized worker. Project and personal OpenCode settings such as custom provider definitions may be unavailable.

A worker's effective access depends on native file tools, shell restrictions and host approval policies. Use the [live permission checks](conformance/README.md) to measure access on your installation before relying on a mode.

Worktrees and branches remain for inspection. Delegate never merges or cleans up automatically.

Workers use Claude print mode, Codex exec or app-server, AGY stream JSON or OpenCode run. Codex workers disable plugin discovery. Exec skips user config and steering requires a dedicated home without a config file. Claude read-only workers use restricted mode. AGY uses an embedded server. Worker defaults may therefore differ from an interactive session.

### Worker environment

Delegate filters the environment before launching the supervisor, worker, diagnostics and Codex wake command. Workers receive common operating system, locale, proxy, CA certificate and toolchain settings. Claude and Codex receive their own provider settings. AGY receives SSH session metadata. The [exact list](plugins/delegate/src/environment.mjs) also shows which settings the supervisor needs for wake delivery and telemetry.

To pass additional variables, list their names in `DELEGATE_ENV_CLAUDE`, `DELEGATE_ENV_CODEX`, `DELEGATE_ENV_AGY` or `DELEGATE_ENV_OPENCODE` in the launching environment. For example, a Claude setup using an AWS profile can run this check.

```sh
DELEGATE_ENV_CLAUDE=AWS_PROFILE,AWS_REGION delegate doctor claude
```

Set the same names for actual launches. With MCP, the host must supply both the list and the named variables to the server. Wildcards, assignments and Delegate controls are rejected. Only pass values you trust the worker and its tools to read. Provider tokens, authenticated proxies and custom headers can contain secrets. Shell startup files, project hooks and native CLI settings can load additional values. Environment filtering does not restrict filesystem or network access.

Only use trusted projects and clients. The server runs with your OS identity and accepts an absolute project path from the host. A worktree does not isolate credentials, hooks, network access or other files. Workers can use existing provider accounts and read files accessible to their native tools. The plugin blocks recursive use of its own tools in child processes. It cannot police unrelated tools or programs.

Job state and final answers are local in `~/.agent-delegate/jobs.db`. Native harnesses retain their own histories. The optional [OTLP forwarder](telemetry/README.md) records delivery metadata separately. OpenCode reports activity and token counts through its event stream. Delegate does not configure an OpenCode OTLP exporter. No forwarder starts on plugin installation.

## Development

Run `npm test` with loopback access. The tests exercise parsing, argument construction, CLI errors, persistent history, MCP negotiation and HTTP forwarding without paid model calls. The [live checks](conformance/README.md) use real model turns. Run `npm run conformance` to probe access and `npm run matrix` to check delegation between Claude, Codex and AGY. Set `PROBE_MODEL_OPENCODE` to a provider/model ID to include OpenCode and check all twelve directions.

[MIT license](LICENSE)
