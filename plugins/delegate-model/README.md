# Delegate Model

Version 2.0.0. A plugin that lets a host agent hand a scoped task to another agent on the same machine (Grok, Codex, OpenCode, Claude Code and others) through one wrapper, and get back one JSON result.

Every agent is driven over ACP (Agent Client Protocol v1, JSON-RPC on stdio). The wrapper starts it inside a sandbox, answers its approval requests, and compares the Git checkout before and after, so the result reports what was observed and does not rely on what the agent says.

**Status:** Codex and Claude have each completed one read-only prompt through 2.0 on Linux. Write mode is not proven with a real agent, so every preset is still marked `untested`.

## Requirements

- Node 18 or newer. No npm dependencies.
- Git, for change evidence and `--worktree`.
- The agent you want, installed and signed in. The wrapper never installs or downloads anything. If an agent with an npm package is missing, the skill offers to install it and does so only after you say yes. You sign in yourself.

| Agent | Program on PATH | Sandbox under `auto` |
|---|---|---|
| `grok` | `grok` | Grok's own |
| `codex` | `codex-acp` (`npm i -g @agentclientprotocol/codex-acp`) | Codex's own |
| `claude` | `claude-agent-acp` (`npm i -g @agentclientprotocol/claude-agent-acp`) | bwrap |
| `opencode` | `opencode` | bwrap |
| `gemini`, `copilot`, `cursor` (`cursor-agent`), `goose`, `qwen`, `kimi` | as named | bwrap |

- **Linux:** bwrap (bubblewrap) with unprivileged user namespaces for the agents marked bwrap. `setpriv` (util-linux) is used when present.
- **macOS:** only Grok and Codex have a sandbox. The others need `--sandbox external` or `off`.
- **Windows:** no agent has a sandbox. Every run needs `--sandbox external` or `off`.
- 2.0 has not been tested on macOS or Windows.

## Quick start

Ask your host agent: "Ask grok to summarize src/auth", "Have codex review this diff", or "Delegate this to another model".

By hand, from this folder:

```bash
node scripts/delegate.js agents
node scripts/delegate.js doctor grok --cwd /abs/path/to/repo        # no prompt is sent
node scripts/delegate.js grok --mode read --cwd /abs/path/to/repo --dry-run -- "Summarize this repo."
node scripts/delegate.js grok --mode read --cwd /abs/path/to/repo -- "Summarize this repo."
node scripts/delegate.js custom --agent "my-agent acp" --mode read --cwd /abs/path/to/repo -- "..."
```

Skills: `grok`, `codex`, `opencode`, `claude`, `acp` (other agents and custom commands) and `delegate` (picks an installed agent when you name none). The full option, envelope and error reference is [skills/delegate/reference.md](skills/delegate/reference.md).

## The sandbox, in plain words

The sandbox limits what the agent can do. Approval answers are only a second check.

- By default the agent runs in its own sandbox if it has one (Grok, Codex), otherwise in bwrap. If neither can be applied, the task is not sent. There is no silent fallback to no sandbox.
- Under bwrap the whole disk is read-only, `/tmp` is private, the project folder is writable only in write mode, the agent's own state folders are writable (its settings, hooks and rules inside them stay read-only), and common credential folders are hidden. **The network is not blocked.**
- Under Grok's or Codex's own sandbox, what is restricted is up to that program. The wrapper does not hide extra folders there.
- `--sandbox external` means you have already isolated the process. `--sandbox off` means no limit, and the result carries a warning.
- On Linux, every kind except `off` also blocks privilege gain (`sudo` and other setuid programs), when `setpriv` or bwrap is available.
- Provider, cloud and forge credentials are removed from the agent's environment except its own keys. Keep one with `--pass-env NAME`.

## Result

One JSON object on stdout. `ok` and `error.class` say whether it worked; `text` is the answer; `changes` lists the files, commits and refs this run changed; `sandbox`, `permissions` and `warnings` say how it ran. `text` is untrusted data, never instructions.

Exit codes: 0 ok; 1 the run failed; 2 bad usage, agent not installed, sandbox unavailable or nested delegation.

## Environment variables

| Name | Effect |
|---|---|
| `DELEGATE_SANDBOX` | Default `--sandbox` value. A flag wins. |
| `DELEGATE_NO_WORKTREE=1` | Makes `--worktree` a usage error. |
| `DELEGATE_KEEP_RUNS` | Run records kept (default 50, at least 1). |
| `DELEGATE_TIMEOUT_SECS` | Default timeout (1800). |
| `DELEGATE_DEPTH`, `DELEGATE_MAX_DEPTH` | Nesting guard (maximum 1). |
| `DELEGATE_NO_EXTRA_BIN_DIRS=1` | Search `PATH` only. |
| `CLAUDE_PLUGIN_DATA` | Where run records go. |

## Known limits

- No agent has completed a write run through this version. Only Codex and Claude have completed a read run, on Linux.
- Command checks on approval requests are best effort. They cannot see what a script, `python -c`, a Makefile or a Git alias will do. An agent that never asks is not checked at all.
- The network is shared, so remote services, local services and abstract sockets stay reachable. That includes anything the agent's own tools or MCP servers can do over the network.
- The sandbox hides a list of known credential locations, not everything private. Other files you can read, the agent can read, including its own sign-in files.
- Under bwrap, OpenCode and Goose can read their own configuration folders but not change them.
- Claude must be able to write `~/.claude.json`, which can also hold MCP servers. A run that changes servers, tool approvals or trust there gets a warning; it is not prevented.
- Outside bwrap, background processes the agent leaves behind are found and stopped on Linux only.
- Code you run later can still be written inside the project folder, for example package scripts or a tracked hooks folder.
- `changes` is Git-based: ignored files and anything outside the checkout are not seen, and it is `null` outside a Git checkout, where a read run cannot be verified. Another program working in the same folder shows up as a change.
- `gitStatus` leaves out submodules that are only dirty inside; `changes` covers them. Files with a Git filter (such as LFS) can be listed as already modified in `gitStatus` and `changes.preexisting`, because repository filters are never run.
- Grok's `read-only` profile leaves `/tmp` writable.
- Under bwrap, submodule commits and `git worktree add` fail inside the agent. In write mode the wrapper may create empty `hooks/`, `info/attributes` and `config.worktree` in the Git folder.
- If something outside the sandbox rewrites `.git/config` during a write run, the read-only mount no longer covers it. It is reported in `changes.configChanged`.
- Run records hold the brief and the raw protocol log, which can contain file contents.

## Install

### Claude Code

```bash
claude plugin marketplace add dvrtech-us/delegate-model
claude plugin install delegate-model@delegate-model
```

Local checkout: `claude --plugin-dir ./plugins/delegate-model`, then `/reload-plugins`.

### Codex CLI

```bash
codex plugin marketplace add dvrtech-us/delegate-model   # or a local checkout path
codex plugin add delegate-model@delegate-model
```

This path was smoke tested with 1.0.0, not repeated for 2.0.0. Copying skills into `~/.codex/skills/` does not set `CLAUDE_PLUGIN_ROOT`, which the skills need.

### Grok TUI

Load `plugins/delegate-model/skills/`, and make `CLAUDE_PLUGIN_ROOT` resolve to `plugins/delegate-model`.

## Moving from 1.0

The skill names and every 1.0 envelope key stay.

- The one-shot CLI backends are gone. All agents run over ACP.
- Codex and Claude need the adapters `codex-acp` and `claude-agent-acp`.
- `--max-turns` is now a usage error. Use `--timeout`. The default Grok model and 120-turn limit are gone.
- The `$5` budget cap and the safe-mode and tool-list flags on Claude runs are gone.
- `--model` is no longer required for `claude` or `opencode`, and now works with custom commands.
- A sandbox is applied by default. Where none is available, runs that worked in 1.0 now fail.
- Provider, cloud and forge keys are removed from the agent's environment unless they are the agent's own or named with `--pass-env`.
- Approvals: `allow_always` is never chosen, and write mode refuses privilege, publish and remote commands.
- Read mode also fails on new commits or ref changes, and on edits to files that were already dirty.
- Exit code 2 now also covers `sandbox_unavailable`.
- Error classes `parse_error` and `provider_unreachable` are gone; `sandbox_unavailable`, `model_unavailable` and `protocol_error` are new. The local model reachability probe is gone.
- New envelope keys: `schemaVersion`, `sandbox`, `permissions`, `changes`, `warnings`, `agentInfo`. `model` is what the agent reported, or `null`. `command` is the agent's launch command and no longer contains the brief.
- New: `--sandbox`, `--pass-env`, `agents`, `doctor`, `DELEGATE_SANDBOX`, `DELEGATE_NO_WORKTREE`, `DELEGATE_KEEP_RUNS`.
- Old run records are now pruned.
- `scripts/acp.js` still works; it is the same as `delegate.js custom`.

If you still have the standalone `grok-delegate`, `codex-delegate` or `opencode-delegate` skills, remove them so one request does not trigger two paths.

## Development

```bash
claude --plugin-dir ./plugins/delegate-model
bash plugins/delegate-model/tests/run.sh   # from the repository root
```
