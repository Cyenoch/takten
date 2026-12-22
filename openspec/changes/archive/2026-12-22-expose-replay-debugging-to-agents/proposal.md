# Inspect and verify recordings through CLI and MCP

## Why

An agent can drive a live game and check a recording's final result, but needs a repeatable way to determine when a selected entity changed and whether a fix addresses a recorded failure.

## What Changes

- Open a bounded read-only reproduction, seek to a recorded step and compare selected state without moving another user's playhead.
- Use a shared event and entity history for the Editor and tools. Distinguish observed events from missing evidence.
- Verify a candidate build with an explicit assertion and retain the original outcome, including in headless regression runs.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-cli-mcp` Specify bounded replay inspection, comparison, verification and release through CLI and MCP.
- `module-playtest-replay` Define shared event evidence, entity lifetimes and divergence localization.

## Impact

Reuses `@takten/debug`, `@takten/report`, `@takten/replay`, the build hosts, Editor and scoped CLI/MCP services. Existing live-run tools keep their mutation semantics.

Requires `preserve-reproduction-fidelity`.
