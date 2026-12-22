# Reproduce the same run in the Editor and CLI

## Why

A title-screen recording can reopen in a room, and a recorded position of 321 can return as 10 while replay reports success. The exported inputs alone cannot describe the edited run.

## What Changes

- Share a versioned .takten-repro reader, writer and playback contract for launch intent, revisions, inputs, edits, sandbox observations and checkpoints.
- Distinguish a faithful reproduction, a different environment, incomplete evidence, a reproduced fault and a simulation mismatch. Preserve usable legacy files.
- Validate and stage imports before replacing a session. Protect pending work across every import route and bound exported and decoded data.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-cli-mcp` Make CLI replay and Editor import agree on outcomes for the same artifact.
- `module-playtest-replay` Define the portable artifact, order of reconstruction, compatibility, evidence and failure handling.

## Impact

Affects `@takten/report`, `@takten/replay`, build playback hosts, CLI and Editor. Binary recordings and existing problem reports retain their entry points. The new writer emits an explicitly versioned format.

Requires `unify-scene-entry-and-layout` and `unify-component-authoring-contracts` and `bind-tools-to-project-snapshots` and `separate-replay-from-takeover`.
