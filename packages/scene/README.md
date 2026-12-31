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

- **Files are canonical.** Sorted keys, omitted defaults and stable IDs for component lists ensure that the same content is always the same text, and two people adding entities do not conflict.
- **Ids are stable.** `slime-a/eye` is the entity `eye` of the instance `slime-a`. Runtime ids are never written to a file.
- **Documents hold names, components hold numbers.** An enum is written as its name, an asset as its path, an entity as its id. Overrides in `spawnPrefab` are component values: numbers and handles.
- **Fixed arrays can name their slots.** Use `slot-0`, `slot-1`, and so on, or `p0x`, `p0y`, `p1x`, and so on for point coordinates. Omitted slots use the element default. Lists of ordinary item IDs are still read in lexical order. Use one convention per list.
- `spawnPrefab` returns `root`, `entities` (stable ID to runtime ID) and `stableIds` (the reverse map). The IDs are available when queued. The entities are live after the next flush.
- `spawnPrefab(app, prefab, overrides, parent, { ownership: "caller" })` skips the implicit `SceneScoped` tag so caller-owned spawns survive scene switches (even with `Transform2D`), and `{ ownership: "persistent" }` marks entities `Persistent`. Prefab parts reserve IDs and queue blueprints in stable ID order, then queue reference patches and relations. To match a handwritten spawn, reproduce this order and include the same initial transform matrices when present.
- `spawnScene(world, scene)` checks the complete instance before allocating IDs. If the World lacks entity slots or sparse rows for its declared components, it throws `CAPACITY_EXCEEDED` and leaves the World intact.
- Use `spawnScene(app.presentation, scene)` or `spawnPrefab({ world: app.presentation }, prefab)` for visuals. `despawnInstance(instance)` queues destruction of all its members in the spawning World. Normal relation deletion rules apply.
- `prefabPart(prefab, partId)` extracts a self-contained branch of a compiled prefab by its resolved stable ID (rejecting missing IDs and references/relations to excluded entities), and `spawnPrefabPart(app, prefab, partId, overrides, parent, options)` spawns and attaches that branch onto an existing parent entity or as a root, inheriting scene ownership from `parent` when `ownership` is omitted and supporting clean replacement via `options.replace` without rebuilding the parent prefab.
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
- If a tool already has a resolved document, `buildResolvedScene(resolved, registry)` compiles it directly, preserving the simulation and presentation links.
- A component the App does not have, or a field of another type, is an error that names the scene and the entity. Build again after changing components.

## Spatial prefabs

Register `graphics3D()` after the transform, assets, sprite and camera plugins and before the renderer. Use the transform, camera and graphics3d authoring entries in the document registry. Save the following files side by side, with both model files in the asset directory.

`actor.prefab`

```json
{
  "root": "body",
  "entities": {
    "body": { "Transform3D": { "x": 2 }, "Model3D": { "source": "actor.glb" } }
  }
}
```

`stage.scene`

```json
{
  "entities": {
    "stand": { "Transform3D": { "x": 3 } },
    "fox": {
      "parent": "stand",
      "prefab": "actor",
      "overrides": { "body": { "Model3D": { "source": "Fox.glb" } } }
    }
  }
}
```

Build `stage.scene` with both documents in the map and pass the result to `provideScenes`. Await `prepareScene(app, "stage.scene")` and call `enterScene(app, "stage.scene")`. The scene loads only `Fox.glb`. Its stable part `fox/body` already has world X = 5 in `GlobalTransform3D.m03` before the first frame.

To spawn the original actor separately, include the built prefab in the third argument to `prepareScene` and load it with `loadPrefab`. Pass numeric asset handles for runtime overrides. After the next flush, `spawnPrefab` and `spawnPrefabPart` have initialized both the current and previous poses, including through parents without transforms. A persistent actor or a presentation World still using a model keeps it through scene cleanup.

## Display parts and dynamic sources

A scene can place gameplay and art in one hierarchy. A game part may carry a `presentation.components` map. It inherits the sampled game transform, including shear. Put any local offset on a child with `domain: "presentation"`. Ordinary component fields and relations stay in their own World. The registry can restrict a component or relation to one domain.

`prefabs/lamp.prefab`

```json
{
  "root": "post",
  "dynamicBinding": { "sources": ["post"], "appearances": ["night"] },
  "entities": {
    "post": {
      "Transform3D": {},
      "presentation": { "components": { "Model3D": { "source": "post.glb" } } }
    },
    "bulb": {
      "domain": "presentation",
      "parent": "post",
      "Transform3D": { "y": 2 },
      "Light3D": { "kind": "point", "color": "#ffa030" }
    }
  }
}
```

Static placements use `SceneOrigin`. Declare `dynamicBinding` on the enclosing prefab for `spawnPrefab`, `spawnPrefabPart` and `context.spawn`. Each source is a unique resolved game part with `Transform3D`, such as `left/post`. The optional appearance is a declared name selected at spawn. The default uses key zero. The build registers the complete set before creating the World. For a manually assembled App call `configurePrefabBindings(builder, prefabs)` with all simulation prefabs, including deferred ones, before `buildApp`. Keep declarations when stripping art. Changing them requires a new checkpoint. An empty set adds no storage.

Use `sceneEntities["scenes/main.scene"](instance).require(app.world, "lamp/post")` for a required game part. The generated `PresentationParts` type maps each layout or prefab file to its visual IDs. Read `presentationOf(app, source, "lamp/bulb")` after reconciliation in a frame, `sourceOfPresentation(app, displayed)` for a hit, and `presentationPart(app, instance, id)` for an independent visual. A pending or retired part returns `undefined`.

In editor, CLI or MCP edits, use `domain: "presentation"` to address the displayed component on a game part. The same selection works for `component.set`, `override.apply`, `override.revert` and field inspection. Visual children carry their own domain. A visual-only refresh preserves the selected simulation step. A change to game fields or physics requires restarting playback.

## High-frequency prefab spawns

For a single transformless entity with no authored relations or entity references, prepare a spawner once in the system factory. It returns the reserved `EntityId` and queues the components in blueprint order.

```ts
import { preparePrefabSpawn } from "@takten/scene/runtime";

const overrides = { reward: { Score: { points: 0 } } };
const spawnReward = preparePrefabSpawn(app, prefabs.reward, overrides, { ownership: "caller" });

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
- **What stays.** Entities marked `Persistent` (`KeepOnSceneSwitch`) and everything below them in `ChildOf`, plus all caller-spawned entities never marked `SceneScoped` (even if they carry `Transform2D`, such as cameras, HUDs, or caller-owned prefabs). They keep their IDs. A surviving subtree detaches from a departing parent before the parent is destroyed. A field that holds an entity which went is not cleared; check it with `world.isAlive`, as always.
- **Clients of `hostWorld` (`@takten/net`).** Entities of the host have to outlive the client's own switch: one that arrived before it would be destroyed and not sent again. Tag them with `Persistent` (`KeepOnSceneSwitch`) or omit `SceneScoped`; they go when the host destroys them.
- **Loading is not simulation.** The switch never waits for files, so load them before, e.g. while the player walks to the door. In multiplayer, request the scene once everyone is ready:

```ts
await platform.loadSubpackage("cave"); // only if the scene is in one
await prepareScene(app, "cave.scene", [batPrefab]); // with the prefabs that code spawns there
```

- `prepareScene` loads what the scene names and what those files need, and rejects with every file that failed. The World does not change. A picture that was not prepared appears late. Without a file that steps read, such as a tile map or a clip, the switch throws, names the file, and the old scene stays as it is. Which files these are is said by the hint `inSteps`, which every field with a file has to have: `SimParticles.effect` is one, `ParticleEmitter.effect` is not. An effect that only a clip puts into `SimParticles.effect` is not checked: without `prepareScene`, which loads it too, the step that plays it can throw. `enterScene` does not check: it is for setup, before the first step.
- `missingInSteps(app, file)` lists what such a switch would throw about, e.g. to say it before the player opens the door. For setup and presentation: a step must not decide anything by it.
- What was prepared stays until the next switch, so the way back can be prepared at any time. In a `ready` callback `prepareScene` waits until the scenes are provided, so the first scene can be prepared there.
- **Scene cleanup** runs `ROLLBACK_WINDOW` steps after the switch. The next scene, its prepared prefabs and assets used in the last frame stay loaded. Kept entities retain their authored dependencies. For `Model3D.source`, cleanup checks the current handle on live entities in both Worlds, including spawned prefabs. It checks retained models again at the next scene cleanup. This needs `@takten/assets` in the App and `app.frame`.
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

### Public startup targets

Export the same definition objects from the game entry. The host registers them before entry. A second registration of the same object is safe. Each distinct definition and layout needs a unique runtime key.

```ts
import { defineScene } from "@takten/scene/runtime";
import { Schema } from "effect";

const title = defineScene({ id: "title" });
const battle = defineScene({
  id: "battle",
  layout: "scenes/arena.scene",
  params: Schema.Struct({
    difficulty: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
  }),
  onEnter(ctx) {
    for (let i = 0; i < ctx.params.difficulty; i++) ctx.spawn();
  },
});
const training = defineScene({ id: "training", layout: "scenes/arena.scene" });
export const scenes = [title, battle, training] as const;
```

Include `SceneInput` in the game entry's `inputs` when UI actions can call `requestSceneChange`. The recorder then captures those transitions even in a game without keyboard input.

Use `"startScene": { "id": "battle", "params": { "difficulty": 2 } }` in `takten.json`. A definition without a layout can launch in a project with zero scene files. To make an in-game transition, pass the definition object to `requestScene` or `requestSceneChange`. Passing a layout path instantiates only its entities and declared overlays.

`sceneCatalog(scenes, files)` exposes the public IDs, layout origins and parameter schemas to tools. `resolveSceneLaunch(scenes, files, target, intent)` checks the selection before setup. External parameters require a decoder and must fit the 506-byte canonical UTF-8 JSON buffer. Keep private definitions local to the App with `registerScene`.

## Showing a document that is being edited

```ts
const next = resolveDocument(documents, registry, file, shown);
instance = patchScene(world, instance, compileChanges(shown, next, { registry, resolveAsset }));
```

With the previous result, `resolveDocument` only looks at what changed, and every other entity stays the same object. `patchScene` then changes only those entities in the World. It is for tools: ids of entities that stay do not change, but slots and the order of siblings can differ from a fresh spawn.

## Components and presets

The registry combines inline ECS metadata and explicit authoring entries for the same definition. A field keeps every declared constraint. Equal bounds coalesce. Conflicting bounds, roles, asset kinds and representations fail at registration. An explicit title wins per locale, while an explicit unit, step, group, description or visibility replaces only that hint. Keep code-only components in the package's `internal` list so discovery excludes them.

Use `strictReference: true` on an `eid()` field when a missing target would change the meaning of the scene. The author may leave the field empty. A named target must resolve in each prefab occurrence before compilation. For example, an empty `Opening3D.to` opens to the exterior and a misspelled room name fails validation.

Field roles govern writes through documents, presets, commands and play mode.

| Role                         | Source and promotion       | Initial sandbox edit    | Step override                              |
| ---------------------------- | -------------------------- | ----------------------- | ------------------------------------------ |
| `authored` (default)         | Allowed for a valid target | Supported scalar fields | Supported scalar fields                    |
| `state` (also `state: true`) | Denied                     | Denied                  | Supported scalar fields with `debug: true` |
| `derived`                    | Edit the owning input      | Denied                  | Denied                                     |

`hidden: true` omits a field from the ordinary Inspector. Its role still controls writes. During play the Inspector can show every role. Use `fieldWriteError(type, field, operation)` to check permission and `normalizePlayField(type, field, value, operation, where)` to validate a sandbox scalar in document notation. Step overrides stay in the sandbox.

A field that sets a legitimate starting condition stays authored even when simulation later changes it. Examples include a sleeping rigid body, a path follower's direction and its initial wait. Timer counters, animation playback caches, navigation paths, particle buffers, perception and query results belong to their systems. In Lampwright, set `PointLight2D.enabled` and `PointLight2D.energy` for the room setup that initializes `Lamp`. The action template initializes collection through gameplay.

For `countOf: { field: "points", size: 2 }`, write only `points`. The compiler counts pairs after merging prefab overrides. Positional gaps use element defaults, and ordinary item IDs require complete groups. Version 2 of the built-in line, polygon, collider, shape cast, navigation obstacle and light occluder components migrates matching stored counts and preserves trailing positional defaults. An ambiguous old count, such as a count-only override, needs an explicit list edit or a project migration. Even an explicit system default is rejected after migration, before default omission.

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
- `createEntityTimelineAdapter` resolves stable scene and prefab part IDs. It refreshes affected transform hierarchies after all tracks have been sampled. Animate `Transform3D.qx`, `qy`, `qz` and `qw` together. The adapter normalizes the complete quaternion once per sample and rejects a zero quaternion.
- For timeline-controlled playback set `ModelAnimation3D.playing` to `false` and animate `clip` and `seconds`. Use `playing2: false`, `clip2`, `seconds2` and `weight` for a blend. Pass `model: spatial.model` when `const spatial = app.get(Render).spatial` has an enabled backend. Once metadata is available, the adapter checks the selected scene and both clips against the sampled source before publishing the batch. Use `player.seek(time, { scrub: true })` for a silent preview.

## Generated files

| Function                                   | Result                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------ |
| `generatePrefabTypes(documents, registry)` | A module with `prefabFiles`: wrong names in `spawnPrefab` do not compile |
| `generateJsonSchema(kind, registry)`       | JSON Schema for completion and checks in text editors                    |

## Field sources

Tools can call `resolveWithSources(documents, registry, file)` to get the usual
`resolved` document and a `field(entity, component, field)` lookup. An instance
alias resolves to its full part ID. The result includes that location, the
component's original `declaration`, the `effective` value and, for an inherited
component, the value before the current layer as `inherited`. An absent key
means there is no inheritance. A present `null` is an entity reference value.

`sources` starts with the registry default (component and field), followed in
precedence order by local definitions, variant assignments and instance
overrides. Each assignment gives the file, entity ID within that file, JSON
Pointer and written value. List contributions are sparse and entity references
are relative to the source. The effective value includes list merges and
reference remapping. Regular `resolveDocument` calls skip this bookkeeping.
