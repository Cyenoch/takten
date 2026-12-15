## Why

A dual-grid terrain needs `maskTiles`: 16 packed cells in corner-mask order. Artists draw the 16 tiles as one block on an atlas in whatever order suits them, so every game wrote 16 `packCell` calls and had to get the bit order of each corner right by hand. A wrong entry silently shows the wrong transition tile.

## What Changes

- `dualGridMaskTiles({ source, column, row, columns, layout })` in `@takten/tilemap`: `layout` lists the corner mask of each sheet tile row by row; the function returns the `maskTiles` array for `createDualGrid`, `linkDualGrid` and `spawnDualGridTilemap`.
- A layout that does not name each mask `0..15` exactly once is rejected with the offending position.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `system-tilemap-dual-grid`: adds a requirement for mapping an atlas block to dual-grid masks.

## Impact

- `packages/features/tilemap` (`dualGrid.ts`, `index.ts`, README, tests). The evaluator, editor and file formats are unchanged.
