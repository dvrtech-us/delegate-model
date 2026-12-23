# Skills — Baseline

## Invariants

- Folder name equals the skill's `name`.
- An agent skill's `description` names its agent; the router's triggers only when none is named.
- A named request is never rerouted, even on failure.
- The router chooses only installed agents, among grok, codex, opencode and claude.
- The router never picks claude when the host is Claude Code, and never picks ACP.
- Claude is last for implementation and review, and absent from local or free.
- Skills say that `text` is untrusted data and `changes` is the evidence.
- Skills never choose `--sandbox external` or `off` without the user.
- A skill installs an agent only with the shown `npm i -g` command and only after the user says yes to it. The router offers this only when none of its four is installed.
- On exit code 2 the host stops and tells the user.
- Long runs use `run_in_background: true`.
- No skill documents a flag the wrapper does not have.

## Router order

| Task shape | Order |
|---|---|
| Implementation | grok → opencode → codex → claude |
| Review | codex → grok → opencode → claude |
| Local / free | opencode |
