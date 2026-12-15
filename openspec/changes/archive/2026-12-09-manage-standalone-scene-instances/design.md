## Design

Store the originating World in each `SceneInstance` and `PrefabInstance`. `despawnInstance(instance)` queues destruction of each live member in that World. Members include any reparented parts and additional roots. Standard ECS relation deletion policies still apply. Repeated despawn and already-dead handles use the normal queued destroy contract.

`prepareSceneAssets(app, documents, resolveAsset?)` accepts built `SceneData` for both scenes and prefabs. It reuses the asset collector and the asset service's dependency-aware wait. The default resolver uses the project's registered sequences and asset paths. Callers with a custom loader mapping can pass their resolver. Simulation scene preparation shares that path and continues to track dependencies in the scene library. Standalone preparation has the normal asset cache lifetime.
