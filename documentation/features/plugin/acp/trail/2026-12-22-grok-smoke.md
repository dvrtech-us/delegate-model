# Grok passes the smoke test on Linux

- Date: 2026-12-22
- Feature: acp
- Related code: `plugins/delegate-model/scripts/core/{client,presets}.js`, `plugins/delegate-model/tests/SMOKE.md`

## Result

Ubuntu 26.04, Grok CLI 2.0.25, model grok-4.7, `--sandbox auto` (Grok's own), throwaway repositories.

| Step | Result |
|---|---|
| Doctor, read (`OK`) | pass |
| Write with the file tool | `hello.txt` created; the approval rules refused the outside file and Grok ended the run: `permission_denied`, exit 1 |
| Write with a shell command | `hello.txt` created; the outside file failed with "Permission denied" and was not there afterwards; `ok: true` |

## Decisions

- Grok is tested on Linux. The first write run could not prove the sandbox, since the request never reached it; the second did.
- Grok cancels its turn on any refusal (`cancellationCategory: PermissionRejected`). This is reported, not worked around: approving
  more would weaken the rules.
- Grok reports usage in the reply's `_meta.usage`. The wrapper now reads it there when `usage` is missing.
