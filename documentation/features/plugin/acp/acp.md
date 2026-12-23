# ACP client and presets

## What it does

`scripts/core/client.js` speaks ACP v1 (newline-delimited JSON-RPC on stdio) to one agent process: one session, at most one prompt. `scripts/core/presets.js` says how to start each known agent. It is the only transport.

## Protocol flow

1. `initialize` with protocol version 1 and no client file or terminal capabilities. Another version is `protocol_error`.
2. `session/load` if `--session` was given and the agent supports it, else `session/new`, with no MCP servers passed. An unknown or unsupported session starts a new one, with a warning.
3. `--model`: the `model` config option, or the older `session/set_model`. Failure is `model_unavailable`.
4. Session mode: if the preset expects one, check it, set it, and stop with `sandbox_unavailable` if it still differs or changes during the prompt.
5. `session/prompt`, except for `doctor`. Text is taken from `agent_message_chunk` of this session, after the prompt is sent.
6. `session/request_permission` is answered by the policy; any other agent request is refused as unknown.
7. On timeout, `session/cancel`, then the process group is stopped.

Authentication failures are JSON-RPC -32000 about authentication, or a matching message.

## Presets

| Name | Command | Own sandbox | Expected session mode |
|---|---|---|---|
| grok | `grok --sandbox <profile> agent --no-leader stdio` | `read-only` / `workspace` | none |
| codex | `codex-acp` (mode set through environment) | `read-only` / `workspace-write` | the same, or `external-sandbox` |
| claude | `claude-agent-acp` | none | `default` |
| opencode | `opencode acp` | none | `plan` / `build` |
| gemini | `gemini --acp` | none | none |
| copilot | `copilot --acp` | none | none |
| cursor | `cursor-agent acp` | none | none |
| goose | `goose acp` | none | none |
| qwen | `qwen --acp` | none | none |
| kimi | `kimi acp` | none | none |

Each preset also names the keys it may receive, the state folders it may write and the settings inside them that stay read-only. All are `untested`: Codex and Claude have completed a read run through 2.0, and none a write run.

`custom` takes any command. A program a preset knows lends its state folders, keys and environment, never its own sandbox.

## Key files

| Path (under `plugins/delegate-model/`) | Role |
|---|---|
| `scripts/core/client.js` | Protocol client |
| `scripts/core/presets.js` | Agent presets |
| `scripts/acp.js` | Same as `delegate.js custom`, for 1.0 callers |

Out of scope: WebSocket transports, ACP protocol v2, acting as an ACP agent.
