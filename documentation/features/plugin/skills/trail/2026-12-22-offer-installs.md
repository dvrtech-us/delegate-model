# Skills offer to install a missing agent

- Date: 2026-12-22
- Feature: skills
- Related code: `plugins/delegate-model/skills/delegate/reference.md`, `plugins/delegate-model/scripts/lib.js`

## Context

Codex and Claude need ACP adapters in 2.0. The skills only passed on the install command, which left an avoidable manual step.

## Decisions

- The skill shows the exact `npm i -g` command, runs it only after a yes to that command, then runs `doctor`.
- The wrapper still installs nothing. Agents without an npm package get a link, and signing in stays with the user.
- The procedure is written once, in `reference.md`; the other skills point to it.
- The program lookup also searches the folder of the running Node. `npm i -g` puts programs there, and it is not on `PATH` when `PATH` only holds a link to `node`.

## Alternatives Considered

- Installing without asking: rejected; it is third-party code for the whole user account.
- An install command in the wrapper: rejected; a script cannot tell whether the user agreed.

## Consequences

- Positive: one question instead of a manual step.
- Negative: the yes is enforced by the skill text and the host's permission prompts, not by code.
