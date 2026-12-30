# Keep navigation and terrain edits in sync

## Why

Extending a two-cell floor to three cells updates its drawn extent but leaves the finite navigation grid two cells wide. The same floor built at full size has a valid route.

## What Changes

- Publish one committed terrain result to rendering, collision, occlusion and navigation across growth, erasure and restore.
- Refresh finite grid coverage and invalidate stale routes when its origin or extent changes.

## Capabilities

### Modified Capabilities

- `system-tilemap-dual-grid` — Publish one committed terrain result to rendering, collision, occlusion and navigation across growth, erasure and restore.
- `system-navigation-ai-procgen` — Refresh finite grid coverage and invalidate stale routes when its origin or extent changes.

## Impact

P0. Tilemap integration, grid navigation and consumers of edited terrain. This change can proceed independently.
