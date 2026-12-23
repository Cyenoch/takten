# Proposal

## Why

A designer can bring a GLB or a voxel model into the harbor, but a playable ramp still needs hand-written vertex arrays or separately maintained shapes. Authors need to see what will stop a character, keep a doorway open and reproduce that result on every target.

## What Changes

- Select rigid GLB geometry, exact voxel occupancy or a separate low-detail proxy. Bake a fixed triangle surface or a moving convex hull in metres. Offer bounded convex decomposition as a reviewed way to create several named hulls.
- In 2D, select a source sprite frame or mask, preserve transparent holes and disconnected islands, and place a reviewed set of ordinary convex colliders. Reuse the same review and refresh operations.
- Preview collision over the source with bounds, part counts, storage cost and failure locations. Keep parts individually addressable through ordinary colliders and prefab overrides.
- Compile one named catalog alongside hand-authored geometry from the selected project revision. Invalidate incompatible play history when physical geometry changes.
- Use the same preview, acceptance and inspection operations in the editor, CLI and MCP.

## Capabilities

### Modified Capabilities

- `module-content-assets` defines recipes, source selection, conversion and limits.
- `module-scene-prefabs` defines materializing and refreshing named collider children.
- `module-build-packaging` defines reproducible catalog generation, publication and target isolation.
- `module-editor-launcher` defines collision preview in the spatial viewport.
- `module-cli-mcp` defines revision-bound plans, edits and compact bake evidence.

## Impact

`@takten/media` and `@takten/voxel` prepare geometry. `@takten/atlas` supplies source frame coordinates and `@takten/math` and `@takten/physics2d` supply outlines and convex pieces. `@takten/physics3d` owns catalog validation. `@takten/physics3d-rapier` supplies the tool-side hull operation. Build, session, commands, editor and CLI share the results. The resolved fixed surfaces also feed `add-navigation3d`.

The first acceptance route bakes a harbor ramp, crosses it in Sunshift and replays the same movement headlessly. See the [design](design.md) and [tasks](tasks.md).
