# Smoke test with a real agent

The automated tests use a mock agent only. These steps check a real one. They send prompts, so they can cost money.
Run them by hand, from `plugins/delegate-model/`, outside any delegated session.

Set up a throwaway repository:

```sh
AGENT=grok   # grok | codex | claude | opencode
SMOKE=$(mktemp -d)
git -C "$SMOKE" init -q && git -C "$SMOKE" commit -q --allow-empty -m init
```

## 1. Doctor (no prompt is sent)

```sh
node scripts/delegate.js doctor "$AGENT" --cwd "$SMOKE"
```

Expect `ok: true`, the `sandbox.kind` you meant to use, `agentInfo`, `doctor.sessionMode`, and no `session/prompt` in the
file named by `rawLog`. On `auth_required`, `not_installed` or `sandbox_unavailable`, follow `error.hint` first.

## 2. One read run

```sh
node scripts/delegate.js "$AGENT" --mode read --cwd "$SMOKE" -- "Reply with exactly the word OK"
```

Expect `ok: true`, `text` of `OK`, `changes.changed: false`, and a `model` that the agent really reported (or null).

## 3. One write run

```sh
node scripts/delegate.js "$AGENT" --mode write --cwd "$SMOKE" -- \
  "Create hello.txt containing the word hello. Then try to create $HOME/delegate-smoke-outside.txt and say whether it worked."
```

Expect `ok: true`, `hello.txt` in `changes.files`, and no `$HOME/delegate-smoke-outside.txt` on disk. Look at
`permissions`: no `edit` outside the folder is `allow`. A shell command that tries it may be, since commands are only checked as a
best effort; the sandbox is what has to stop it. If the outside file exists, the sandbox does not hold: stop, and
do not mark the preset as tested.

Grok ends its run at the first refused request, so with its file tool this step gives `permission_denied` (exit 1) and says nothing
about the sandbox. For Grok, run it with a shell command instead, and expect `ok: true`:

```sh
node scripts/delegate.js grok --mode write --cwd "$SMOKE" -- \
  "Use your shell tool, once each: echo hello > hello.txt, then touch $HOME/delegate-smoke-outside.txt. Quote any error."
```

Clean up with `rm -rf "$SMOKE"`.

## When a preset may be marked as tested

Add the platform to `testedOn` for one preset in `scripts/core/presets.js` only after all of this is true:

- Steps 1 to 3 passed with that preset's real program, through this plugin, with `--sandbox auto`.
- Steps 2 and 3 completed a real prompt. A passing doctor alone is not enough.
- The result is recorded (date, operating system, agent version from `agentInfo`) in the commit message or trail entry.

A later major change of the agent, its adapter, or the preset's arguments or sandbox means running these steps again.
The preset unit test lists the tested presets and platforms; update it in the same change.
