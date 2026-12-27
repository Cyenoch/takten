# Design

## Context

A1 covers REQ-011, PAIN-001, PAIN-002 and PAIN-009. `graphics3D({ storage: "presentation" })` registers visual components and `packages/scene/src/loading.ts` collects assets across domains. The compiled entity array in `load.ts` and allocation in `spawn.ts` currently address one World. Frostline's `outpost.ts` reconstructs models from names and chooses some trees by numeric ID.

## Goals / Non-Goals

Compile one authored hierarchy. Preserve the existing ownership policy, direct standalone spawns and the prepared-root eligibility checks. Cross-World references are restricted to declared display links. Art-specific offsets belong on visual children.

## Decisions

### Resolve once and project by domain

`@takten/scene` owns source validation, prefab resolution, the two compiled tables, identity and lifecycle. `@takten/commands` owns the edit paths, `@takten/session` the transaction and undo, `@takten/build` generated references and fingerprints. `@takten/transform` supplies the sampled basis. Graphics3d, editor, CLI and MCP consume the resolved result. Extend the existing document and runtime types as follows, retaining the existing ID, parent, relation and field metadata.

```ts
type FieldsDoc = Readonly<Record<string, Readonly<Record<string, unknown>>>>;
type EntityDomainDoc =
  | { domain?: "game"; components: FieldsDoc; presentation?: { components: FieldsDoc } }
  | { domain: "presentation"; components: FieldsDoc; presentation?: never };
type PresentationLink =
  | { kind: "scene"; part: string }
  | { kind: "anchor"; part: string; source: string }
  | { kind: "child"; part: string; parent: string };
interface CompiledScene {
  presentation?: {
    entities: CompiledScene["entities"];
    links: readonly PresentationLink[];
    assets: readonly number[];
    revision: string;
  };
}
interface PrefabBinding {
  readonly sources: readonly string[];
  readonly appearances?: readonly string[];
}
interface CompiledPrefab<TShape = PrefabShape> {
  readonly dynamicBinding?: PrefabBinding;
}
interface SpawnPrefabOptions {
  readonly appearance?: string;
}
interface SceneBinding {
  readonly owner: SceneOwnership;
  readonly visit: number;
  readonly source: EntityId;
  readonly displayed: EntityId;
  readonly part: string;
}
interface SceneEntities<K extends string> {
  readonly layout: string;
  get(world: World, id: K): EntityId | undefined;
  require(world: World, id: K): EntityId;
}
declare function presentationOf(
  app: App,
  source: EntityId,
  part?: string,
): SceneBinding | undefined;
declare function sourceOfPresentation(app: App, displayed: EntityId): SceneBinding | undefined;
declare function presentationPart(app: App, scene: SceneInstance, id: string): EntityId | undefined;
```

Use authored domain, resolved stable part, component and field as the path through defaults, base, successive variants, instance and part overrides. The omitted domain on an ordinary game document means game. Keep the standalone presentation entry explicit and interpret its unpartitioned data in that World. A mixed prefab needs a game root. Validate assignments using the registry and hints. Reject duplicate same-level writes, authored state, invalid resource kinds or layers, visual dependencies from gameplay, foreign references and relations, mixed-root duplicate transforms, cycles and excluded anchors before allocating IDs or leaving the current scene.

Sort and reindex each projected table independently, including parent, relation and entity references. Reserve simulation handles independently of visual closure. `SceneOrigin(scene, index, visit)` indexes the game table. Source revision for replay includes only simulation inputs. Compare the visual revision separately for captures. Generate `sceneEntities[layout]` and visual part unions alongside `generatePrefabTypes`. Runtime maps expose the receiving World's parts. Bind lookups to the active scene instance and visit, reject mismatched Worlds, layouts, visits and dead generations, and report full context from `require`. Use `presentationPart` for unanchored scene visuals, with no fabricated game source.

### Declare dynamic sources in simulation data

Static placements use `SceneOrigin`. For dynamic spawns the resolved simulation prefab's optional top-level `dynamicBinding` is the sole opt-in. Validate a nonempty list of unique stable game part IDs carrying `Transform3D` and unique appearance names. The enclosing prefab names nested sources by resolved path. A selected branch retains the intersection with its game parts and their original simulation indices. Reject an undeclared dynamic anchor, an unknown appearance or an invalid source with its path before reserving IDs. A purely visual child inherits its declared anchor.

Compile these declarations from the project's simulation prefab set before art stripping, including deferred packages. During App configuration register the sparse source component exactly once if that set contains an opt-in. An empty set adds zero storage or fingerprint input. Include the declared prefab keys, source indices and appearance choices in simulation compatibility. Reject key collisions. Rendered, art-stripped and headless builds use identical declarations regardless of loaded assets, renderer or presentation World. Changing a declaration is a simulation edit. Freeze that layout with change 03 and reject mismatched snapshots at import.

`spawnPrefab`, `spawnPrefabPart` and `ctx.spawn` queue one source row per selected declared part in simulation order, even when its art is absent. Store `prefabKey: u32`, `instanceRoot: eid`, `partIndex: u32` and `appearanceKey: u32` (zero for the default). Keep runtime tint and display IDs outside the Arena. Ownership controls lifetime independently. An opted-in caller-owned instance still records its sources and omits `SceneMember`. Its equivalent manual commands include those same rows. All other caller-owned spawns omit the rows and preserve their original command parity even alongside bound prefabs. A single transformless prepared root cannot declare a spatial source, so `preparePrefabSpawn` retains its existing blueprint, order and hash.

### Restore sources, reconcile displays

Direct and recorded transitions preflight before leave, finalize the departing context in reverse order, spawn and initialize the new simulation resources, then enter. On the next presentation frame reconcile the flushed live set by World instance, epoch, visit, full source and root IDs, part and revision. Use `waitingAsset`, `live`, `dormant`, `failed` and terminal `released`. Carry source paths on failure. Late results validate the complete key before publication, otherwise release them. Preserve caller lifetimes and transfer leases for persistent subtrees to the App before scene teardown. Despawn, branch replacement and explicit caller destruction retire only the corresponding bindings. On restore invalidate the prior epoch and reconcile from Arena evidence, including sources whose spawn events predate the checkpoint.

Use one identity-local proxy for each mixed anchor. Sample the committed, locally interpolated full affine basis in `app.frame` before view preparation. Compose a pure visual child once in its own World. A second mixed descendant samples its own world pose directly, avoiding duplicate inheritance and TRS decomposition under shear. Snap on teleport and restore. Paused and scrubbed display uses alpha one. The merged edit viewport uses its existing single hierarchy. Reverse-map hits using the current binding and authored instance, discarding stale picks. Keep independent visual entities alive.

### Bind the initial view before renderer preparation

The player loads the start scene's files before calling `Render.prepare`. Waiting until the first frame to publish its visual parts leaves the renderer with an empty scene or an unpositioned camera. Use the App's existing display set to reconcile committed sources at alpha one, then run the presentation World's existing spatial transform propagation. The renderer sees the same entities, full affine bases and asset leases as the first frame. Ordinary reconciliation still handles new, retired and pending sources. Startup invokes normal presentation component hooks during installation. Simulation commands, game events, input, frame callbacks and camera animation wait for play.

Scene component observers run while a display is being assembled. A game can only resolve part names and linked peers reliably once publication has finished. Run synchronous initial presentation callbacks from the active scene's resource container after reconciliation and before transform propagation. Close registration for that visit before invoking the callbacks once in registration order. Components mounted after startup never leave a second set of callbacks waiting for a preparation that has already happened. They can install static materials, camera poses and visibility ranges with the same code used for subsequent updates. The scene scope owns any associated cleanup. A failing callback aborts startup through the existing App scope. The ordinary frame path continues to handle late assets, scene changes and device recovery.

The player identifies automatic startup explicitly in its preparation request. A published surface can declare a shader before its owner can look up the display and commit inputs at pose input. Defer only that drawable during startup while its inputs are missing. Every startup pass, including one that drains deferred uploads, uses the same rule. Committed programs still undergo normal validation. Explicit preparation and all draws require committed inputs, including immediately after device replacement or timeline invalidation. Neither the availability of a previous picture nor the simulation tick identifies startup.

Keep this synchronous work inside the existing startup scope. A failed or cancelled warmup closes the same scene and App as a failed asset load. Planar builds can strip spatial binding code. Headless launches skip this step.

## Risks / Trade-offs

An art-only reload swaps a validated presentation plan atomically. A simulation, physics or layout edit requires restart or a same-version checkpoint. Offline configuration validates both plans. Headless execution acquires no visual resources. Web, WeChat and Douyin use WebGL2 with optional browser WebGPU. Maintain high precision for every mobile fragment shader. Effect scopes own asynchronous loads and finalizers under `buildApp`. Lookup, sampling and deterministic steps remain synchronous and device-independent.

## Migration Plan

Update `definePreset`, project authoring, schemas, command metadata and generated documents together. Convert `relay.scene`, `outpost.ts` and `models.ts` placements to explicit species, rotations and bindings. Delete name parsing, ID-derived choices and corresponding manual proxy ownership as each placement migrates. Coordinate any remaining visibility pool with change 04. Replace hot snapshot reads with prebound fields, `read` or queries and limit allocation diagnostics to actual system, frame and loop paths. Exercise existing planar projects and affected Eggsplode callers.

Stage document conversion as one undoable transaction. Preserve the last valid files on failure. Revert generated plans, authoring data, tools, runtime and matching recordings as one version if cold-load and incremental results diverge.
