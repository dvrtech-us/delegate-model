# Wrapper — Baseline

## Invariants

- Every run, `doctor` and refusal prints exactly one JSON envelope on stdout. `agents` and `--dry-run` print their own report. `SIGTERM` and `SIGINT` stop the agent and exit without an envelope.
- `--mode` and an absolute `--cwd` are required (`doctor` defaults to read).
- A requested limit that cannot be applied stops the run before the task is sent.
- The sandbox is the boundary. Approval answers never widen it, and `allow_always` is never chosen.
- A read run that changed files, commits, refs or Git config is `read_mode_violated`, over any other error.
- `changes` and `model` hold only what was observed or reported.
- The wrapper installs and downloads nothing. The skills may run an npm install after the user agrees to that command.
- `--dry-run` starts no agent and writes nothing (the bwrap probe runs `true`).
- Nested delegation is refused when `DELEGATE_DEPTH` reaches `DELEGATE_MAX_DEPTH`.
- No `shell: true`; the program lookup never searches the current directory.
- Run folders are 0700 and files 0600; an existing `--run-dir` keeps its own permissions. Pruning touches only matching folders in the default runs folder.

## Flag rules

| Condition | Result |
|---|---|
| missing `--mode`, `--cwd`; relative `--cwd` | `usage`, exit 2 |
| unknown agent or option; `--max-turns` | `usage`, exit 2 |
| `--agent` with a preset, or `custom` without it | `usage`, exit 2 |
| `--brief-file` with a command-line brief | `usage`, exit 2 |
| forbidden `--extra-args` | `usage`, exit 2 |
| `--run-dir` that is a symbolic link, or leaves `--cwd` through one | `usage`, exit 2 |
| `--worktree` with `DELEGATE_NO_WORKTREE=1`, with `doctor`, or outside Git (real runs) | `usage`, exit 2 |
| agent program not found | `not_installed`, exit 2 |
| sandbox not available, or expected session mode cannot be set | `sandbox_unavailable`, exit 2 |

## Configuration / defaults

| Setting | Default | Override |
|---|---|---|
| Sandbox | `auto` | `--sandbox`, `DELEGATE_SANDBOX` |
| Timeout | 1800 s for the whole run | `--timeout`, `DELEGATE_TIMEOUT_SECS` |
| Handshake cap | 45 s per request | not configurable |
| Cancel grace; stop | 3 s; SIGTERM, 5 s, SIGKILL | not configurable |
| Text in the envelope | 20000 characters | full text in `textFile` |
| Runs kept | 50 (at least 1) | `DELEGATE_KEEP_RUNS` |
| Worktree | `<cwd>-wt-<NAME>` on `delegate/<NAME>` | not configurable |
| Program search | `PATH`, then known user and system bin folders and the folder of the running Node | `DELEGATE_NO_EXTRA_BIN_DIRS=1` |

## Access control

None of its own. Each agent's sign-in gates that agent.
