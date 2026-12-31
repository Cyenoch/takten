# Proposal

## Why

Authors and coding agents starting a HUD or a menu often reach for an HTML overlay. That UI disappears on mini games and bypasses Takten's input, layout inspection and game captures.

## What Changes

- Give new game projects a short, task-specific `AGENTS.md` and make a working Takten TSX recipe discoverable in the project reference for existing games.
- Teach canvas controls through the playable action starter, including touch input routed through the game's actions.
- Report high-confidence DOM UI use in game client source with a location and an engine-native alternative in CLI and MCP checks. Keep the diagnostic advisory.

## Capabilities

### New Capabilities

### Modified Capabilities

- `module-cli-mcp` — guide players' interface development at project creation, in project docs and during validation.

## Impact

The CLI, the launcher's shared template files, project documentation and check results change. Game simulation, the admin web app and the browser host retain their existing responsibilities.
