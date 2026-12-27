# Proposal

## Why

A designer should be able to place a collider, a model and a light in one prefab and pick the same part during play. Rebuilding the model from a name in game code loses that correspondence across overrides, scene changes and rollback.

## What Changes

- Resolve one authored hierarchy into a simulation plan and an optional presentation plan with stable part identities and separate revisions.
- Bind static placements and explicitly opted-in dynamic prefabs to their displayed parts. Reconstruct bindings after restore and preserve ownership through scene transitions.
- Make the initial display available to spatial renderer preparation after the start scene's files load. Reuse it on the first frame. Keep materials that receive their inputs in a frame callback eligible for the first draw. Let scenes configure the initial view and static materials once the loaded parts can be resolved.
- **BREAKING** For mixed documents, type runtime identity maps by World. Generate layout-specific entity accessors and offer the same domain-aware edits and diagnostics in the editor, CLI and MCP.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs` — Compile, validate, spawn and own mixed scenes and prefab branches.
- `system-ecs-determinism` — Keep simulation identity independent of art and sample the affine pose once across Worlds.
- `module-editor-launcher` — Resolve picks, edits and preview refreshes to the authored part.
- `module-cli-mcp` — Expose domain-specific field paths, generated identifiers, transactional edits and diagnostics for allocating component reads in hot paths.

## Impact

P0 Wave 0, change 02, A1. REQ-011 and PAIN-001 cover authoring and binding. PAIN-002 and PAIN-009 cover dimension-aware access and typed lookup. Scene, commands, transform, build, tooling and Frostline migrate together. Coordinate the source columns with change 03 before freezing the simulation layout.

## Non-Goals

Independent single-World prefabs keep their direct entry points. Scene timers, renderer residency, visual material overrides and reactive HUD subscriptions belong to their respective owners.
