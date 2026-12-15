# Presentation tilemap assets

## Why

Decorative maps with authored cells need the same presentation-only lifetime as decorative dual grids. Spawning them in the simulation world ties visual assets to rollback and physics.

## What Changes

- Add `spawnPresentationTilemap` for loaded or defined maps with explicit cells.
- Spawn one presentation root and one read-only child per layer using the existing Pixi presentation sync.

## Capabilities

### Modified Capabilities

- `system-tilemap-dual-grid`: Display authored tilemap layers in the presentation world.

## Impact

`@takten/tilemap` gains a spawn helper with the placement options and return shape of `spawnTilemap`.
