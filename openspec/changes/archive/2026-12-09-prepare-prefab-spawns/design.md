## Context

The usual `spawnPrefab` path supports hierarchies, cross-part references, and a full instance handle. Those operations introduce work even when a step system only needs the root of a transformless entity.

## Decisions

- Bind the root's blueprint and a reusable override record to `preparePrefabSpawn`. Validate the layout once. The caller can assign new values to the selected fields before each call to the returned function.
- Capture values in recycled command payloads, including fixed-array values. Lease a payload until its command completes or is dropped. Commands enqueued by add listeners use their own payload.
- Use the original ECS blueprint application path to preserve row allocation, add listener values, and failure cleanup. Add scene membership in blueprint order.

- Development prefab checks locate the asset service through the target World’s owning App. Both App Worlds are registered before system setup. Standalone Worlds and Apps without an asset service have no registry to consult.

## Trade-offs

Storage grows to fit the peak simultaneous spawn commands for each prepared spawner and is reused on subsequent steps. Prefabs with transforms, child entities, authored entity references or relations use `spawnPrefab`.
