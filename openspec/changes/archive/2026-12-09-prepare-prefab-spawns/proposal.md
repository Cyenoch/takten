## Why

Per-step spawning of simple authored prefabs currently pays for document-wide override validation, transform traversal and construction of instance handles and command payloads. High-frequency spawns need the authored defaults and deterministic ordering with a cost close to direct ECS commands.

## What Changes

- Add a prepared root spawner for a single transformless prefab entity. Validate its override layout during setup and return its entity ID on each spawn.
- Capture the selected override values when the caller queues a spawn. Keep deferred blueprint order, authored defaults, lifecycle listeners and scene membership.
- Apply the development asset preparation check to both App Worlds, including when the caller passes only `{ world }`.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs`
- `module-localization-tables`

## Impact

`@takten/scene/runtime` adds `preparePrefabSpawn`. The prepared spawner reuses the ECS command queue and the same blueprint initialization path as `spawnPrefab`.
