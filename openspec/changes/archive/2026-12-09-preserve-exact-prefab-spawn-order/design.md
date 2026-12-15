## Design

`spawnPrefab(app, prefab, overrides, parent, { sceneMember: false })` suppresses implicit scene membership. Default behavior and the parent argument stay intact. The existing transform matrices, relation wiring and scene-switch rule for entities with `Transform2D` still apply.

A blueprint reserves an ID at the same point as `spawn`, then attaches components in blueprint order. Overrides to existing blueprint entries merge into their initial values and extra components follow in override order. Within a prefab, parts are allocated and their blueprints queued in compiled stable ID order. Internal references and relations are resolved after the blueprint commands. A migration must reproduce the same sequence of successful commands, components and final values, including implicit components and later patches when present. The ECS test compares the allocated IDs, dense and packed sparse query iteration, and Arena state against an incremental build.
