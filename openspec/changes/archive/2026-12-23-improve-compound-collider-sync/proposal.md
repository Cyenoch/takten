## Why

Frostline has 1,024 terrain colliders on a fixed body. Composing every unchanged child frame every tick and scanning all colliders for each of 32 characters spends a significant share of the simulation time on unchanged terrain.

## What Changes

- Reuse a validated direct child's composed frame while all its source values and its owner still match.
- Resolve a character's unique solid collider through an index of the current definition set.

## Capabilities

### Modified Capabilities

- `system-physics3d` specifies refresh and restore behavior for compound colliders and character shape selection.

## Impact

The Rapier backend can derive both lookups locally. No additional serialized data or game configuration is needed.
