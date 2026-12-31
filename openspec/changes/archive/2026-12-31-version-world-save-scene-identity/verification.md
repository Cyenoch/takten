# World save verification

## Release boundary

The fixtures in [sceneSnapshot.test.ts](../../../../packages/features/save/src/sceneSnapshot.test.ts) came from the published `@takten/save` and `@takten/ecs` 0.1.0-alpha.7 packages and `@takten/scene` 0.1.0-alpha.9. Both use seed 5 and a capacity of four entities. The plain World spawned one entity. The scene App entered `dock.scene` with one part. Changing its ID from `locker` to `barrel` produced identical v2 bytes and the old reader assigned the destination name.

The published reader removed an extra `world.scenes` field from a v2 image during repair. With the original save kind it rejected a v3 image as `INVALID`. Reading the new `harbor` version 2 slot returned `newer`, and a write from version 1 failed with `NEWER`. All storage keys and values matched their pre-write copies.

## Regression coverage

Run from the workspace root with Bun 1.5.0.

```sh
bun run test packages/features/save packages/scene packages/replay packages/net examples/reedport packages/backends/physics3d-rapier/src/history.test.ts
```

- [Scene identities](../../../../packages/scene/src/identity.test.ts) compare actual `buildScene` output with custom `defineBlueprint` layouts. Omitted fixed-array slots use the registered defaults, including null entity references. The same document with a different element default produces different live values and a different revision.
- [Save and restore](../../../../packages/features/save/src/sceneSnapshot.test.ts) checks same-visit scope identity through destruction, slot reuse and revival. A foreign occupant of the same ID invalidates the old mapping. Nested unions protect the complete World record while allowing repair of sibling data. Headless and presented Apps match for 120 successive steps across scene transitions and a paged rollback reproduces the exact Arena bytes.

Additional local checks exercised a serialized 120-step recording with a destructible wall. Seeking to steps 117, 2, 7, 0 and 120 kept the original scope and emitted zero enter, leave or cleanup events. A 120-step network `syncTest` at depth four reproduced the final hash in the same scope. JavaScript blueprints using `Int32Array` and ordinary arrays produced equivalent values and identities. Five union shapes rejected unknown fields both at the image root and inside a scene target.

## Bundle and capture cost

A Bun production browser build exporting `defineSave` and `openSaves` contributed zero output bytes from the scene package or World image module. The World save build included the runtime entry and excluded scene authoring, document parsing and editor modules.

On macOS arm64, for 4,096 scene parts each holding a three-slot integer field initialized with a one-element prefix, the median of 60 samples after ten warmups was 0.067 ms for scene identities, 0.468 ms for complete capture and 0.128 ms for same-visit raw restore. These local measurements describe the fixture and host. The Arena bytes matched after the probes.
