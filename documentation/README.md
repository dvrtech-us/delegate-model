# Documentation

Documentation for the `delegate-model` marketplace repo, following the development-documentation-system.

## Feature Map

| Module | Feature | Doc | Baseline |
|---|---|---|---|
| plugin | wrapper (run engine, sandbox, approvals, evidence) | [features/plugin/wrapper/wrapper.md](features/plugin/wrapper/wrapper.md) | [baseline.md](features/plugin/wrapper/baseline.md) |
| plugin | acp (protocol client and agent presets) | [features/plugin/acp/acp.md](features/plugin/acp/acp.md) | [baseline.md](features/plugin/acp/baseline.md) |
| plugin | skills | [features/plugin/skills/skills.md](features/plugin/skills/skills.md) | [baseline.md](features/plugin/skills/baseline.md) |
| plugin | marketplace | [features/plugin/marketplace/marketplace.md](features/plugin/marketplace/marketplace.md) | [baseline.md](features/plugin/marketplace/baseline.md) |

Each feature folder has a `trail/` of dated decisions. Older entries describe 1.0 and are kept as history.

## Planning

- [planning/Plugin/2026-12-21-acp-v2-design.md](planning/Plugin/2026-12-21-acp-v2-design.md): build contract for 2.0 (ACP only). Its "Decisions made while building" section wins over the rest.

History (1.0, superseded by the contract above):

- [planning/Plugin/2026-09-08-marketplace-plugin-design.md](planning/Plugin/2026-09-08-marketplace-plugin-design.md): 1.0 design.
- [planning/Plugin/2026-09-13-claude-backend-and-acp.md](planning/Plugin/2026-09-13-claude-backend-and-acp.md): `claude` as a fourth native backend.
- [planning/Plugin/2026-09-13-acp-client.md](planning/Plugin/2026-09-13-acp-client.md): the 1.0 `acp.js` client.
