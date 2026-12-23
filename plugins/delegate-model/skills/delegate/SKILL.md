---
name: delegate
description: Route a scoped task to whichever local peer agent (Grok, Codex, opencode, or Claude) fits best, through the delegate-model wrapper. Use ONLY when the user asks to "delegate this", "get another model's opinion", "have another agent look at this", or similar, WITHOUT naming a specific backend. If the user names grok, codex, opencode, or claude explicitly, use that backend's own skill instead of this one.
---

# Delegate (router)

Only for requests that name **no** agent. A named grok, codex, opencode or claude goes to that skill. ACP or any other named agent goes to the `acp` skill. The router never picks ACP, a custom command or the other presets.

## 1. See what is installed

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/delegate.js" agents --json
```

Choose only an agent with `"installed": true`. If none of the four is installed, offer to install one, as described in `reference.md` ("Offer to install a missing agent"). If at least one is installed, use it and do not offer others.

## 2. Pick

| Task shape | Try in this order |
|---|---|
| Implementation (write code, contained change) | grok → opencode → codex → claude |
| Review / critique / plan adversarial check | codex → grok → opencode → claude |
| Local / free / offline pass | opencode |

When the host is already Claude Code (`CLAUDECODE` or any `CLAUDE_CODE_*` variable is set), **skip claude**. Claude is last on the first two rows and absent from the third (it is metered).

Take the first installed agent in the row. If it cannot run (`auth_required`, or `doctor` fails), try the next one and tell the user you did and why. Never solve a failure by weakening `--sandbox`, and never retry elsewhere after `recursion_guard`, `usage`, or a run that may already have changed files (check `changes`).

## 3. Run

Follow that agent's own skill and `${CLAUDE_PLUGIN_ROOT}/skills/delegate/reference.md`. Always tell the user which agent you chose and why.
