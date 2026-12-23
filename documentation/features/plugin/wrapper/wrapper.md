# Wrapper

## What it does

`delegate.js` runs one delegated task with one agent over ACP, inside a sandbox, and prints one JSON envelope. There is no other way of driving an agent. Status: Grok, Codex, Claude and OpenCode have passed the smoke test with real prompts through 2.0, on Linux only; the other presets are `untested`.

Protocol handling and presets are described in [acp](../acp/acp.md). The user-facing reference (options, envelope, error classes) is [reference.md](../../../../plugins/delegate-model/skills/delegate/reference.md).

## Commands

| Command | Effect |
|---|---|
| `delegate.js <agent> --mode read\|write --cwd /abs [options] [-- brief]` | Run a task with a preset |
| `delegate.js custom --agent "cmd args" ...` | Run any ACP command (`acp.js` is the same) |
| `delegate.js agents [--json]` | List presets; starts nothing |
| `delegate.js doctor <agent> --cwd /abs` | Handshake and session only; no prompt |

## Flow of a run

1. Parse (`core/cli.js`). `--extra-args` that would change the sandbox or approvals are refused.
2. Recursion guard, `--cwd` check, find the agent program.
3. Choose the sandbox (`core/sandbox.js`). A refusal here leaves nothing behind.
4. Create or reuse the worktree, build the child environment (`core/env.js`), wrap the command.
5. `--dry-run` stops here and prints the command, sandbox plan, expected session mode, removed variable names and warnings.
6. Write the run record, snapshot the Git checkout (`core/git.js`).
7. Run the ACP session (`core/client.js`), answering approvals (`core/permissions.js`).
8. Snapshot again and compare. Retry once, in a new session, if the answer was empty and nothing changed (Git checkouts only, never for `doctor`).
9. Check protected settings (`core/tripwire.js`), classify, write the record, prune old records, print the envelope.

## Sandbox

| Kind | Meaning |
|---|---|
| `auto` | The preset's own sandbox if it has one (Grok and Codex, Linux and macOS), else bwrap (Linux), else `sandbox_unavailable` |
| `native` | The agent's own sandbox |
| `bwrap` | Root read-only; private `/tmp`, `/var/tmp`, `/run` (name resolution kept); `cwd` writable only in write mode; agent state folders writable with settings, hooks and rules read-only; known credential and other-agent folders hidden; network shared |
| `external` | The caller already isolates the process |
| `off` | None, with a warning |

On Linux every kind except `off` also sets no_new_privs. Without `setpriv`, non-bwrap kinds start without it and warn.

In write mode under bwrap the Git `config` and `hooks` are read-only; empty `hooks/`, `info/attributes` and `config.worktree` are created in the Git folder if missing. `modules/` and `worktrees/` are read-only. A `commondir` that appears during a run is moved aside and reported.

## Approvals

A second layer behind the sandbox. Only one-time options are chosen.

- Read mode: read, search and think, except credential paths and searches covering the home folder.
- Write mode: edits resolving inside `cwd` (not Git config or hooks); commands except privilege, system package, publish, remote, container, service and account actions and recursive removal outside `cwd`. Command checks are best effort.
- Codex under its own sandbox asks only to leave it, so only file edits inside `cwd`, in write mode, can be approved.
- Unknown kinds: allowed in write mode only when sandboxed.

## Evidence

`changes` holds what this run did (files by content hash, commits, refs, Git config and hooks), relative to the repository root. `gitStatus` is raw `git status --short`. A read run with any change, or whose checkout can no longer be read, fails with `read_mode_violated`. Outside Git, `changes` is `null` and a warning says so.

## Envelope and errors

All 1.0 keys, plus `schemaVersion: 2`, `sandbox`, `permissions`, `changes`, `warnings`, `agentInfo`; `doctor` adds a `doctor` object. Classes: `usage`, `not_installed`, `auth_required`, `quota_exceeded`, `timeout`, `backend_failed`, `empty_final_message`, `recursion_guard`, `permission_denied`, `read_mode_violated`, `sandbox_unavailable`, `model_unavailable`, `protocol_error`. Exit 0 ok, 1 failed, 2 nothing attempted: `usage`, `not_installed`, `recursion_guard`, and `sandbox_unavailable` before the prompt was sent.

## Key files

| Path (under `plugins/delegate-model/`) | Role |
|---|---|
| `scripts/delegate.js`, `scripts/acp.js` | Launch files |
| `scripts/core/cli.js`, `run.js`, `runs.js` | Arguments, run flow, run records |
| `scripts/core/sandbox.js`, `env.js`, `tripwire.js` | Isolation and child environment |
| `scripts/core/permissions.js`, `git.js` | Approvals and evidence |
| `scripts/lib.js` | Envelope, worktree, recursion guard, program lookup, process stop |
| `tests/run.sh`, `tests/unit/`, `tests/mocks/` | Tests; no real agent is needed |

## Known limits

See [the plugin README](../../../../plugins/delegate-model/README.md#known-limits).
