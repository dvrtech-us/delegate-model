# Sandbox by default

- Date: 2026-12-22
- Feature: wrapper
- Related code: `plugins/delegate-model/scripts/core/{sandbox,env,tripwire}.js`

## Context

In 1.0 only Codex had a real sandbox. The other backends ran with approval bypass flags.

## Decisions

- `--sandbox auto` uses the agent's own sandbox if it has one, else bwrap on Linux, else fails with `sandbox_unavailable` before the task is sent.
- `external` is for callers that already isolate the process; `off` only by explicit flag or environment variable, with a warning.
- On Linux, no_new_privs is set for every kind except `off`.
- Provider, cloud and forge credentials are removed from the child environment unless the preset owns them or `--pass-env` names them.

## Consequences

- Runs can now fail where 1.0 ran unprotected, notably claude and opencode on macOS and everything on Windows.
- The network is not blocked under bwrap.
- Under bwrap, OpenCode and Goose see their own configuration folders read-only.
