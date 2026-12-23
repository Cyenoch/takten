import type { App } from "@takten/core";
import {
  NULL_ENTITY,
  type AnyDataComponentDef,
  type EntityId,
  type ScalarLogicalValue,
  type World,
} from "@takten/ecs";
import { colorText, mat2d } from "@takten/math";
import { Physics2D } from "@takten/physics2d";
import { CharacterController3D, Physics3D, RigidBody3D } from "@takten/physics3d";
import { createSandboxStorage, type SandboxStorage } from "@takten/platform";
import { ReplayError } from "@takten/replay";
import type { ReproV2, TaktenRepro } from "@takten/report";
import {
  componentFieldValue,
  componentsOf,
  currentScene,
  encodeScalarValue,
  entitiesOf,
  fixedArrayEntries,
  isObject,
  normalizeDocument,
  normalizePlayField,
  own,
  SceneMember,
  type ComponentRegistry,
  type JsonValue,
  type ResolveAsset,
  type ScalarFieldType,
} from "@takten/scene";
import {
  ChildOf,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  Transform2D,
  Transform3D,
  refreshTransform3D,
  worldMatrixNow,
} from "@takten/transform";
import { parseEntityRef, resolveEntityByRef, trackerForWorld, type EntityRef } from "./entityRef";
import { captureEntityAabb, wakeDynamicInBounds, type Aabb2D } from "./physicsWake";

type PatchSource = Pick<
  TaktenRepro,
  "formatVersion" | "firstStep" | "initialScenePatch" | "stepOverrides"
> &
  Partial<Pick<ReproV2, "checkpoint" | "sandbox">>;
type Patch = PatchSource["initialScenePatch"]["fieldEdits"][number];
type Operation = PatchSource["initialScenePatch"]["entityOps"][number];
type Component = AnyDataComponentDef<Record<string, never>>;
type Field = {
  readonly entity: EntityId;
  readonly component: Component;
  readonly field: string;
  readonly value: ScalarLogicalValue;
};
const invalid = (message: string) => new ReplayError("BAD_FORMAT", message);

function target(world: World, key: string, where: string) {
  const ref = parseEntityRef(key);
  const entity = ref && resolveEntityByRef(world, ref);
  if (!entity || !world.isAlive(entity))
    throw invalid(`${where}: missing entity or lifetime "${key}"`);
  return { entity, entityRef: ref };
}

function documentValue(type: ScalarFieldType, value: unknown, where: string): unknown {
  if (typeof value !== "number") return value;
  switch (type.kind) {
    case "color":
      return colorText(value, type.alpha);
    case "enum":
      return Object.keys(type.values).find((name) => type.values[name] === value);
    case "flags":
      return Object.keys(type.values)
        .filter((name) => (value >>> type.values[name]!) & 1)
        .join(" ");
    case "entity":
    case "asset":
      if (value === 0) return type.kind === "asset" ? "" : null;
      throw invalid(`${where}: version 1 lacks a stable ${type.kind} reference`);
    default:
      return value;
  }
}

function encode(
  world: World,
  type: ScalarFieldType,
  value: JsonValue,
  resolve: ResolveAsset,
  where: string,
): ScalarLogicalValue {
  if (type.kind !== "entity") return encodeScalarValue(type, value, resolve);
  if (value === null) return NULL_ENTITY;
  if (typeof value !== "string") throw invalid(`${where}: expected an entity reference`);
  return target(world, value, where).entity;
}

function checkFile(app: App, file: string | undefined, where: string): void {
  if (file && app.components.has("SceneOrigin")) {
    const active = currentScene(app.world).file;
    if (active && active !== file)
      throw invalid(`${where}: expected document "${file}", found "${active}"`);
  }
}

export function resolveReproWrite(
  app: App,
  patch: Patch,
  registry: ComponentRegistry,
  resolveAsset: ResolveAsset,
  operation: "initial" | "step",
  step: number,
  version: 1 | 2 = 2,
) {
  const { world } = app;
  const { component, field, file } = patch;
  const where = `${operation} at boundary ${step}, ${file ?? ""} entity "${patch.entity}" ${component}.${field}`;
  checkFile(app, file, where);
  const ref = target(world, patch.entity, where);
  if (patch.lifetime !== undefined && patch.lifetime !== ref.entity)
    throw invalid(`${where}: reused lifetime, expected ${patch.lifetime}, got ${ref.entity}`);
  const type = registry.get(component);
  if (!type || type.relation || !app.components.has(component) || !world.has(ref.entity, type.def))
    throw invalid(`${where}: missing component`);
  const of = type.fields.get(field);
  if (!of || of.kind === "list") throw invalid(`${where}: unknown or non-scalar field`);
  const raw = version === 1 ? documentValue(of, patch.value, where) : patch.value;
  const checked = normalizePlayField(type, field, raw, operation, where);
  return {
    ...ref,
    component: type.def as Component,
    field,
    value: encode(world, of, checked, resolveAsset, where),
    documentValue: checked,
    ...(file && { file }),
  };
}

function syncGlobalTransforms(world: World, entity: EntityId): void {
  if (!world.isAlive(entity) || !world.has(entity, Transform2D)) return;
  if (world.has(entity, GlobalTransform2D))
    world.set(entity, GlobalTransform2D, worldMatrixNow(world, entity, mat2d.identity()));
  world.eachSource(entity, ChildOf, (child) => syncGlobalTransforms(world, child));
}

export function applyResolvedFields(app: App, writes: Iterable<Field>): void {
  const { world } = app;
  const physics = app.tryGet(Physics2D);
  const moved = new Set<EntityId>();
  let spatial: Set<EntityId> | undefined;
  const before = new Map<EntityId, Aabb2D | null>();
  for (const { entity, component, field, value } of writes) {
    const transform = component.name === Transform2D.name;
    if (
      physics &&
      (transform || component.name === "Collider2D" || component.name === "RigidBody2D") &&
      !before.has(entity)
    )
      before.set(entity, captureEntityAabb(world, entity));
    world.setField(entity, component, field as never, value as never);
    if (transform) moved.add(entity);
    if (component.name === Transform3D.name) (spatial ??= new Set()).add(entity);
  }
  if (spatial) {
    const solver = app.tryGet(Physics3D);
    for (const entity of spatial) {
      refreshTransform3D(world, entity);
      if (
        solver?.stepIndex !== undefined &&
        world.has(entity, RigidBody3D) &&
        (world.getField(entity, RigidBody3D, "type") === "dynamic" ||
          world.has(entity, CharacterController3D))
      ) {
        solver.teleport(entity, world.get(entity, Transform3D), "keep");
      }
    }
  }
  for (const entity of moved) syncGlobalTransforms(world, entity);
  for (const [entity, box] of before) wakeDynamicInBounds(world, physics, entity, box);
}

function removeTree(world: World, root: EntityId): void {
  const nodes = [root];
  for (const entity of nodes)
    world.eachSource(entity, ChildOf, (child) => {
      nodes.push(child);
    });
  for (const entity of nodes.reverse()) world.destroyImmediate(entity);
}

/** Validate before allocating, create in stable parent order, then resolve cross-entity references. */
export function applyInitialEntities(
  app: App,
  ops: readonly Operation[],
  registry: ComponentRegistry,
  resolveAsset: ResolveAsset,
): void {
  const { world } = app;
  const tracker = trackerForWorld(world);
  const deletes = new Map<string, EntityId>();
  const creations = new Map<string, Extract<Operation, { kind: "create" }>>();
  const children = new Map<string, string[]>();
  const sources: Record<string, Record<string, unknown>> = Object.create(null);
  for (const op of ops) {
    const where = `${op.kind} at boundary 0, ${op.file} entity "${op.entity}"`;
    checkFile(app, op.file, where);
    if (deletes.has(op.entity) || creations.has(op.entity))
      throw invalid(`${where}: duplicate or reused lifetime`);
    if (op.kind === "delete") {
      deletes.set(op.entity, target(world, op.entity, where).entity);
      continue;
    }
    if (tracker.resolveEntity(world, { kind: "scene", sceneId: op.entity }) !== undefined)
      throw invalid(`${where}: reused lifetime`);
    creations.set(op.entity, op);
    const preset = op.preset ? registry.preset(op.preset) : undefined;
    if (op.preset && !preset) throw invalid(`${where}: unknown preset "${op.preset}"`);
    const merged: Record<string, unknown> = { ...preset?.components };
    for (const [name, fields] of Object.entries(op.components)) {
      if (!registry.get(name)) throw invalid(`${where}: unknown component "${name}"`);
      merged[name] = { ...preset?.components[name], ...fields };
    }
    sources[op.entity] = merged;
  }
  const order: string[] = [];
  for (const [id, op] of creations) {
    if (!op.parent || !creations.has(op.parent)) {
      if (op.parent) target(world, op.parent, `create "${id}" parent at boundary 0`);
      order.push(id);
    } else {
      const list = children.get(op.parent) ?? [];
      list.push(id);
      children.set(op.parent, list);
    }
  }
  for (const key of order) order.push(...(children.get(key) ?? []));
  if (order.length !== creations.size) {
    const seen = new Set(order);
    throw invalid(
      `create at boundary 0: parent cycle involving "${[...creations.keys()].find((k) => !seen.has(k))}"`,
    );
  }
  const file = ops[0]?.file ?? "initial.scene";
  const entities = entitiesOf(normalizeDocument({ entities: sources }, file, registry));
  for (const [key, entity] of deletes) {
    if (world.isAlive(entity)) removeTree(world, entity);
    tracker.markSceneDeleted(key);
  }
  for (const id of order) {
    const eid = world.spawn();
    tracker.registerSceneAlias(eid, id);
    if (app.components.has(SceneMember.name)) world.addTag(eid, SceneMember);
  }
  for (const id of order) {
    const where = `create at boundary 0, ${file} entity "${id}"`;
    const eid = target(world, id, where).entity;
    const components = componentsOf(entities[id]!);
    for (const [name, fields] of Object.entries(components)) {
      const type = registry.get(name)!;
      if (type.relation) {
        const key = own(fields, "target");
        if (typeof key === "string") world.relate(eid, type.def, target(world, key, where).entity);
        continue;
      }
      if (type.def.storage === "tag") {
        world.addTag(eid, type.def);
        continue;
      }
      const init: Record<string, ScalarLogicalValue | ScalarLogicalValue[]> = {};
      for (const [field, of] of type.fields) {
        const value = own(fields, field);
        if (value === undefined && !type.labels.get(field)?.countOf) continue;
        if (of.kind === "list") {
          const entries = fixedArrayEntries(of, isObject(value) ? value : {});
          if (typeof entries === "string") throw invalid(`${where} ${name}.${field}: ${entries}`);
          init[field] = entries.map(([, item]) =>
            encode(world, of.item, item, resolveAsset, where),
          );
        } else
          init[field] = encode(
            world,
            of,
            componentFieldValue(type, fields, field),
            resolveAsset,
            where,
          );
      }
      world.add(eid, type.def as never, init);
      if (name === Transform2D.name) {
        if (!world.has(eid, GlobalTransform2D)) world.add(eid, GlobalTransform2D);
        if (!world.has(eid, PrevGlobalTransform2D)) world.add(eid, PrevGlobalTransform2D);
      }
    }
    const parent = creations.get(id)!.parent;
    if (parent) world.relate(eid, ChildOf, target(world, parent, where).entity);
    if (app.components.has(GlobalTransform2D.name) && world.has(eid, GlobalTransform2D)) {
      syncGlobalTransforms(world, eid);
      world.set(eid, PrevGlobalTransform2D, world.get(eid, GlobalTransform2D));
    }
  }
}

function restoreCheckpoint(
  app: App,
  cp: NonNullable<ReproV2["checkpoint"]>,
  storage?: SandboxStorage,
): void {
  const { world } = app;
  const tracker = trackerForWorld(world);
  const sceneAliases = new Map<EntityId, string>();
  const spawnedByEntity = new Map<EntityId, Extract<EntityRef, { kind: "spawned" }>>();
  const entityBySpawnedKey = new Map<string, EntityId>();
  const ordinals = new Map<string, number>();
  const keys = new Set<string>();
  for (const { entity, key } of cp.entities) {
    const eid = entity as EntityId;
    const ref = parseEntityRef(key);
    if (
      !world.isAlive(eid) ||
      !ref ||
      keys.has(key) ||
      sceneAliases.has(eid) ||
      spawnedByEntity.has(eid)
    )
      throw invalid(`checkpoint ${cp.through}: invalid entity lifetime "${key}"`);
    keys.add(key);
    if (ref.kind === "scene") sceneAliases.set(eid, key);
    else {
      spawnedByEntity.set(eid, ref);
      entityBySpawnedKey.set(key, eid);
      const k = `${ref.spawnerSceneId}\0${ref.spawnStep}`;
      ordinals.set(k, Math.max(ordinals.get(k) ?? 0, ref.spawnOrdinal + 1));
    }
  }
  tracker.restore({
    sceneAliases,
    spawnedByEntity,
    entityBySpawnedKey,
    ordinals,
    deletedSceneIds: new Set(),
  });
  const snapshot = new Map<string, unknown>();
  const saved = createSandboxStorage({ initial: cp.storage }).capture();
  const id = storage?.id ?? "@takten/platform/storage";
  if (app.sandbox.participants().some((p) => p.id === id)) snapshot.set(id, saved);
  else if (storage) storage.restore(saved);
  else if (saved.entries.size) throw invalid(`checkpoint ${cp.through}: missing sandbox storage`);
  if (cp.saveClock !== undefined)
    snapshot.set("@takten/save/Saves", { clock: cp.saveClock, rev: 0 });
  app.sandbox.restoreAll(snapshot);
}

export function applyReproInitial(
  app: App,
  bundle: PatchSource,
  registry: ComponentRegistry,
  resolveAsset: ResolveAsset,
  storage?: SandboxStorage,
): void {
  const { world } = app;
  const tracker = trackerForWorld(world);
  tracker.setHasScenes(app.components.has("SceneOrigin"));
  tracker.setHasChildOf(app.relations.has("ChildOf"));
  if (bundle.firstStep > 0) {
    if (bundle.checkpoint) restoreCheckpoint(app, bundle.checkpoint, storage);
    return;
  }
  tracker.syncWorld(world, 0);
  const { fieldEdits, entityOps } = bundle.initialScenePatch;
  if (!fieldEdits.length && !entityOps.length) return;
  const previous = world.snapshot();
  const refs = tracker.capture();
  try {
    if (entityOps.length) applyInitialEntities(app, entityOps, registry, resolveAsset);
    applyResolvedFields(
      app,
      fieldEdits.map((patch) =>
        resolveReproWrite(app, patch, registry, resolveAsset, "initial", 0, bundle.formatVersion),
      ),
    );
  } catch (error) {
    world.restore(previous);
    tracker.restore(refs);
    throw error;
  }
}

function atStep<T extends { readonly step: number }>(
  entries: readonly T[],
  step: number,
): readonly T[] {
  let low = 0,
    high = entries.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (entries[mid]!.step < step) low = mid + 1;
    else high = mid;
  }
  let end = low;
  while (end < entries.length && entries[end]!.step === step) end++;
  return entries.slice(low, end);
}

const missingAsset: ResolveAsset = (kind, path) => {
  throw invalid(`missing resolver for ${kind} "${path}"`);
};

export function applyReproBoundary(
  app: App,
  bundle: PatchSource,
  step: number,
  registry: ComponentRegistry,
  storage?: SandboxStorage,
  resolveAsset: ResolveAsset = missingAsset,
  overrides?: Iterable<Field>,
): void {
  if (step < bundle.firstStep || (bundle.firstStep > 0 && step === bundle.firstStep)) {
    if (overrides) applyResolvedFields(app, overrides);
    return;
  }
  const fields =
    bundle.formatVersion === 1
      ? bundle.stepOverrides.filter((w) => w.step === step)
      : atStep(bundle.stepOverrides, step);
  const writes = fields.map((field) =>
    resolveReproWrite(app, field, registry, resolveAsset, "step", step, bundle.formatVersion),
  );
  const changes = atStep(bundle.sandbox?.changes ?? [], step);
  if (changes.length) {
    const id = storage?.id ?? "@takten/platform/storage";
    const registered = app.sandbox.participants().some((p) => p.id === id);
    for (const { key, from, to } of changes) {
      const delta = new Map([[key, { from, to }]]);
      if (registered) app.sandbox.applyChanges(new Map([[id, delta]]));
      else if (storage?.apply) storage.apply(delta);
      else throw invalid(`boundary ${step}: missing sandbox storage`);
    }
  }
  // Local edits read their baselines after the imported values are written. Commit
  // transform side effects once, just as when playing the combined exported file.
  function* fieldsInOrder() {
    yield* writes;
    if (overrides) yield* overrides;
  }
  if (writes.length || overrides) applyResolvedFields(app, fieldsInOrder());
}
