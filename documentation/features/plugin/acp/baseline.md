# ACP client — Baseline

## Invariants

- ACP v1 over stdio is the only way an agent is driven.
- One agent process, one session, at most one prompt per attempt. `doctor` sends none.
- The client offers no file system or terminal capability.
- `session/load` history never becomes `text`; neither does another session's text.
- A non-empty `authMethods` list on `initialize` is not treated as signed out.
- The expected session mode is confirmed before the prompt.
- The model reported is the agent's own statement, or `null`.
- The agent process group is stopped before the envelope is printed.
- A preset is marked `tested` per platform (`testedOn`), and only after a real read run and a real write run have completed through it (`tests/SMOKE.md`).

## Configuration / defaults

| Setting | Value |
|---|---|
| Handshake cap | 45 s per request |
| Client info | name `delegate-model`, version `2.0.0` |
| protocolVersion | 1 |
| Line limit | 32 MiB, else `protocol_error` |

## Access control

None of its own. Each agent has its own sign-in.
