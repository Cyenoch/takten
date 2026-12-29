# Proposal

## Why

A slope, a bridge, an interior floor and the stair beneath it can occupy the same horizontal position. A prop in the viewport, a player's foot and an action ray need to agree about the same authored surfaces through edits, scene changes and restoration.

## What Changes

- Query the highest permitted support or the nearest clipped world ray contact across terrain triangles and bounded affine planes. Carry the surface identity, level, material, contact point and geometric normal.
- Measure the support of a level rectangular base over the actual heightfield triangles. Share terrain sampling and change bounds between picking, attachment and placement.
- Provide a shared attachment plan for local feet on transformed hierarchies. Refresh affected feet when the terrain changes, with a conservative rebuild after unrelated replacements or structural edits.
- Expose grounding through the spatial editor's registered preview path. Keep unsaved previews, Play and restored simulation inputs consistent and preserve authored transforms.
- Include explicitly declared scene-only support geometry in replay identity, including projects whose contact input has no data file.

## Capabilities

### New Capabilities

### Modified Capabilities

- `system-3d-rendering` — support samples, clipped contacts, level bases and transform-aware attachment.
- `module-editor-launcher` — live support previews through the spatial viewport.
- `module-playtest-replay` — physical scene inputs without a separate asset file.

## Impact

The math package owns heightfield geometry and change bounds. The graphics feature owns deterministic support and attachment queries. The editor adapts the current document and mutable preview poses. Games supply authored feet, surfaces, floor membership and rules for water or construction. Consumers migrate their duplicate placement calculations to the new entry points. The query path runs on all game targets and in headless tools using existing dependencies.
