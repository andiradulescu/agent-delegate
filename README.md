# Agent Delegate

Ask Claude to review a diff from inside Codex, or ask Codex to fix a bug from inside Claude Code. Stay in the same conversation for the answer and follow-ups.

> Use Delegate to send Claude my current diff for review. Ask for regressions with file names and line numbers. Check each finding yourself and tell me which ones to fix. Don't edit anything.

Delegate works between any two of **Claude Code, Codex, Antigravity and OpenCode**. It runs their command-line tools (CLIs) on your machine using your existing accounts.

## Install

You need macOS or Linux, Git, [Node.js](https://nodejs.org/en/download) 24.15 or later with npm, and the two agents you want to use. [Missing an agent or a login?](#install-and-sign-in-to-an-agent)

**1. Get Delegate.** Clone it once, outside the project you'll work on. Keep this folder in place. There are no npm dependencies to install.

```sh
git clone https://github.com/andiradulescu/agent-delegate.git
cd agent-delegate
```

**2. Choose where you'll type your prompts.** Run just the command for that CLI. To ask Claude from Codex, install Delegate in Codex. Claude only needs its CLI and login.

| I type my prompts in | Run from the `agent-delegate` folder |
| --- | --- |
| Codex | `npm run setup -- install codex` |
| Claude Code | `npm run setup -- install claude` |
| Antigravity | `npm run setup -- install agy` |
| OpenCode | `npm run setup -- install opencode` |

**3. Check the agent you'll ask for help.** Replace `claude` with `codex`, `agy` or `opencode` as needed.

```sh
npm run doctor -- claude
```

Look for `signed-in` and `flags-present`. OpenCode reports `provider-specific` because each provider handles login separately. This check uses no model calls.

**4. Open your own project.** Start a fresh session in the CLI you chose in step 2. Try this prompt, swapping in the agent you chose in step 3.

> Use Delegate to ask Claude how to run this project's tests. Have it check the README against the actual scripts. Wait for its answer and give me the exact commands.

Delegated tasks use the selected provider's quota and may cost money. Only share projects and prompts that you're comfortable sending to that provider.

## Install and sign in to an agent

Skip the tools you already use. Run the commands for the ones you need in a terminal, then [continue setup](#install). The links open each tool's official guide.

| Agent | Install on macOS or Linux | Sign in |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/quickstart) | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login` |
| [Codex](https://developers.openai.com/codex/cli/) | `npm install -g @openai/codex` | `codex login` |
| [Antigravity](https://antigravity.google/docs/getting-started/?tab=cli) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy login` |
| [OpenCode](https://opencode.ai/docs/) | `npm install -g @opencode/cli` | `opencode auth login` if your provider requires it |

If your shell can't find a newly installed CLI, open a fresh terminal and try its version command, for example `claude --version`. On Linux, check the [additional requirements](REFERENCE.md#installation-details) before asking Claude to edit files.

## Do I need to choose a model?

**No.** Name the agent and it will use your saved default, or its CLI default if you saved none. Every completed job shows the model that ran or says that it is unknown. If cost or reasoning effort matters, give the exact model ID or alias that CLI accepts. This choice applies to the agent you call. It leaves your current chat's model alone.

To save a default, and optionally a different one for reviews, run `delegate defaults codex --model ID` or `delegate defaults codex --review --model ID`. See [saved defaults](REFERENCE.md#saved-defaults).

> Use Delegate to ask Claude with the `haiku` model for a quick review of the error messages in this diff. Return the three most confusing ones and suggest replacements.

> Ask Codex through Delegate to trace the failing test. Use model `gpt-5.6-luna` with low effort. If that model is unavailable, stop and tell me.

For OpenCode, run `opencode --standalone models` and copy a `provider/model` ID. To try a free model, look for a name ending in `-free` and use it explicitly. Availability and limits change.

## Prompts to try

**Review a change across two repositories** from their parent folder.

> Use Delegate to have Antigravity review the last commit in both `api` and `web`. Attach both Git diffs. Look for cases where the client and server disagree. Keep the review read-only.

**Continue a review** in the same conversation.

> Send that same Claude reviewer a follow-up. I fixed the timeout. Ask it to check whether a cancelled request can still update the cache.

**Get two independent opinions** and ask your current agent to resolve disagreements.

> Use Delegate to ask Claude and Antigravity independently whether this migration can run while the old service is still live. Have each give one failure scenario. Check their claims against the code and recommend a rollout order.

**Delegate a fix** while keeping your current checkout untouched.

> Use Delegate to have Codex fix the failing login test in a separate Git worktree. Expired sessions must return to sign-in. Valid sessions must stay active. Ask Claude to verify both cases against the change. Show me the diff and test results before merging anything.

Tasks default to read-only. Say “edit this checkout” to allow changes here, or “use a separate worktree” to start from the last commit without your uncommitted edits. Delegate never merges automatically. A worktree separates files, but it doesn't isolate credentials. [Agent permissions vary](REFERENCE.md#models-and-permissions).

## Updates and troubleshooting

Run these commands from the `agent-delegate` folder. Replace `codex` with the CLI you chose in step 2.

- **Missing tools?** Run `npm run setup -- check codex` and restart the app. In Codex, ask for the Delegate plugin explicitly if it tries to use its built-in subagents.
- **Updating?** Run `git pull --ff-only`, then `npm run setup -- upgrade codex` and start a fresh session.
- **Prefer the terminal?** [Install the optional `delegate` command](REFERENCE.md#terminal) to start jobs and follow up from a shell.

[Full reference](REFERENCE.md) · [Troubleshooting](REFERENCE.md#troubleshooting) · [Development and tests](REFERENCE.md#development) · [MIT license](LICENSE)
