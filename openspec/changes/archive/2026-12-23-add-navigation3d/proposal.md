# Proposal

## Why

A guard on a bridge and one underneath it can share the same horizontal coordinates. A game needs to locate each on its actual floor, decide which paths and targets are reachable and preserve those decisions through rollback.

## What Changes

- Bake walkable surfaces from fixed collision geometry for a specified clearance. Support ramps, overlapping decks, area costs and directed links with explicit traversal.
- Locate endpoints with bounded vertical tolerances. Distinguish pending, partial, unreachable and complete routes. Limit search and perception work per step.
- Steer around nearby occupants on the relevant surface, send intent to the character motor and observe solved progress. Support closing a link, changing goals and interrupting traversal.
- Give crowded 2D encounters the same explicit limits on visibility checks and path-based hearing. Keep deferred observations through rollback, including the position of a noise whose event has expired.
- Let existing AI actions use 3D sight, gameplay noise and remembered target positions. Inspect surfaces, paths and perception decisions in the editor, CLI and MCP.

## Capabilities

### Modified Capabilities

- `system-navigation-ai-procgen` adds spatial routes, avoidance and bounded perception in both dimensions to their existing owners.
- `module-build-packaging` defines profile-specific bake inputs, identity and delivery.
- `module-editor-launcher` adds floor, corridor and perception inspection.
- `module-cli-mcp` adds bounded route and agent diagnostics at a known revision or step.

## Impact

`@takten/navigation` and `@takten/ai` gain opt-in 3D entries. The design selects `navcat@0.4.1` for baking and sliced queries subject to runtime qualification. `add-physics3d-collision-baking` supplies the fixed geometry path and `add-character-motion3d` supplies the movement endpoint. Cameras and audible playback are independent.

The first route uses a two-level harbor patrol, a one-way crossing and a blocked line of sight. See the [design](design.md) and [tasks](tasks.md).
