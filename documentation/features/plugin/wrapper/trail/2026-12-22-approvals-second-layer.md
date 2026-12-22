# Approvals are a second layer

- Date: 2026-12-22
- Feature: wrapper
- Related code: `plugins/delegate-model/scripts/core/{permissions,run,git}.js`

## Context

An agent decides when to ask for approval, and some never ask, so approval answers cannot be the boundary.

## Decisions

- The sandbox is the boundary; approvals only refuse more.
- `allow_always` is never chosen.
- Write mode refuses privilege, publish and remote commands. Command checking reads the command text only and is best effort.
- Under Codex's own sandbox an approval means leaving it, so only reads and file edits inside `cwd` can be approved.
- Change evidence comes from Git snapshots, not from the agent; a read run that changed anything fails.

## Consequences

- Some legitimate commands are refused and show up in `permissions`.
- Nothing outside the checkout, and no ignored file, appears in the evidence.
