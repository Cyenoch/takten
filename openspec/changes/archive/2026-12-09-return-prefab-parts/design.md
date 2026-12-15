## Design

Extend the scene instance interface with a prefab root and narrow the entity map's key type to the generated part IDs. `spawnPrefab` already has the runtime IDs when it queues structural work, so it can build the same stable-ID maps as `spawnScene` without querying the World. This applies to both simulation and presentation Worlds on all game targets.

Generate a `never` override shape for parts without overridable fields. This includes the part in the returned map's key type while preserving override validation. The return-type migration is update-in-place for root-only callers, and prefab documents and spawning order stay the same.
