# delegate-model

A marketplace repository containing one plugin, `delegate-model` (2.0.0). A host agent (Claude Code, Codex, Grok TUI, or anything else that loads these skills) can hand a scoped task to another agent on the same machine. Every agent is driven over ACP (Agent Client Protocol) through one Node wrapper, inside a sandbox, and the result reports what changed.

**Status:** Codex and Claude have each completed one read-only prompt through 2.0 on Linux. Write mode is not proven with a real agent, so every preset is still marked `untested`.

## Requirements

- Node 18 or newer, and Git.
- The agents you want to use, installed and signed in by you. Codex needs `codex-acp`; Claude needs `claude-agent-acp`. The wrapper installs nothing; the skills can offer to run the npm install for you, and only do so after you say yes.
- A sandbox: Grok and Codex bring their own on Linux and macOS; other agents need bwrap, so Linux.

## Quick start

```bash
claude plugin marketplace add dvrtech-us/delegate-model
claude plugin install delegate-model@delegate-model
```

Then ask: "Have codex review this diff" or "Delegate this to another model".

For Codex as the host:

```bash
codex plugin marketplace add dvrtech-us/delegate-model
codex plugin add delegate-model@delegate-model
```

Grok TUI: load `plugins/delegate-model/skills/` with `CLAUDE_PLUGIN_ROOT` resolving to `plugins/delegate-model`.

## The sandbox, in plain words

The agent is limited by a sandbox, not by its own good behaviour. If no sandbox can be applied, the task is not sent unless you choose `--sandbox external` or `off`. Under bwrap the disk is read-only apart from what the run needs, and common credential folders are hidden, but **the network is not blocked**. Command checks on approval requests are best effort.

## More

- [Plugin README](plugins/delegate-model/README.md): requirements, usage, known limits, and **Moving from 1.0**.
- [Reference](plugins/delegate-model/skills/delegate/reference.md): options, envelope, error classes.
- [Documentation](documentation/README.md): feature docs and design.
- Design and build contract for 2.0: [documentation/planning/Plugin/2026-12-21-acp-v2-design.md](documentation/planning/Plugin/2026-12-21-acp-v2-design.md).
