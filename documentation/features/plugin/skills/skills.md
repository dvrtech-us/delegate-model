# Skills

## What it does

Six skills ship in the plugin: `grok`, `codex`, `opencode`, `claude` (one per first-class agent), `acp` (other agents and custom commands, only when named) and `delegate` (router, only when no agent is named). Each is model-invoked and also user-invocable as `/delegate-model:<name>`.

## User flow

1. A named agent loads that agent's skill. ACP or another named agent loads `acp`.
2. An unnamed request loads `delegate`, which runs `delegate.js agents --json`, picks an installed agent by task shape and follows that skill.
3. The host writes the brief, runs the wrapper, reads the envelope and reports, with the diff for write runs.

## Technical flow

Shared material (requirements, invocation, options, sandbox, environment, doctor, envelope, error classes, follow-up turns) lives once in `skills/delegate/reference.md`, which every skill points to by `${CLAUDE_PLUGIN_ROOT}` path. Each `SKILL.md` holds only what differs for its agent.

All skills run `scripts/delegate.js`. No skill calls an agent CLI directly.

## Key files

| Path (under `plugins/delegate-model/skills/`) | Role |
|---|---|
| `grok/SKILL.md`, `codex/SKILL.md`, `opencode/SKILL.md`, `claude/SKILL.md` | Agent skills |
| `acp/SKILL.md` | Other presets and custom commands |
| `delegate/SKILL.md` | Router |
| `delegate/reference.md` | Shared reference |

## Integration points

Each skill runs the [wrapper](../wrapper/wrapper.md). No hooks, no MCP server.
