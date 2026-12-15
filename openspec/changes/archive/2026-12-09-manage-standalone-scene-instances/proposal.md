## Why

Standalone scenes and prefabs need a way to prepare their assets and remove all their entities together. This lets a presentation World own a visual scene or overlay independently of simulation scene switches.

## What Changes

- Despawn a spawned scene or prefab instance using its recorded entity IDs.
- Prepare the asset dependencies of any supplied set of built scenes and prefabs.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs` gains standalone instance teardown and asset preparation.

## Impact

Both interfaces live in `@takten/scene/runtime` and work on all game targets.
