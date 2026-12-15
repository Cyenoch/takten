## Why

Code needs to address individual prefab parts without depending on the runtime hierarchy or traversal order.

## What Changes

- **BREAKING** `spawnPrefab` returns a prefab instance with `root` and stable ID maps. Callers that need an entity ID read `instance.root`.
- Generate types for every resolved part, including nested and tag-only parts.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs`: Runtime instances expose the prefab's stable part IDs.

## Impact

`@takten/scene` owns the return type and generated prefab shapes. Root-only callers such as `@takten/procgen` read `.root`.
