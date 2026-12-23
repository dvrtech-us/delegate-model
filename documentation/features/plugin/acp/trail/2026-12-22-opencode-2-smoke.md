# OpenCode 2 passes the smoke test on Linux

- Date: 2026-12-22
- Feature: acp
- Related code: `plugins/delegate-model/scripts/core/{presets,sandbox}.js`

## Context

The preset was written for OpenCode 1. The official npm package is now `@opencode/cli` (2.x); `opencode-ai` stays at 1.x.

## Result

Ubuntu 26.04, OpenCode 2.6.7, bwrap, a 27B model on a local llama.cpp server (OpenAI-compatible).

| Step | Result |
|---|---|
| Doctor | pass; session modes `plan` and `build` still exist |
| Read (`OK`) | pass, 22 s |
| Write with shell commands | `hello.txt` created; the outside file failed with "Read-only file system" and was not there afterwards |

Sampled five times a second during both runs, the only connections beyond the machine were to the model server.

## Decisions

- `opencode acp` starts a private server inside the sandbox, even when the background service is running. Checked with a running
  service and a separate home folder.
- The service's `service.json` files hold its address and password. The agent could read them and ask the service to run commands
  outside the sandbox, so they are hidden under bwrap.
- Without a provider OpenCode uses its own free hosted models. The skill warns about this, since it is the pick for local work.
