# Place and connect 2D level objects

## Why

External map objects arrive as data. Authors still have to arrange for creation, field conversion and references in each game.

## What Changes

- Map object types and properties to registered prefabs, regions and scene links with stable identity.
- Paint, scatter and replace interactive objects in batches with preview, undo and reimport reconciliation.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs` — Map object types and properties to registered prefabs, regions and scene links with stable identity.
- `system-tilemap-dual-grid` — Paint, scatter and replace interactive objects in batches with preview, undo and reimport reconciliation.

## Impact

P2. Scene compilation, map imports, prefab editing and the tile palette. Work can start independently. Final integration consumes `protect-2d-map-edits`.
