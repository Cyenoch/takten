# Design

## Context

The editor previews a batch through `editVoxel` and commits it through the conditional `voxel.edit` command. A regular add can skip occupied cells. The source stores ordered parts and their parent transforms. Animation binds whole parts.

## Goals / Non-Goals

**Goals** include deterministic generation in Bun and the browser and one reversible edit on the current model. Game-specific poses, automatic binding and changes to the runtime or file format are outside this change.

## Decisions

- Keep the box dimensions, colors and joint locations together in a pure `@takten/voxel` recipe. It returns standard insertions and absolute grid pivots in parent order. A merged stamp would lose per-segment ownership. The existing part hierarchy already carries distal segments when a proximal part moves.
- Use a wrist corner, positive Y up, right along positive X, left along negative X and thumb toward negative Z. Reflect box corners in X. At 0.01 meters per cell the longest reach is 0.19 meters. Preserve the document's scale.
- Use three segments for each finger, two on the thumb. Stagger the knuckles and finger lengths, curve the thumb away from the palm and taper the tips. Distinguish joints with the selected shade and relief.
- Share one 256-cell axis limit across validation, geometry and editor coordinates. Enforce the existing 2²¹ cell budget on the product of all three dimensions before allocating a grid.
- Reuse the editor's Parts controls, preview, revision checks and history. Check actual occupied boxes against the current grid before preview so cells in empty corners of the hand's bounds remain available.

## Risks / Trade-offs

- Occupied cells could conceal part of a digit. Reject the entire insertion with a location and allow repositioning.
- Existing IDs can collide. Report the duplicate and allow a distinct prefix. Existing documents and generated parts use the v1 schema and require no migration.
