# First real read runs: Codex and Claude

- Date: 2026-12-22
- Feature: acp
- Related code: `plugins/delegate-model/scripts/core/client.js`

## Result

One read-only prompt each on Linux with `--sandbox auto`: read one file of this repository and summarise it.

| Preset | Adapter | Sandbox | Result |
|---|---|---|---|
| `codex` | codex-acp 2.17.0 | native, `read-only` | correct answer, nothing changed, 9 s |
| `claude` | claude-agent-acp 0.119.2 | bwrap, `read-only` | correct answer, nothing changed, 6 s |

This was not the full `tests/SMOKE.md`: no write run was made. Both presets stay `untested`.

## Decision

Codex sends a remark before its tool calls and the answer after them as two messages with different `messageId`s. The wrapper joined
them without a break. Separate messages are now separated by a blank line. For agents that send no ids, a tool call is the divider.
