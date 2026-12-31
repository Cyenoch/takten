# Design

## Context

The [terrain reader](../../../../packages/features/graphics3d/src/terrain.ts) stores one grid with heights and optional tint. The [surface scatter operation](../../../../packages/features/procgen/src/sampling.ts) already samples a density callback and derives positions, yaw and scale from seeded cells. The landscape rendering change owns foliage deformation.

## Goals / Non-Goals

Add one paintable scalar field for presentation. Keep species, placement budgets, instancing and gameplay obstacles under project control. Painting does not generate entity lists or collision shapes.

## Decisions

- Give the existing terrain document an optional `density` array in height-sample order, with finite values in [0, 1]. Validate length and values in the reader. Missing samples form an empty mask for authors opting in. Existing callers choose their own density as before. Preserve the field through ordinary height and color edits.
- Reuse [heightfieldAt](../../../../packages/math/src/heightfield.ts) with a read-only view of the density samples as scalar heights. Construct the view once per source revision. This keeps the same diagonal, edge rules and local units without another interpolation implementation. Expose the sampler from `@takten/graphics3d` and pass it into `scatterSurface` at the consumer. The two feature packages stay independent.
- Extend [terrain.stroke](../../../../packages/features/graphics3d/src/terrainCommands.ts) with a density target. Erasing targets zero. Use the [current sweep](../../../../packages/features/graphics3d/src/terrainBrush.ts), falloff, bounds and stroke-start values. Allocate the array on the first effective edit. Keep mask changes out of `terrainShape` and the height mesh update path.
- In the [editor brush](../../../../packages/tools/editor/src/client/viewport/terrainBrush.ts) draw placement markers for the edited patch using the same explicit seed, spacing and local surface as the game example. Transform the resulting poses with the tile. Use half-open scatter rectangles so adjacent tiles share edge samples without repeating candidates. Commit the released stroke through the existing session.

## Risks / Trade-offs

A dense mask increases document size only where painted. Verify a cropped tile on a non-square grid, the diagonal and the shared edge. Check undo, saved Play and replay identity on the same inputs. A game opting into the sampler uses the same pure arithmetic on Web and both mini-game targets. No extra terrain texture or runtime scatter loop is required.
