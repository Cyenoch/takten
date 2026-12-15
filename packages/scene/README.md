# `@takten/scene`

Scenes and prefabs as JSON documents: reading, checking, migrating, expanding, compiling and spawning them.

```json
{
  "entities": {
    "slime-a": {
      "overrides": { "body": { "Transform2D": { "x": 120 } } },
      "prefab": "prefabs/slime"
    },
    "wall": { "Solid": {}, "Transform2D": { "x": 40 } }
  }
}
```

```ts
const registry = new ComponentRegistry().use(transform, sprite, game); // `authoring` of each package
const { documents } = await loadDocuments(files, registry, ["scenes/room.scene"]);
const options = {
  documents,
  registry,
  resolveAsset: (kind: string, path: string) =>
    kind === "sequence" ? assets.sequence(path) : assets.asset(kind, path),
};
spawnScene(app.world, compileScene("scenes/room.scene", options));

const prefabs = compilePrefabs(prefabFiles, options); // `prefabFiles` is generated
const slime = spawnPrefab(app, prefabs.slime, { body: { Health: { max: 50 } } });
const eye = slime.entities.get("eye"); // typed stable part IDs, including nested paths
```

- **Files are canonical.** Sorted keys, no default values, no arrays: the same content is always the same text, and two people adding entities do not conflict.
- **Ids are stable.** `slime-a/eye` is the entity `eye` of the instance `slime-a`. Runtime ids are never written to a file.
- **Documents hold names, components hold numbers.** An enum is written as its name, an asset as its path, an entity as its id. Overrides in `spawnPrefab` are component values: numbers and handles.
- **Fixed arrays can name their slots.** Use `slot-0`, `slot-1`, and so on, or `p0x`, `p0y`, `p1x`, and so on for point coordinates. Omitted slots use the element default. Lists of ordinary item IDs are still read in lexical order. Use one convention per list.
- `spawnPrefab` returns `root`, `entities` (stable ID to runtime ID) and `stableIds` (the reverse map). The IDs are available when queued. The entities are live after the next flush.
- `spawnPrefab(app, prefab, overrides, parent, { ownership: "caller" })` (or `{ sceneMember: false }`) skips the implicit `SceneScoped` tag so caller-owned spawns survive scene switches (even with `Transform2D`), and `{ ownership: "persistent" }` marks entities `Persistent`. Prefab parts reserve IDs and queue blueprints in stable ID order, then queue reference patches and relations. To match a handwritten spawn, reproduce this order and include the same initial transform matrices when present.
- Use `spawnScene(app.presentation, scene)` or `spawnPrefab({ world: app.presentation }, prefab)` for visuals. `despawnInstance(instance)` queues destruction of all its members in the spawning World. Normal relation deletion rules apply.
- `prefabPart(prefab, partId)` extracts a self-contained branch of a compiled prefab by its resolved stable ID (rejecting missing IDs and references/relations to excluded entities), and `spawnPrefabPart(app, prefab, partId, overrides, parent, options)` spawns and attaches that branch onto an existing parent entity or as a root, inheriting scene ownership from `parent` when `ownership`/`sceneMember` is omitted and supporting clean replacement via `options.replace` without rebuilding the parent prefab.
- Before spawning a standalone set, run `prepareSceneAssets(app, [sceneData, prefabData])`. It waits for the built documents' asset dependencies with the normal asset cache lifetime. Pass the same `resolveAsset` as compilation or loading when using a custom resolver. In development, both prefab spawn APIs check the owning App's asset registry before reserving entities, including for `{ world: app.presentation }`.
- **Problems have a place.** `DocumentError.issues` lists every problem with file and JSON Pointer. A change to something its prefab no longer has is kept and reported as a warning.
- Derived components (`GlobalTransform2D`) are added on spawning and are not registered.

## Shipped games

The registry, the parser, migrations and editor hints are for tools. A build turns every scene and prefab into JSON with `buildScene`, and the game reads that with `@takten/scene/runtime`:

```ts
// build
const text = JSON.stringify(buildScene("scenes/room.scene", { documents, registry }));

// game
import { loadPrefabs, loadScene, spawnScene } from "@takten/scene/runtime";

const options = { components: app.components, relations: app.relations, resolveAsset };
spawnScene(app.world, loadScene(roomData, options));
const prefabs = loadPrefabs(prefabFiles, builtPrefabsByFile, options);
```

- Prefabs are expanded and enum names replaced; assets stay paths, so `resolveAsset` starts loading them.
- `compileScene` is `buildScene` plus `loadScene`, so the editor and a shipped game spawn the same World.
- A component the App does not have, or a field of another type, is an error that names the scene and the entity. Build again after changing components.

## High-frequency prefab spawns

For a single transformless entity with no authored relations or entity references, prepare a spawner once in the system factory. It returns the reserved `EntityId` and queues the components in blueprint order.

```ts
import { preparePrefabSpawn } from "@takten/scene/runtime";

const overrides = { reward: { Score: { points: 0 } } };
const spawnReward = preparePrefabSpawn(app, prefabs.reward, overrides, { sceneMember: false });

// In the step system
overrides.reward.Score.points = points;
const id = spawnReward();
```

Select the fields during preparation, then update their values in place. Keep the same part and component objects. Development builds report changes to that layout. Each call captures the selected field values, including the contents of fixed arrays, so queued spawns keep their inputs even if the system edits them again before the flush. Fields outside the override layout retain their authored values. The spawner reuses payloads at its observed peak queue depth. Use `spawnPrefab` for hierarchies or when you need the part map.

Run `NODE_ENV=production bun packages/scene/bench/prefabThroughput.bench.ts` from the repository root to compare spawn, flush and destroy throughput.

## Switching scenes

```ts
// setup, in an App with `scenesPlugin`
const addScene = provideScenes(app, [hall, cave], { resolveAsset, names });
enterScene(app.world, "hall.scene");

// in a system
requestScene(world, "cave.scene");
```

- **The switch is simulation.** The request is part of the state, and the next step starts with the switch, so recordings, snapshots and other machines switch in the same step. Call `requestScene` from systems; presentation/UI calls `requestSceneChange` so the request is pause/step-safe and captured by `SceneInput` for deterministic replay.
- **What goes.** Only entities explicitly owned by the leaving scene (`SceneScoped`, aliased as `SceneMember` — e.g. entities spawned by a scene layout, `ctx.spawn(...)`, `markSceneOwned`, or default `spawnPrefab`), regardless of whether they have `Transform2D`, unless protected by `Persistent` (`KeepOnSceneSwitch`) or a `Persistent` `ChildOf` ancestor.
- **What stays.** Entities marked `Persistent` (`KeepOnSceneSwitch`) and everything below them in `ChildOf`, plus all caller-spawned entities never marked `SceneScoped` (even if they carry `Transform2D`, such as cameras, HUDs, or caller-owned prefabs). They keep their IDs. If a `Persistent` entity is below a `SceneScoped` entity that goes, the switch throws. A field that holds an entity which went is not cleared; check it with `world.isAlive`, as always.
- **Clients of `hostWorld` (`@takten/net`).** Entities of the host have to outlive the client's own switch: one that arrived before it would be destroyed and not sent again. Tag them with `Persistent` (`KeepOnSceneSwitch`) or omit `SceneScoped`; they go when the host destroys them.
- **Loading is not simulation.** The switch never waits for files, so load them before, e.g. while the player walks to the door. In multiplayer, request the scene once everyone is ready:

```ts
await platform.loadSubpackage("cave"); // only if the scene is in one
await prepareScene(app, "cave.scene", [batPrefab]); // with the prefabs that code spawns there
```

- `prepareScene` loads what the scene names and what those files need, and rejects with every file that failed. The World does not change. A picture that was not prepared appears late. Without a file that steps read, such as a tile map or a clip, the switch throws, names the file, and the old scene stays as it is. Which files these are is said by the hint `inSteps`, which every field with a file has to have: `SimParticles.effect` is one, `ParticleEmitter.effect` is not. An effect that only a clip puts into `SimParticles.effect` is not checked: without `prepareScene`, which loads it too, the step that plays it can throw. `enterScene` does not check: it is for setup, before the first step.
- `missingInSteps(app, file)` lists what such a switch would throw about, e.g. to say it before the player opens the door. For setup and presentation: a step must not decide anything by it.
- What was prepared stays until the next switch, so the way back can be prepared at any time. In a `ready` callback `prepareScene` waits until the scenes are provided, so the first scene can be prepared there.
- **The old scene is freed by itself,** `ROLLBACK_WINDOW` steps after the switch, when no rollback can undo it. What the new scene, its prefabs from `prepareScene` or a kept entity names stays, and so does what was used in the last frame. For a kept entity that is what its scene gave it: a picture that code gave it later only stays while it is shown. This needs `@takten/assets` in the App and `app.frame`.
- `sceneAssets` lists what the fields name, for checks and loading of your own. `expand` replaces an asset by what is really loaded: the frames of a sequence, a tile map with its pictures, nothing for a text (`asset === "string" ? [] : undefined`). Prefabs that code spawns have to be in the list of scenes.
- `requestScene` and `enterScene` throw for a scene that is not there yet. Give `provideScenes` the option `notLoaded`, a map from file to what is missing, and the error says that too. `providedScene(world, file)` gives the data of a scene that is there, e.g. for `sceneAssets`.
- `sceneEntity(world, "lamp-1")` finds an entity by its id in the scene, also after a switch or in a restored World, and `sceneIdOf(world, entity)` is the way back. If a kept entity and one of the current scene have the same id, the name is that of the one spawned last, and of the kept one once that is gone. It looks through all entities of the scene, so use it in tests, tools and setup, not every step.
- A scene is linked in the step of its switch, because `resolveAsset` may write to the World, as it does for texts. `currentScene(world)` tells which one it is and counts the switches.

## Typed TypeScript scenes (`defineScene`) and TSX screen binding

Scenes can be authored as strongly-typed TypeScript modules with optional `.scene` layouts, direct TSX screen component bindings (no string `screenId` lookup tables), typed parameters, and `SceneContext.scope`-managed lifecycle hooks:

```ts
import {
  SceneScreenHost,
  defineScene,
  defineSceneResource,
  registerScenes,
  requestSceneChange,
} from "@takten/scene/runtime";

interface BattleParams {
  readonly level: number;
}
interface BattleScreenProps {
  readonly level: number;
  readonly onExit: () => void;
}

const BattleState = defineSceneResource("BattleState", {
  create: () => ({ wave: 1 }),
});

const BattleScene = defineScene<BattleParams, BattleScreenProps>({
  id: "battle",
  layout: "scenes/battle.scene", // optional: .scene path, SceneData, or CompiledScene
  screen: BattleScreen, // direct TSX component reference: (props: BattleScreenProps) => UiChild
  screenProps: (ctx) => ({
    level: ctx.params.level,
    onExit: () => requestSceneChange(ctx.world, TitleScene),
  }),
  onEnter(ctx) {
    ctx.resource(BattleState);
    const enemy = ctx.spawn(); // auto-marked SceneScoped
    void enemy;
  },
  onLeave(ctx) {
    // Runs before ctx.scope, resources, screen unmounts, and SceneScoped entities tear down.
    void ctx.params.level;
  },
});

registerScenes(app, [TitleScene, BattleScene]);
requestSceneChange(app, BattleScene, { level: 3 });
```

- `SceneScreenHost` (or `registerSceneScreenHost`, or `SceneUiHost.mountScreen`) mounts the typed `screen` component on scene enter/restore and unmounts it deterministically on leave, world dispose, and time-travel scrub via `SceneContext.scope`.
- Scene parameters passed to `enterScene`, `requestScene`, and `requestSceneChange` are canonically serialized into Arena buffers (`SceneInput`, `SceneParams`, `NextSceneParams`) so `ReplayRecorder`, `ReplayPlayer`, and snapshot rollback reproduce typed transitions identically.

## Showing a document that is being edited

```ts
const next = resolveDocument(documents, registry, file, shown);
instance = patchScene(world, instance, compileChanges(shown, next, { registry, resolveAsset }));
```

With the previous result, `resolveDocument` only looks at what changed, and every other entity stays the same object. `patchScene` then changes only those entities in the World. It is for tools: ids of entities that stay do not change, but slots and the order of siblings can differ from a fresh spawn.

## Components and presets

A package describes its components to the editor in `src/authoring.ts`; the convention is in the [Takten README](../../README.md#authoring-entries).

`min` and `max` are enforced when a document is read or edited. `step`, `color`, `angle` and `bits` choose the control in the editor; animations also use the last three to mix values.

`title` and `group` of a field, and `title` of a preset, are for people. The registry has them in English and Chinese: `registry.preset(id).title`, `registry.get("NineSlice").labels.get("width")`, `registry.groupTitle("size")`. Without a hint the Chinese name is the key.

`enumTitles` names the values of an `enum`, or of a project list (`names`): `labels.get("shape").enumTitles.get("box")`. Values like `none` and `loop` have a name already. Documents still store the key.

`onlyFor: { field: "shape", values: ["box"] }` says that a field has no effect unless another enum, boolean or integer of the component has one of these values, e.g. `{ field: "pointCount", values: [0] }`. If that one has no effect itself, neither has this one. `fieldApplies(type, "halfWidth", values)` answers it for the values of a component. It is for display only: nothing is dropped or reset, and files and commands can set the field at any time.

A colour is a `u32` and text in documents. `color: true` is 0xRRGGBB and `"#rrggbb"`, `color: "alpha"` is 0xRRGGBBAA and `"#rrggbbaa"`. `parseColor` (always with alpha) and `colorText` of `@takten/math` convert them.

To rename or remove a field, raise `version` and add a migration:

```ts
[
  Health,
  {
    version: 2,
    migrations: { 1: ({ hp, ...rest }) => (hp === undefined ? rest : { ...rest, max: hp }) },
  },
];
```

A migration gets only the fields that were written, also for overrides. Old files load as they are. `migrateDocuments(files, registry, paths)` rewrites them and returns what changed; it writes nothing if any file is invalid.

## Relations

A relation that a package registers looks like a component with one field, the other entity. The parent in the tree (`ChildOf`) is `parent`, as before.

```json
{
  "entities": {
    "door": { "Collider2D": {}, "RigidBody2D": {}, "Transform2D": { "x": 30 }, "Velocity2D": {} },
    "frame": { "Collider2D": {}, "Transform2D": {} },
    "hinge": {
      "Joint2D": { "anchorAX": -30 },
      "JointA": { "target": "door" },
      "JointB": { "target": "frame" }
    }
  }
}
```

```ts
defineAuthoring({
  relations: [[JointA], [JointB, { optional: true }]], // `optional`: the target may be left out
  components: [[Joint2D, { needs: [JointA] }]],
});
```

- Targets are named, renamed and overridden like entity fields. Code can give one too: `spawnPrefab(app, prefabs.rope, { end: { JointB: { target: hook } } })`.
- `missing-relation` is an error: a component without a relation it needs, a relation without its target, a target that does not exist, also an optional one, or the entity itself.
- Only exclusive relations, which have one target. Deleting a body in the editor does not delete its joints, as it would in the game, but reports them.

## Names of layers and buses

A field with the hint `names: "layer"` stores an index into a list the game defines; documents store the name. The registry gets the lists from the same values the game uses: `new ComponentRegistry({ names: { layer: layerNames, bus: buses } })`.

- Reordering a list changes no document. Named values are never left out as defaults, because the default moves with the order.
- A mask (`names` plus `bits: true`) is the names of its bits, sorted and separated by spaces; `""` is empty. An override replaces the whole mask. A mask left at its default holds the bits of every name once compiled.
- A name the list does not have, e.g. after a rename in code, keeps the document readable and is an `unknown-name` error with file and field, so the scene does not compile. The command `names.rename` fixes every document in one undo step. A number in place of a name is rejected.
- Shipped scenes keep names too: `loadScene` looks them up in `names` of its options, the game's own lists.

## Table-selected prefabs

Declare `col.asset("prefab")` and put a project-relative path such as `prefabs/stand.prefab` in the CSV cell. The build checks the path and the table editor offers the project's prefabs. Read the row through `app.get(Tables).get(props, id)` and get its built data with `documents[row.prefab]` from `@project/documents`. Include that data in `prepareSceneAssets(app, [data])` or the `spawned` argument to `prepareScene(app, scene, [data])`. Pass the same data to `loadPrefab` and use the result with `spawnPrefab`. When using a custom asset resolver, pass it to both preparation and compilation.

## Unified timelines (`createEntityTimelineAdapter`)

Scene-level declarative timelines use `@takten/animation`'s unified timeline kernel (`UnifiedTimelinePlayer` + `TimelineDocSchema`) with `createEntityTimelineAdapter` from `@takten/scene` / `@takten/scene/runtime` to animate entity and prefab component fields alongside UI, camera, audio cues, and sub-clips:

```ts
import { createUnifiedTimelinePlayer } from "@takten/animation";
import { compileTimelineDoc } from "@takten/animation/documents";
import { createEntityTimelineAdapter } from "@takten/scene/runtime";

const timeline = compileTimelineDoc(timelineText, "cutscenes/intro.timeline.json", {
  registry,
  resolveAsset,
});
const player = createUnifiedTimelinePlayer(timeline, {
  adapters: {
    entity: createEntityTimelineAdapter({
      world: app.world,
      components: app.components,
      targets: sceneInstance, // SceneInstance, Map<string, EntityId>, Record, or resolver function
    }),
  },
  onMarker(event) {
    /* handle named timeline markers */
  },
});

player.seek(0.5, { scrub: true }); // evaluates entity properties without firing markers or cues
player.advance(1 / 60); // advances playback and fires markers/cues in timestamp order
```

- `compileTimelineDoc` (in `@takten/animation/documents`) validates `TimelineDocSchema` with JSON Pointer `DocumentError` issues and encodes `enumField`, `shortString`, `color`, and `angle` (`shortest: true`) entity tracks via `@takten/scene`'s `encodeScalarValue`.
- `createEntityTimelineAdapter` resolves entities by stable name or prefab part ref, writes scalar/`enumField`/`shortString`/`color` fields directly, and refreshes `GlobalTransform2D` hierarchies via `refreshTransformTrees` on `endApply`.

## Generated files

| Function                                   | Result                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------ |
| `generatePrefabTypes(documents, registry)` | A module with `prefabFiles`: wrong names in `spawnPrefab` do not compile |
| `generateJsonSchema(kind, registry)`       | JSON Schema for completion and checks in text editors                    |
