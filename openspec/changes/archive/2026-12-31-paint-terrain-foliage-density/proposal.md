# Proposal

## Why

The terrain brush edits heights and tint. Authors who use seeded surface scatter need to thin grass along a path without repainting the ground or moving nearby plants.

## What Changes

- Paint or erase an optional density mask on the existing terrain grid with one undo step per stroke.
- Sample the mask with the existing surface scatter operation. Show the affected footprint and a repeatable placement preview in the viewport.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Make a terrain's display density available to seeded scatter independently of shape and tint.
- `module-editor-launcher` — Edit density with the terrain tools and preview the same sampled placements as a game.

## Impact

Extend terrain authoring in `@takten/graphics3d` and the editor. Reuse `@takten/procgen` for placement. Projects choose models, spacing and how to render the resulting poses.
