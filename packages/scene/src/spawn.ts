import {
  NULL_ENTITY,
  entry,
  extendBlueprint,
  isNullEntity,
  tagEntry,
  type AnyDataComponentDef,
  type BlueprintEntry,
  type ComponentInit,
  type ComponentSchema,
  type DataBlueprintEntry,
  type EntityId,
  type World,
} from "@takten/ecs";
import { Assets } from "@takten/assets";
import { App } from "@takten/core";
import { mat2d, type Mat2d } from "@takten/math";
import {
  ChildOf,
  GlobalTransform2D,
  Inherit2D,
  PrevGlobalTransform2D,
  Transform2D,
  inheritedMatrix,
} from "@takten/transform";

import {
  entityAssetHandlesOf,
  recordEntityAssetHandles,
  referenceInit,
  type CompiledEntity,
  type CompiledPrefab,
  type CompiledReferences,
  type CompiledRelation,
  type CompiledScene,
  type PrefabShape,
} from "./load";
import { KeepOnSceneSwitch, Persistent, SceneScoped, SceneState } from "./members";
import { parentSeenBy } from "@takten/transform";

/** Without `scenesPlugin` nothing ever leaves a scene. */
const marksMembers = (world: World): boolean => world.hasResource(SceneState);

/** Tracks pending queued ownership for entities spawned via `spawnPrefab` before `world.flush()`. */
interface QueuedOwnershipState {
  restoreCount: number;
  readonly map: Map<EntityId, "scene" | "persistent">;
}

const queuedOwnership = new WeakMap<World, QueuedOwnershipState>();

function getQueuedOwnership(
  world: World,
  initObservers: boolean,
): QueuedOwnershipState | undefined {
  let state = queuedOwnership.get(world);
  if (!state) {
    if (!initObservers) return undefined;
    const map = new Map<EntityId, "scene" | "persistent">();
    state = { restoreCount: world.restoreCount, map };
    queuedOwnership.set(world, state);
    const clear = (_w: World, eid: EntityId) => {
      map.delete(eid);
    };
    world.observe(SceneScoped, { onAdd: clear }, { cleanupOnUnsubscribe: false });
    world.observe(Persistent, { onAdd: clear }, { cleanupOnUnsubscribe: false });
  }
  if (state.restoreCount !== world.restoreCount || world.commands.pendingCount === 0) {
    state.map.clear();
    state.restoreCount = world.restoreCount;
  }
  return state;
}

function recordQueuedOwnership(world: World, eid: EntityId, ownership: SceneOwnership): void {
  if (ownership === "caller") return;
  const state = getQueuedOwnership(world, true)!;
  if (state.map.size > 0) {
    for (const key of state.map.keys()) {
      if (!world.isAlive(key)) state.map.delete(key);
    }
  }
  state.map.set(eid, ownership);
}

function clearQueuedOwnership(world: World, eid: EntityId): void {
  const state = getQueuedOwnership(world, false);
  state?.map.delete(eid);
}

/** @internal Returns the count of pending queued ownership entries for `world`. */
export function queuedOwnershipSize(world: World): number {
  return getQueuedOwnership(world, false)?.map.size ?? 0;
}

/** Explicit scene ownership policy for spawned entities. */
export type SceneOwnership = "scene" | "caller" | "persistent";

export interface SpawnSceneOptions {
  /**
   * Ownership of the spawned entities:
   * - `"scene"` (default): owned by the active scene (`SceneMember`) and despawned on leave unless kept.
   * - `"caller"`: non-scene-owned; preserved across scene switches.
   * - `"persistent"`: explicitly persistent (`KeepOnSceneSwitch`); preserved across scene switches.
   */
  readonly ownership?: SceneOwnership;
}

/** Marks a live entity as owned by the active scene (`SceneScoped`) so it despawns on scene leave. */
export function markSceneOwned(world: World, eid: EntityId): void {
  clearQueuedOwnership(world, eid);
  if (world.has(eid, KeepOnSceneSwitch)) world.remove(eid, KeepOnSceneSwitch);
  world.addTag(eid, SceneScoped);
}

/** Marks a live entity (and its `ChildOf` subtree) as `Persistent` across scene switches. */
export function markPersistent(world: World, eid: EntityId): void {
  clearQueuedOwnership(world, eid);
  if (world.has(eid, SceneScoped)) world.remove(eid, SceneScoped);
  world.addTag(eid, Persistent);
}

/** Removes explicit scene ownership (`SceneScoped`) from a live entity so scene switches preserve it. */
export function clearSceneOwnership(world: World, eid: EntityId): boolean {
  clearQueuedOwnership(world, eid);
  return world.remove(eid, SceneScoped);
}

/** Whether `eid` is explicitly owned by a scene (`SceneScoped`) and not protected by `Persistent`. */
export function isSceneOwned(world: World, eid: EntityId): boolean {
  return world.has(eid, SceneScoped) && !isPersistent(world, eid);
}

/** Whether `eid` or any of its `ChildOf` ancestors is declared `Persistent` (`KeepOnSceneSwitch`). */
export function isPersistent(world: World, eid: EntityId): boolean {
  for (let at = eid; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
    if (world.has(at, Persistent)) return true;
  }
  return false;
}

export interface SceneInstance<Part extends string = string> {
  readonly file: string;
  readonly world: World;
  /** Stable id to runtime id, e.g. `slime-a/eye`. Runtime ids are never written to a document. */
  readonly entities: ReadonlyMap<Part, EntityId>;
  readonly stableIds: ReadonlyMap<EntityId, Part>;
}

export interface PrefabInstance<Part extends string = string> extends SceneInstance<Part> {
  readonly root: EntityId;
}

type TransformInit = ComponentInit<typeof Transform2D.schema>;

/** @internal */
export function localMatrix(t: TransformInit): Mat2d {
  const { x = 0, y = 0, rotation = 0, scaleX = 1, scaleY = 1 } = t;
  return mat2d.fromTRS(mat2d.identity(), x, y, rotation, scaleX, scaleY);
}

/**
 * World matrices as `transform.propagate` would compute them, so nothing is drawn at the origin
 * before the first step. An entity whose parent has no transform is a root there too.
 */
function globalMatrices(
  entities: readonly CompiledEntity[],
  initOf: InitOf,
  outer: Mat2d | null,
  matrixOf: (other: EntityId) => Mat2d | null = () => null,
): (Mat2d | null)[] {
  /** The matrix of `Inherit2D.within`: an entity of this document, or one that an override names. */
  const matrixWithin = (entity: CompiledEntity, other: EntityId | undefined): Mat2d | null => {
    if (other !== undefined) return matrixOf(other);
    const refs = entity.references.find(({ def }) => def.id === Inherit2D.id);
    const within = (refs?.fields["within"] ?? -1) as number;
    if (within < 0) return null;
    let above = entity.parent;
    while (above >= 0 && above !== within) above = (entities[above] as CompiledEntity).parent;
    if (above < 0) {
      const name = (entities[within] as CompiledEntity).id;
      throw new Error(
        `[scene] entity "${entity.id}": Inherit2D.within is "${name}", which is not above it`,
      );
    }
    return compute(within);
  };
  const out: (Mat2d | null | undefined)[] = entities.map(() => undefined);
  const compute = (index: number): Mat2d | null => {
    const known = out[index];
    if (known !== undefined) return known;
    const entity = entities[index] as CompiledEntity;
    const transform = initOf(entity, Transform2D);
    let matrix: Mat2d | null = null;
    if (transform) {
      let parent = entity.parent < 0 ? outer : compute(entity.parent);
      const inherit = initOf(entity, Inherit2D);
      if (parent && inherit) {
        const { position = true, rotation = true, scale = true } = inherit;
        const { x = 0, y = 0 } = transform;
        parent = inheritedMatrix(
          mat2d.identity(),
          parent,
          matrixWithin(entity, inherit.within),
          { position, rotation, scale },
          x,
          y,
        );
      }
      matrix = localMatrix(transform);
      if (parent) mat2d.multiply(matrix, parent, matrix);
    }
    out[index] = matrix;
    return matrix;
  };
  return entities.map((_, index) => compute(index));
}

/** The values an entity starts with, or undefined if it lacks the component. */
type InitOf = <S extends ComponentSchema>(
  entity: CompiledEntity,
  def: AnyDataComponentDef<S>,
) => ComponentInit<S> | undefined;

const initOf = ((entity, def) => {
  for (const item of entity.blueprint.entries) {
    if (item.kind === "data" && item.def.id === def.id) return item.init ?? {};
  }
  return undefined;
}) as InitOf;

/** @internal Writes every component; `ids` holds the runtime id of every entity of the scene. */
export function writeComponents(
  world: World,
  file: string,
  entity: CompiledEntity,
  id: EntityId,
  ids: readonly EntityId[],
  ownership: SceneOwnership = "scene",
): void {
  try {
    if (marksMembers(world)) {
      if (ownership === "scene") world.addTag(id, SceneScoped);
      else if (ownership === "persistent") world.addTag(id, Persistent);
    }
    for (const item of entity.blueprint.entries) {
      if (item.kind === "tag") {
        world.addTag(id, item.def);
        continue;
      }
      const refs = entity.references.find((r) => r.def.id === item.def.id);
      world.add(id, item.def, refs ? { ...item.init, ...referenceInit(refs, ids) } : item.init);
    }
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`[scene] ${file}: cannot spawn "${entity.id}": ${reason}`, { cause });
  }
}

/** @internal */
export const relationsOf = ({ parent, relations }: CompiledEntity): readonly CompiledRelation[] => [
  { def: ChildOf, target: parent },
  ...relations,
];

/** @internal */
export function sceneInstance<Part extends string>(
  world: World,
  file: string,
  stableIds: readonly Part[],
  ids: readonly EntityId[],
): SceneInstance<Part> {
  return new Instance(world, file, stableIds, ids);
}

class Instance<Part extends string> implements SceneInstance<Part> {
  private byPart?: Map<Part, EntityId>;
  private byEntity?: Map<EntityId, Part>;

  constructor(
    readonly world: World,
    readonly file: string,
    private readonly parts: readonly Part[],
    private readonly ids: readonly EntityId[],
  ) {}

  get entities(): ReadonlyMap<Part, EntityId> {
    if (this.byPart) return this.byPart;
    const map = new Map<Part, EntityId>();
    for (let i = 0; i < this.ids.length; i++) map.set(this.parts[i]!, this.ids[i]!);
    return (this.byPart = map);
  }

  get stableIds(): ReadonlyMap<EntityId, Part> {
    if (this.byEntity) return this.byEntity;
    const map = new Map<EntityId, Part>();
    for (let i = 0; i < this.ids.length; i++) map.set(this.ids[i]!, this.parts[i]!);
    return (this.byEntity = map);
  }
}

class SpawnedPrefab<Part extends string> extends Instance<Part> implements PrefabInstance<Part> {
  constructor(
    world: World,
    file: string,
    parts: readonly Part[],
    ids: readonly EntityId[],
    readonly root: EntityId,
  ) {
    super(world, file, parts, ids);
  }
}

/** Queues destruction of the instance's members. Normal ECS relation deletion rules apply. */
export function despawnInstance({ world, entities }: SceneInstance): void {
  for (const id of entities.values()) world.commands.destroy(id);
}

/**
 * Spawns a compiled scene, immediately. Entities are created in the order of their stable ids,
 * so the same documents in a fresh World always give the same bytes.
 */
export function spawnScene(
  world: World,
  scene: CompiledScene,
  options?: SpawnSceneOptions,
): SceneInstance {
  const ownership = options?.ownership ?? "scene";
  const ids = scene.entities.map(() => world.spawn());
  const matrices = globalMatrices(scene.entities, initOf, null);
  scene.entities.forEach((entity, index) => {
    const id = ids[index] as EntityId;
    writeComponents(world, scene.file, entity, id, ids, ownership);
    const matrix = matrices[index];
    if (matrix) {
      world.add(id, GlobalTransform2D, matrix);
      world.add(id, PrevGlobalTransform2D, matrix);
    }
  });
  scene.entities.forEach((entity, index) => {
    for (const { def, target } of relationsOf(entity)) {
      if (target >= 0) world.relate(ids[index] as EntityId, def, ids[target] as EntityId);
    }
  });
  return sceneInstance(
    world,
    scene.file,
    scene.entities.map((e) => e.id),
    ids,
  );
}

/** New values for fields of a prefab: entity id inside it, then component, then field. */
export type PrefabOverrides<TShape = PrefabShape> = {
  readonly [E in keyof TShape]?: EntityOverrides<TShape[E]>;
};
// A type parameter of its own keeps `never` (an entity that cannot exist) `never`.
type EntityOverrides<T> = { readonly [C in keyof T]?: { readonly [F in keyof T[C]]?: T[C][F] } };

type FieldInits = Readonly<Record<string, ComponentInit<ComponentSchema>>>;

export interface SpawnPrefabOptions {
  /** Set to false to skip the implicit SceneMember tag (caller-owned; survives scene switches). */
  readonly sceneMember?: boolean;
  /** Explicit ownership policy (takes precedence over `sceneMember`). */
  readonly ownership?: SceneOwnership;
}

function resolveOwnership(options?: SpawnPrefabOptions): SceneOwnership {
  if (options?.ownership !== undefined) return options.ownership;
  return options?.sceneMember === false ? "caller" : "scene";
}

/** Throws on any name the prefab does not have, before anything is spawned. */
function checkOverrides(prefab: CompiledScene, overrides: PrefabOverrides, action: string): void {
  const fail = (message: string) => {
    throw new Error(`[scene] ${action}(${prefab.file}): ${message}`);
  };
  for (const [id, components] of Object.entries(overrides)) {
    const entity = prefab.entities.find((e) => e.id === id);
    if (!entity) return fail(`the prefab has no entity "${id}"`);
    for (const [name, fields] of Object.entries(components ?? {})) {
      if (entity.relations.some(({ def }) => def.name === name)) {
        const unknown = Object.keys(fields ?? {}).find((field) => field !== "target");
        if (unknown !== undefined) fail(`${name} has no field "${unknown}"`);
        continue;
      }
      const item = entity.blueprint.entries.find((e) => e.def.name === name);
      if (item?.kind !== "data") return fail(`"${id}" has no component "${name}" with fields`);
      for (const field of Object.keys(fields ?? {})) {
        if (!Object.hasOwn(item.def.schema, field)) fail(`${name} has no field "${field}"`);
      }
    }
  }
}

function checkAssets(world: World, prefab: Pick<CompiledPrefab, "file" | "assetHandles">): void {
  const handles = prefab.assetHandles;
  if (!handles) return;
  const missing = App.devOwnerOf(world)?.tryGet(Assets)?.missingInSteps(handles);
  if (missing?.length) {
    const files = missing.map(({ path, reason }) => `${JSON.stringify(path)} (${reason})`);
    throw new Error(
      `[scene] cannot spawn ${prefab.file} without ${files.join(", ")}. Await prepareSceneAssets before spawning.`,
    );
  }
}

function watchOverrideLayout(file: string, source: object): () => void {
  const checks: (() => void)[] = [];
  const fail = (path: string): never => {
    throw new Error(
      `[scene] preparePrefabSpawn(${file}): override layout changed at ${path}. Update selected field values in place or prepare a new spawner.`,
    );
  };
  function record(value: object, path: string, depth: number) {
    const fields = value as Record<string, unknown>;
    const keys = Object.keys(fields);
    checks.push(() => {
      if (
        Object.keys(fields).length !== keys.length ||
        keys.some((key) => !Object.hasOwn(fields, key))
      ) {
        fail(path);
      }
    });
    if (depth === 2) return;
    for (const key of keys) {
      const child = fields[key];
      const childPath = depth === 0 ? key : `${path}.${key}`;
      checks.push(() => {
        if (fields[key] !== child) fail(childPath);
      });
      if (child && typeof child === "object") record(child, childPath, depth + 1);
    }
  }
  record(source, "overrides", 0);
  return () => {
    for (const check of checks) check();
  };
}

/**
 * Prepares a root-only spawner for a transformless prefab with no authored references or relations.
 * Update the selected fields in place before each call. Queued spawns keep their captured values.
 */
export function preparePrefabSpawn<TShape>(
  { world }: Pick<App, "world">,
  prefab: CompiledPrefab<TShape>,
  overrides?: PrefabOverrides<NoInfer<TShape>>,
  options?: SpawnPrefabOptions,
): () => EntityId {
  const entity = prefab.entities[prefab.root]!;
  if (
    prefab.entities.length !== 1 ||
    entity.references.length ||
    entity.relations.length ||
    initOf(entity, Transform2D)
  ) {
    throw new Error(
      `[scene] preparePrefabSpawn(${prefab.file}) requires one transformless entity without authored references or relations. Use spawnPrefab for this prefab.`,
    );
  }
  const given = (overrides ?? {}) as Readonly<Record<string, FieldInits>>;
  if (overrides !== undefined) checkOverrides(prefab, given, "preparePrefabSpawn");
  const fields = given[entity.id];
  const edits: DataBlueprintEntry[] = [];
  if (fields) {
    for (const item of entity.blueprint.entries) {
      const init = fields[item.def.name];
      if (item.kind === "data" && init && Object.keys(init).length)
        edits.push(entry(item.def, init));
    }
  }
  const ownership = resolveOwnership(options);
  const blueprint =
    marksMembers(world) && ownership !== "caller"
      ? extendBlueprint(entity.blueprint.name, entity.blueprint, [
          tagEntry(ownership === "persistent" ? Persistent : SceneScoped),
        ])
      : entity.blueprint;
  const spawn = world.commands.prepareBlueprintSpawn(blueprint, edits);
  if (process.env.NODE_ENV !== "production") {
    const checkLayout = overrides && watchOverrideLayout(prefab.file, overrides);
    if (checkLayout || prefab.assetHandles) {
      return () => {
        checkLayout?.();
        checkAssets(world, prefab);
        return spawn();
      };
    }
  }
  return spawn;
}

export interface SpawnPrefabPartOptions extends SpawnPrefabOptions {
  /** Optional existing part instance to despawn cleanly when spawning the replacement part. */
  readonly replace?: SceneInstance;
}

function parentOwnership(world: World, parent: EntityId): SceneOwnership {
  if (!marksMembers(world)) return "scene";
  if (isPersistent(world, parent)) return "persistent";
  if (isSceneOwned(world, parent)) return "scene";
  if (world.commands.pendingCount > 0) {
    const pending = getQueuedOwnership(world, false)?.map.get(parent);
    if (pending !== undefined) return pending;
  }
  return "caller";
}

function spawnCompiledPrefab<TShape>(
  { world }: Pick<App, "world">,
  prefab: CompiledPrefab<TShape>,
  given: Readonly<Record<string, FieldInits>>,
  parent: EntityId | undefined,
  ownership: SceneOwnership,
): PrefabInstance<Extract<keyof TShape, string>> {
  const { entities, root } = prefab;
  const matrices = entities.some((entity) => initOf(entity, Transform2D) !== undefined)
    ? prefabMatrices(entities, world, given, parent)
    : undefined;

  const trackOwnership = marksMembers(world);
  const member: BlueprintEntry[] =
    trackOwnership && ownership !== "caller"
      ? [tagEntry(ownership === "persistent" ? Persistent : SceneScoped)]
      : [];
  const ids = entities.map((entity, index) => {
    const extra = [...member];
    for (const item of entity.blueprint.entries) {
      const fields = given[entity.id]?.[item.def.name];
      if (fields && item.kind === "data") extra.push(entry(item.def, fields));
    }
    const matrix = matrices?.[index];
    if (matrix) extra.push(entry(GlobalTransform2D, matrix), entry(PrevGlobalTransform2D, matrix));
    const eid = world.commands.spawnBlueprint(entity.blueprint, extra);
    if (trackOwnership) recordQueuedOwnership(world, eid, ownership);
    return eid;
  });
  entities.forEach((entity, index) => {
    const id = ids[index] as EntityId;
    for (const refs of entity.references) {
      world.commands.add(
        id,
        refs.def as AnyDataComponentDef,
        {
          ...referenceInit(refs, ids),
          ...given[entity.id]?.[refs.def.name],
        } as ComponentInit<ComponentSchema>,
      );
    }
    for (const { def, target } of relationsOf(entity)) {
      const other = given[entity.id]?.[def.name]?.["target"] ?? ids[target] ?? NULL_ENTITY;
      if (!isNullEntity(other as EntityId)) world.commands.relate(id, def, other as EntityId);
    }
  });
  const rootId = ids[root] as EntityId;
  if (parent !== undefined && !isNullEntity(parent)) {
    world.commands.relate(rootId, ChildOf, parent);
  }
  return new SpawnedPrefab(world, prefab.file, prefab.partIds, ids, rootId);
}

/**
 * Selects a self-contained branch of a compiled prefab by its resolved stable ID for reuse with `spawnPrefab`.
 * Rejects missing IDs and any entity reference or relation pointing outside the selected branch.
 */
export function prefabPart<TShape>(
  prefab: CompiledPrefab<TShape>,
  partId: Extract<keyof NoInfer<TShape>, string>,
): CompiledPrefab<TShape> {
  const { entities, file } = prefab;
  const rootIndex = entities.findIndex((entity) => entity.id === partId);
  if (rootIndex < 0) {
    throw new Error(`[scene] prefabPart(${file}): the prefab has no entity "${partId}"`);
  }

  const membership: (boolean | undefined)[] = entities.map(() => undefined);
  const inBranch = (index: number): boolean => {
    const cached = membership[index];
    if (cached !== undefined) return cached;
    if (index === rootIndex) return (membership[index] = true);
    const parent = entities[index]!.parent;
    const inside = parent >= 0 && inBranch(parent);
    membership[index] = inside;
    return inside;
  };

  const remap = new Int32Array(entities.length).fill(-1);
  const selectedIndices: number[] = [];
  for (let i = 0; i < entities.length; i++) {
    if (!inBranch(i)) continue;
    remap[i] = selectedIndices.length;
    selectedIndices.push(i);
  }

  const remapTarget = (sourceId: string, label: string, target: number): number => {
    if (target < 0) return -1;
    const mapped = remap[target]!;
    if (mapped < 0) {
      throw new Error(
        `[scene] prefabPart(${file}): "${sourceId}" (${label}) references excluded entity "${entities[target]!.id}"`,
      );
    }
    return mapped;
  };

  const handles = process.env.NODE_ENV !== "production" ? new Set<number>() : undefined;
  const branchEntities: CompiledEntity[] = selectedIndices.map((origIndex) => {
    const entity = entities[origIndex]!;
    const references: CompiledReferences[] = entity.references.map((refs) => ({
      def: refs.def,
      fields: Object.fromEntries(
        Object.entries(refs.fields).map(([field, value]) => {
          const label = `${refs.def.name}.${field}`;
          return [
            field,
            typeof value === "number"
              ? remapTarget(entity.id, label, value)
              : value.map((target) => remapTarget(entity.id, label, target)),
          ];
        }),
      ),
    }));
    const relations: CompiledRelation[] = entity.relations.map(({ def, target }) => ({
      def,
      target: remapTarget(entity.id, def.name, target),
    }));
    const cloned: CompiledEntity = {
      id: entity.id,
      parent: origIndex === rootIndex ? -1 : remap[entity.parent]!,
      blueprint: entity.blueprint,
      references,
      relations,
    };
    const ownHandles = entityAssetHandlesOf(entity);
    if (ownHandles) {
      recordEntityAssetHandles(cloned, ownHandles);
      if (handles) for (const h of ownHandles) handles.add(h);
    }
    return cloned;
  });

  return {
    file,
    entities: branchEntities,
    root: remap[rootIndex]!,
    partIds: branchEntities.map((entity) => entity.id) as unknown as readonly Extract<
      keyof TShape,
      string
    >[],
    ...(handles?.size && { assetHandles: [...handles] }),
  };
}

/**
 * Queues spawning a prefab for spawning and returns its root and parts. Like every structural change in a system it
 * takes effect at the next flush (each phase ends with one).
 */
export function spawnPrefab<TShape>(
  app: Pick<App, "world">,
  prefab: CompiledPrefab<TShape>,
  overrides?: PrefabOverrides<NoInfer<TShape>>,
  parent?: EntityId,
  options?: SpawnPrefabOptions,
): PrefabInstance<Extract<keyof TShape, string>> {
  const given = (overrides ?? {}) as Readonly<Record<string, FieldInits>>;
  if (overrides !== undefined) checkOverrides(prefab, given, "spawnPrefab");
  if (process.env.NODE_ENV !== "production") checkAssets(app.world, prefab);
  return spawnCompiledPrefab(app, prefab, given, parent, resolveOwnership(options));
}

/**
 * Spawns a named sub-entity (part) branch of a compiled prefab onto an existing parent entity or as a root.
 * When `options.ownership` / `options.sceneMember` is omitted and `parent` is provided, scene ownership is
 * inherited from `parent`. Supports clean replacement of an existing part via `options.replace`.
 */
export function spawnPrefabPart<TShape>(
  app: Pick<App, "world">,
  prefab: CompiledPrefab<TShape>,
  partId: Extract<keyof NoInfer<TShape>, string>,
  overrides?: PrefabOverrides<NoInfer<TShape>>,
  parent?: EntityId,
  options?: SpawnPrefabPartOptions,
): PrefabInstance<Extract<keyof TShape, string>> {
  const { world } = app;
  if (parent !== undefined && !isNullEntity(parent) && !world.isAlive(parent)) {
    throw new Error(
      `[scene] spawnPrefabPart(${prefab.file}, "${partId}"): parent entity ${parent} is not alive`,
    );
  }
  if (options?.replace && options.replace.world !== world) {
    throw new Error(
      `[scene] spawnPrefabPart(${prefab.file}, "${partId}"): replace instance belongs to a different World`,
    );
  }
  const branch = prefabPart(prefab, partId);
  const given = (overrides ?? {}) as Readonly<Record<string, FieldInits>>;
  if (overrides !== undefined) checkOverrides(branch, given, "spawnPrefabPart");
  if (process.env.NODE_ENV !== "production") checkAssets(world, branch);

  const hasExplicitOwnership =
    options?.ownership !== undefined || options?.sceneMember !== undefined;
  const ownership = hasExplicitOwnership
    ? resolveOwnership(options)
    : parent !== undefined && !isNullEntity(parent)
      ? parentOwnership(world, parent)
      : "scene";

  if (options?.replace) despawnInstance(options.replace);
  return spawnCompiledPrefab(app, branch, given, parent, ownership);
}

const MATRIX_KEYS = ["a", "b", "c", "d", "tx", "ty"] as const;

const worldMatrixOf = (world: World, id: EntityId): Mat2d | null =>
  !isNullEntity(id) && world.has(id, GlobalTransform2D) ? world.get(id, GlobalTransform2D) : null;

function refreshSubtreeMatrices(
  world: World,
  id: EntityId,
  parent: Mat2d | null,
  all: boolean,
  resetPrev: boolean,
): void {
  const before = worldMatrixOf(world, id);
  let matrix: Mat2d | null = null;
  if (world.has(id, Transform2D)) {
    matrix = localMatrix(world.get(id, Transform2D));
    if (parent) {
      const ofWithin = (within: EntityId) => worldMatrixOf(world, within);
      const seen = parentSeenBy(world, id, parent, ofWithin, mat2d.identity());
      mat2d.multiply(matrix, seen, matrix);
    }
  }
  const isSame =
    before && matrix && MATRIX_KEYS.every((key) => Object.is(before[key], matrix[key]));
  if ((isSame || before === matrix) && !all) return;
  if (matrix && !isSame) {
    world.add(id, GlobalTransform2D, matrix);
    if (resetPrev) world.add(id, PrevGlobalTransform2D, { ...matrix, valid: false });
  } else if (!matrix && before) {
    world.remove(id, GlobalTransform2D);
    world.remove(id, PrevGlobalTransform2D);
  }
  world.eachSource(id, ChildOf, (child) =>
    refreshSubtreeMatrices(world, child, matrix, all, resetPrev),
  );
}

/**
 * @internal Recomputes `GlobalTransform2D` (and optionally resets `PrevGlobalTransform2D`) for the
 * given entities and their `ChildOf` subtrees in parent-before-child order.
 */
export function refreshTransformTrees(
  world: World,
  ids: readonly EntityId[],
  resetPrev: boolean,
): void {
  if (ids.length === 0) return;
  const depthOf = (id: EntityId): number => {
    const parent = world.getTarget(id, ChildOf);
    return isNullEntity(parent) ? 0 : depthOf(parent) + 1;
  };
  const byDepth = ids.map((id) => ({ id, depth: depthOf(id) })).sort((a, b) => a.depth - b.depth);
  const all = world.query(Inherit2D).count() > 0;
  for (const { id } of byDepth) {
    refreshSubtreeMatrices(
      world,
      id,
      worldMatrixOf(world, world.getTarget(id, ChildOf)),
      all,
      resetPrev,
    );
  }
}

function prefabMatrices(
  entities: readonly CompiledEntity[],
  world: World,
  given: Readonly<Record<string, FieldInits>>,
  parent: EntityId | undefined,
): (Mat2d | null)[] {
  const matrixOf = (other: EntityId) =>
    world.has(other, GlobalTransform2D) ? world.get(other, GlobalTransform2D) : null;
  const outer = parent === undefined ? null : matrixOf(parent);
  const overriddenInit: InitOf = (entity, def) => {
    const own = initOf(entity, def);
    const edits = given[entity.id]?.[def.name];
    return own && edits ? { ...own, ...edits } : own;
  };
  return globalMatrices(entities, overriddenInit, outer, matrixOf);
}
