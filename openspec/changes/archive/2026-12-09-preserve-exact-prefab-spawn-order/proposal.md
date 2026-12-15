## Why

A step system that switches from handwritten construction to a prefab must preserve entity IDs and iteration order so that existing replay hashes still match. A scene ownership tag can also alter the component set of entities the game manages independently.

## What Changes

- Allow callers to skip the implicit `SceneMember` tag on prefab parts.
- Document and verify the allocation and insertion order of blueprint spawning relative to incremental ECS commands.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs` gains explicit control over prefab scene membership.
- `system-ecs-determinism` specifies the order of blueprint spawning.

## Impact

`@takten/scene` exposes the additional spawn option. `@takten/ecs` documents the existing ordered behavior. Both work on all runtime targets.
