# delegate-model 2.0: ACP only

Status: build contract. Every agent is driven over ACP v1 on stdio. The one-shot CLI backends are removed.
Node >= 18, CommonJS, zero npm dependencies. The plugin never downloads or installs anything at run time.

## Goals

1. One ACP client, with presets for grok, codex, opencode, claude and other agents in the ACP registry.
2. A sandbox by default. Approval answers are a second layer, never the boundary.
3. Report only what was observed: real model, real sandbox, real file changes.
4. Same JSON envelope as 1.0 (every 1.0 key stays, same meaning), with added keys.
5. Fail closed: if a requested limit cannot be applied, do not start the task.

Out of scope: WebSocket/`grok agent serve`, ACP protocol v2, automatic installs.

## Files and owners (paths under plugins/delegate-model/)

| Owner | Files |
|---|---|
| core | `scripts/delegate.js`, `scripts/acp.js`, `scripts/core/cli.js`, `scripts/core/client.js`, `scripts/core/run.js`, `scripts/core/runs.js`, `scripts/lib.js` |
| sandbox | `scripts/core/sandbox.js`, `scripts/core/env.js`, `tests/unit/sandbox.test.js`, `tests/unit/env.test.js` |
| policy | `scripts/core/permissions.js`, `scripts/core/git.js`, `tests/unit/permissions.test.js`, `tests/unit/git.test.js` |
| presets | `scripts/core/presets.js`, `tests/unit/presets.test.js` |
| tests | `tests/mocks/*`, `tests/e2e/*`, `tests/run.sh`, `tests/fixtures/*`, `tests/SMOKE.md` |
| docs | `skills/**`, `README.md` (both), manifests, `documentation/**` except this file |

Tests use `node:test` and `node:assert`. `tests/run.sh` runs them all.

## CLI

    delegate.js <agent> --mode read|write --cwd /abs [options] [-- brief]
    delegate.js custom --agent "cmd args" --mode ... --cwd ...
    delegate.js agents [--json]                 list presets: installed or not, tested or not, sandbox kind
    delegate.js doctor <agent> --cwd /abs       start agent, initialize, session/new, report, exit. NO prompt is sent.
    acp.js --agent "cmd args" ...               kept for 1.0 callers: same as `delegate.js custom`

Options kept from 1.0: `--model --session --worktree [NAME] --timeout --brief-file --extra-args --dry-run --run-dir`.
New: `--sandbox auto|native|bwrap|external|off` (default `auto`), `--pass-env NAME` (repeatable).
Removed: `--max-turns` is a usage error whose message says ACP has no turn limit and to use `--timeout`.
Env: `DELEGATE_SANDBOX` (same values; a flag wins), `DELEGATE_NO_WORKTREE=1` makes `--worktree` a usage error,
`DELEGATE_KEEP_RUNS` (default 50), plus 1.0's `DELEGATE_TIMEOUT_SECS`, `DELEGATE_DEPTH`, `DELEGATE_MAX_DEPTH`,
`DELEGATE_NO_EXTRA_BIN_DIRS`, `CLAUDE_PLUGIN_DATA`. `--dry-run` reports the final argv, sandbox plan and names (never
values) of removed env vars, and starts nothing.

## Interfaces

`presets.js`
    getPreset(name) -> Preset | null ; listPresets() -> Preset[] ; customPreset(words) -> Preset
    Preset = { name, title, tested: boolean, bin: string, args({mode, sandbox}) -> string[],
      env({mode, sandbox}) -> object, ownEnv: string[] (provider key names this agent may receive),
      native: { read, write } | null   // what the agent's own sandbox calls each mode
      expectMode({mode, sandbox}) -> string | null   // ACP session mode id that MUST be current before prompting
      statePaths: string[]             // absolute paths the agent must write (its own login/session folder)
      forbiddenArgs: RegExp[]          // never allowed in --extra-args
      installHint, authHint({headless}) -> string }
`sandbox` passed in is the resolved kind: 'native' | 'bwrap' | 'external' | 'off'.

`sandbox.js`
    resolveSandbox({requested, preset, mode, cwd, platform, env}) ->
      { ok:true, kind, profile, noNewPrivs, warnings } | { ok:false, error }
    wrapCommand({plan, bin, args, cwd, mode, statePaths, gitDirs}) -> { file, argv }
`env.js`  buildChildEnv({preset, mode, sandbox, base, passEnv}) -> { env, removed: string[] }
`permissions.js`  decide({mode, cwd, sandboxed, params}) -> { response, decision:'allow'|'reject'|'cancel', reason, tool, kind }
`git.js`  snapshot(cwd) -> Snapshot | null ; compare(before, after) -> Changes ; gitDirs(cwd) -> string[]
    Changes = { files:[{path,status}], commits:[{id,subject}], refsChanged:boolean, preexisting:[path], changed:boolean }
`client.js`  runSession({file, argv, env, cwd, brief|null, session, model, expectMode, decidePermission, timeoutMs, rawLog, probeOnly})
      -> { ok, text, sessionId, model, usage, costUsd, stopReason, timedOut, exitCode, stderr, agentInfo, sessionRetried,
           error:{class,message}|null, permissions:[] }

## Sandbox rules

- `auto`: the preset's native sandbox if it has one; otherwise bwrap on Linux when a real probe run succeeds;
  otherwise fail with `sandbox_unavailable`. Never fall back to no sandbox silently.
- On Linux every kind except `off` also starts the agent with no_new_privs (`setpriv --no-new-privs`), which stops sudo and
  other setuid programs. PROVE on this host that it does not break the agent's own sandbox (AppArmor restricts user
  namespaces here: kernel.apparmor_restrict_unprivileged_userns=1). If it does for one preset, that preset must say so.
- bwrap: root read-only, private /tmp, `cwd` writable only in write mode, `statePaths` writable, credential folders the
  agent does not need hidden (~/.ssh, ~/.config/git, ~/.git-credentials, ~/.config/gh, and other agents' folders). Network stays on.
  Linked worktrees need their real git dir: write mode may write objects/refs/logs, never `config` or `hooks`.
- `external`: the caller says it is already isolated (NavigatorConsole's jail). Agent sandbox off, reported as `external`.
- `off`: allowed only by explicit flag or env; adds a warning to the envelope.
- `expectMode` is checked after session/new or session/load. If the current mode differs, set it; if it still differs,
  stop with `sandbox_unavailable` before any prompt.
- `--extra-args` that match `forbiddenArgs` are a usage error.

## Permission rules

- Never choose an `allow_always` option.
- Read: allow read/search/think inside or outside cwd except credential paths; reject everything else.
- Write: allow edits whose every resolved path (symlinks and `..` followed, new files by their nearest real parent) is inside cwd;
  reject `.git/config`, `.git/hooks`; allow commands except privilege, publish and remote actions: sudo, doas, su, pkexec, run0,
  apt/dpkg/snap, git push, gh, npm publish, ssh/scp/rsync to a host, docker, systemctl, shutdown, and `rm -r` outside cwd.
  Look inside chained commands and `sh -c`. Command checks are best effort and the docs must say so.
- Unknown tool kinds: allow in write mode only when sandboxed; always reject in read mode.
- Each decision is recorded in the envelope as {tool, kind, decision, reason}. No file contents or secrets.

## Environment

Remove known AI provider and cloud/forge credentials (e.g. ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, OPENAI_API_KEY, CODEX_API_KEY,
XAI_API_KEY, GEMINI_API_KEY, GITHUB_TOKEN, GH_TOKEN, NPM_TOKEN, AWS_*, SSH_AUTH_SOCK) unless in `ownEnv` or named by `--pass-env`. Keep the rest.
Turn off self-update for grok, codex, opencode and claude. Do not override an `OPENCODE_CONFIG_CONTENT` the caller set.

## Evidence

Snapshot before and after every run. A read run that changed files, commits or refs fails with `read_mode_violated`.
`gitStatus` stays the raw `git status --short` text. `changes` holds only what this run did, including edits to files that were
already dirty (compare content hashes). Not a Git folder: `changes` is null and a warning says evidence is unavailable.
Empty-answer retry only when nothing changed.

## Envelope

1.0 keys unchanged. `backend` is the preset name, or `acp` for custom. Added: `schemaVersion: 2`, `sandbox: {kind, profile, noNewPrivs}`,
`permissions`, `changes`, `warnings`, `agentInfo`. `model` is what the agent reported, or null. Never a guess.
Error classes kept: usage, not_installed, auth_required, quota_exceeded, timeout, backend_failed, empty_final_message, recursion_guard,
permission_denied, read_mode_violated. Added: sandbox_unavailable, model_unavailable, protocol_error.
JSON-RPC -32000 "Authentication required" means auth_required; do not classify by the bare word "login".
Exit codes: 0 ok, 1 run failed, 2 usage, not_installed or sandbox_unavailable.

## Run records

Folder mode 0700, files 0600. After a run, prune only folders in the default runs directory whose names match the plugin's own
pattern, oldest first, beyond DELEGATE_KEEP_RUNS. Never follow links. Never prune `--run-dir`.

## Decisions made while building (2026-12-22)

These refine the contract above. Where they differ, this section wins.

- **Codex approvals are escalations.** Codex asks only when a command wants to leave its own sandbox, so allowing it would make the
  approval the boundary. Under its native sandbox only file edits inside `cwd` can be approved (`approvalsEscalate` on the preset).
- **Settings inside `statePaths` are read-only** (`protectedPaths` on the preset): hooks, rules, plugins and settings there are
  loaded without a sandbox the next time the agent starts. A path that is missing or is a symlink cannot be mounted read-only, so
  `core/tripwire.js` compares before and after and adds a warning.
- **Git placeholders.** In write mode bwrap needs something to mount over, so the wrapper creates empty `hooks/`, `info/attributes`
  and `config.worktree` in the git dir when missing. It does not create `commondir`; one that appears during a run is moved aside
  and reported. `modules/` and `worktrees/` are read-only, so submodule commits and `git worktree add` fail under bwrap.
- **All of `/run` is hidden** under bwrap except name resolution, which covers D-Bus, keyrings and container sockets.
- **Claude and OpenCode use bwrap.** Neither has a native sandbox over ACP. Claude's session mode is `default` in both modes, since
  the adapter otherwise starts in `auto`. OpenCode uses `plan` and `build` and does not ask for approval by default.
- **Models are chosen with the ACP `model` config option**, with the older `session/set_model` as a fallback.
- **Grok has no native sandbox on Windows**: nothing enforces its profiles there. Elsewhere it refuses to start if it cannot apply one.
- **`Changes` gains `configChanged`**: git config or hooks changed.
- **`sandbox_unavailable` exits 1 once the prompt was sent**, because work may have happened. Exit 2 always means nothing was attempted.
- **The empty-answer retry** also needs that the agent used no tool, since ignored files are not observed. It keeps `--session`.
- **`cwd` is reported as the caller gave it.** The real path is used for the sandbox, approvals and evidence.
- **An agent's own configuration outside `statePaths`** is visible and read-only (`readPaths`).
- **`~/.claude.json` stays writable**, since Claude keeps state in it. Changes to servers, approvals or trust are reported (`watchedJson`).
- **Leftover processes**: stdin is closed first so the agent can save its session, then its process group is stopped. On Linux,
  processes that left the group are found by a mark in their environment and stopped too.
  This also happens when the wrapper is stopped by a signal. A nested run adds its id to the outer run's mark.
- **The run folder is not trusted after the start.** It may be writable for the agent (`--run-dir` inside `cwd`, or under `/tmp`), so
  the raw log is written through one descriptor opened before the agent starts, and nothing more is saved if the folder was replaced.
  A `--run-dir` that is a symbolic link, or that leaves `cwd` through one, is a usage error.
- **Configuration reached through a link inside a writable folder** cannot be pinned. Replacing it is reported, not prevented.
- **A malformed message** ends the run with `protocol_error` and a full envelope.
- **Evidence helpers:** `snapshot(cwd, {ignore})` leaves out the wrapper's own log, `statusText(cwd)` gives `gitStatus`, and
  `changes.partial` says why evidence is incomplete. `.git/info` counts as Git config and is protected like it.
- **`custom` borrows** a known program's state folders, keys and environment, never its native sandbox.
- **no_new_privs was proved** on the build host for bwrap, `codex sandbox` and Grok's handshake.

- **Installs are offered by the skills, never done by the wrapper.** The skill shows the exact `npm i -g` command, runs it only after the
  user agrees, then runs `doctor`. Agents without an npm package get a link. Automatic installs stay out of scope.
- **Going on after a refusal** (`refusalEndsTurn`): Grok drops its turn when a request is refused, which lost all earlier work. The
  client then sends a second prompt in the same session, at most 5 times. Every request is still judged by the same rules.
- **Starting again after a clash** (`startClash`): Grok can refuse to start while another Grok starts. Before any session or prompt
  exists, the wrapper tries again, at most 4 starts in all. Seen with real runs; the retry itself is only proven with the mock.
- **`git config` changes are refused** by the approval rules; reading is allowed.
- **OpenCode's service password is hidden** (`hiddenPaths` on the preset). Its background service runs commands outside our sandbox,
  and the network is shared. `opencode acp` starts its own server inside the sandbox.
- **Programs are also looked for beside the running Node**, where `npm i -g` puts them, since `PATH` may only hold a link to `node`.

### Known limits

- The network is shared, so local services and abstract sockets stay reachable.
- If something outside the sandbox rewrites `.git/config` during a write run, the read-only mount no longer covers the new file.
  The change is still reported in `changes.configChanged`.
- Code the user runs later can still be written inside `cwd`, for example package scripts or a tracked hooks folder.
- Grok's `read-only` profile leaves `/tmp` writable, so a `cwd` under `/tmp` relies on the evidence check.
- Git-ignored files are not part of the evidence.
- Repository filters are never run, so files with one (such as LFS) can appear as already modified in `gitStatus` and `preexisting`.
  `gitStatus` leaves out submodules that are only dirty inside. `changes.files` is right in both cases.
- Outside bwrap, and not on Linux, a detached background process can outlive the run.
- An agent that can write to the run folder can alter `raw.log` there. The envelope on stdout is not affected.
- A process that clears its own environment is not found by the search for leftovers.
- If OpenCode's background service is first started, or rewrites its files, during a run, that run's agent may read the password.
- Grok's native sandbox can write `.git/config`. The rules refuse the plain command and the change is reported, but a script could
  still do it. bwrap prevents it, but only one Grok at a time runs there: its service socket is named after a process id that is always 2.
- Under a native sandbox an agent may be able to read files in the home folder, such as that password.
- Notes an agent keeps for itself (for example memory files) are writable and may influence its later runs.
- `tested` holds per platform (`testedOn` on the preset). No preset is marked until a real read run and a real write run have completed through it (`tests/SMOKE.md`).
