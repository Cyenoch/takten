## Design

The build discovers project prefab paths with the same scan used to compile documents. It publishes those paths as the `prefab` asset kind for table validation and generated types. CSV cells retain the project-relative path including `.prefab`. Game code selects the matching `SceneData` from `@project/documents` and uses `loadPrefab` and `prepareSceneAssets` with that same data. The table editor draws its choices from the open project's document set.

Development builds keep the resolved file handles with the compiled prefab. When `spawnPrefab` receives an App with an asset registry, it checks those handles before reserving entities and points the caller to `prepareSceneAssets` if files are missing. The check never starts a load.
