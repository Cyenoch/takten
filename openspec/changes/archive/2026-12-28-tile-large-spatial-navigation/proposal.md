# Proposal

## Why

A playable two-kilometre scene can contain half a million terrain triangles before buildings and vegetation. The current solo bake rejects those inputs and retains a complete raster even when each local neighbourhood is simple.

## What Changes

- Bake selected collision geometry on a shared grid in bounded neighbourhoods, preserving authored cell size, clearance and directed crossings.
- Keep heightfields in sampled form alongside explicit meshes. Materialize overlapping patches at full collision resolution within the local budget.
- Allow a tighter ledge limit on a subset of the selected collision layers. Preserve usable platform tops and include the rule and effective membership in map cache identity.
- Preserve approach clearance where contour simplification can cut across a selected ledge, including a covered ledge or a second ledge below it.
- Support an explicit playable XZ rectangle when fixed collision extends beyond the map edge.
- Preserve the boundary triangles used to measure height error on slopes. Rebuild the detail faces when the sampler adds interior points or the outline is incomplete.
- Sample overlapping layers from the polygon’s own surface when a region spans more than one floor.
- Check the height inside a walkable bend against the local raster. Preserve authored clearance, exact tile boundaries and the existing limits on source, working set and delivered bytes.
- Sample the outline closely enough to follow an oblique landing. Recheck the height error after inserting an interior point changes the connections across a grade break.
- **BREAKING** Change the compiled surface encoding and query identity. Rebuild generated assets and reject incompatible replay or restore inputs.
- Admit denser groups of buildings across tiles. Omit the default area and walkable flags in storage while preserving the per-tile topology and 16 MiB delivery limits.
- Use the full surface for location, preserve continuous routes across tile boundaries, and bound inspection work for a single page.
- Keep an externally driven character on its current walk when a solved step crosses a neighbouring portal by less than the agent radius.
- Recover short lateral steps across several connected polygons at a shared corner when a surface ray confirms passage to the current walk.
- Measure progress from solved positions at each waypoint so collision jitter consumes the normal stall allowance.
- Let a character displaced past a bend continue to a visible next waypoint on the same walk.
- Preserve a valid turn when a character stops just short of a shared vertex within the walking tolerance, including after input quantization. Check the local portal neighbourhood when several faces share the turn.
- Advance through co-located walking turns in one step and keep the motor's heading when the desired velocity is zero.
- Use the projected walking position to steer a solved body back toward a path edge under continued lateral drift.
- Keep forward motion along a slanted edge when a local ray yields no starting polygon or wall normal. Guide a stalled agent back to the next opening on its current convex face, including when momentum carries it along an angled wall beyond the opening.
- Report unreachable destinations on disconnected walking surfaces before a full-route search spends its frontier budget.
- Size pending searches from the compiled graph and the requested state budget. Update the active checkpoint incrementally and preserve the full size of an oversized route request.
- Verify reproducibility, first load, routing and resource limits with a large outdoor scene and existing multi-floor fixtures.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-build-packaging` gains bounded spatial baking and compact delivery of large maps.
- `system-navigation-ai-procgen` gains map-wide projection, cross-tile routing and stable inspection of large surfaces.

## Impact

Changes affect the build compiler, the navigation package, spatial inspection, navigation tests and usage guidance. Games keep their scene recipes and clearance profiles. The pinned navcat implementation supplies rasterization, topology and queries.
