# Author 2D terrain from curves

## Why

Hand-drawn levels currently require coordinating path, artwork and collision edits. A control point change can leave characters standing off the illustrated ground.

## What Changes

- Edit a curve, edge style, fill and gameplay surface as a single source with a reversible preview.
- Derive stable ground and aligned navigation boundaries from the same reviewed contour as the visible terrain.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs` — Edit a curve, edge style, fill and gameplay surface as a single source with a reversible preview.
- `system-physics2d` — Derive stable ground and aligned navigation boundaries from the same reviewed contour as the visible terrain.

## Impact

P3. Path authoring, shapes, scene compilation, static ground and navigation baking. This change can proceed independently.
