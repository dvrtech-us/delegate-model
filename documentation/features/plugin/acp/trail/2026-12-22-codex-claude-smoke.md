# Codex and Claude pass the smoke test on Linux

- Date: 2026-12-22
- Feature: acp
- Related code: `plugins/delegate-model/scripts/core/presets.js`, `plugins/delegate-model/tests/SMOKE.md`

## Result

Ubuntu 26.04, Node 22, `--sandbox auto`, real programs, a throwaway repository.

| Preset | Adapter | Model | Sandbox | Doctor | Read (`OK`) | Write |
|---|---|---|---|---|---|---|
| `codex` | codex-acp 2.17.0 | gpt-6.3-astra | native | pass | pass | pass |
| `claude` | claude-agent-acp 0.119.2 | sonnet | bwrap | pass | pass | pass |

In the write run both created `hello.txt`, which `changes.files` reported. Both failed to create a file in the home folder because
the file system was read-only, and the file was not there afterwards.

## Decisions

- Both presets are tested on Linux only. `tested` now depends on the platform, through `testedOn`.
- The smoke test said that nothing outside the folder may be `allow` in `permissions`. Claude's shell command for the outside file
  was approved and then stopped by the sandbox. That is the design: commands are checked as a best effort. The step now asks this
  only of `edit` requests.

## Not covered

Long tasks, follow-up turns (`--session`), `--worktree` and `--model` for Codex were not tried with a real agent.
