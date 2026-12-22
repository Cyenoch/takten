import {
  entityGeneration,
  entitySlot,
  isNullEntity,
  type EntityId,
  type SlotIndex,
  type World,
} from "@takten/ecs";
import { Time, type SandboxParticipant } from "@takten/core";
import { currentScene, sceneEntity, sceneIdOf } from "@takten/scene";
import { ChildOf } from "@takten/transform";

export type EntityRef =
  | { readonly kind: "scene"; readonly sceneId: string }
  | {
      readonly kind: "spawned";
      readonly spawnerSceneId: string;
      readonly spawnStep: number;
      readonly spawnOrdinal: number;
    };

export interface EntityRefSnapshot {
  readonly sceneAliases: ReadonlyMap<EntityId, string>;
  readonly deletedSceneIds: ReadonlySet<string>;
  readonly spawnedByEntity: ReadonlyMap<EntityId, Extract<EntityRef, { kind: "spawned" }>>;
  readonly entityBySpawnedKey: ReadonlyMap<string, EntityId>;
  readonly ordinals: ReadonlyMap<string, number>;
}

const SPAWNED_KEY_RE = /^#([^@]+)@(\d+)\.(\d+)$/;

export function formatEntityRef(ref: EntityRef): string {
  if (ref.kind === "scene") return ref.sceneId;
  return `#${encodeURIComponent(ref.spawnerSceneId)}@${ref.spawnStep}.${ref.spawnOrdinal}`;
}

export function parseEntityRef(key: string): EntityRef | null {
  if (!key.startsWith("#")) {
    return key.length > 0 ? { kind: "scene", sceneId: key } : null;
  }
  const m = SPAWNED_KEY_RE.exec(key);
  if (!m) return null;
  try {
    return {
      kind: "spawned",
      spawnerSceneId: decodeURIComponent(m[1]!),
      spawnStep: Number.parseInt(m[2]!, 10),
      spawnOrdinal: Number.parseInt(m[3]!, 10),
    };
  } catch {
    return null;
  }
}

function worldStep(world: World): number {
  return world.hasResource(Time) ? world.resource(Time).step : 0;
}

function legacySpawnedName(entity: EntityId): string {
  const generation = entityGeneration(entity);
  return `#${entitySlot(entity)}${generation > 1 ? `.${generation}` : ""}`;
}

function legacySpawnedEntity(world: World, name: string): EntityId | undefined {
  const slot = Number.parseInt(name.slice(1), 10);
  if (!Number.isInteger(slot) || slot < 1 || slot > world.maxEntities) return undefined;
  const entity = world.entityAtSlot(slot as SlotIndex);
  return !isNullEntity(entity) && legacySpawnedName(entity) === name ? entity : undefined;
}

/**
 * Tracks stable `EntityRef` identities per `World` (`SandboxParticipant`), surviving
 * timeline seeks/restores and initial-scene entity additions/deletions without `#slot.gen` drift (`R-14`).
 */
export class EntityRefTracker implements SandboxParticipant<EntityRefSnapshot> {
  readonly id = "editor.entityRefs";
  private sceneAliases = new Map<EntityId, string>();
  private deletedSceneIds = new Set<string>();
  private spawnedByEntity = new Map<EntityId, Extract<EntityRef, { kind: "spawned" }>>();
  private entityBySpawnedKey = new Map<string, EntityId>();
  private ordinals = new Map<string, number>();
  private explicitSpawners = new Map<EntityId, string>();
  private hasScenes = false;
  private hasChildOf = false;

  setHasScenes(hasScenes: boolean): void {
    this.hasScenes = hasScenes;
  }

  setHasChildOf(hasChildOf: boolean): void {
    this.hasChildOf = hasChildOf;
  }

  capture(): EntityRefSnapshot {
    return {
      sceneAliases: new Map(this.sceneAliases),
      deletedSceneIds: new Set(this.deletedSceneIds),
      spawnedByEntity: new Map(this.spawnedByEntity),
      entityBySpawnedKey: new Map(this.entityBySpawnedKey),
      ordinals: new Map(this.ordinals),
    };
  }

  restore(snapshot: EntityRefSnapshot): void {
    this.sceneAliases = new Map(snapshot.sceneAliases);
    this.deletedSceneIds = new Set(snapshot.deletedSceneIds);
    this.spawnedByEntity = new Map(snapshot.spawnedByEntity);
    this.entityBySpawnedKey = new Map(snapshot.entityBySpawnedKey);
    this.ordinals = new Map(snapshot.ordinals);
  }

  inspect(): string {
    return `aliases=${this.sceneAliases.size},spawned=${this.spawnedByEntity.size}`;
  }

  clear(): void {
    this.sceneAliases.clear();
    this.deletedSceneIds.clear();
    this.spawnedByEntity.clear();
    this.entityBySpawnedKey.clear();
    this.ordinals.clear();
    this.explicitSpawners.clear();
  }

  registerSceneAlias(entity: EntityId, sceneId: string): void {
    this.deletedSceneIds.delete(sceneId);
    this.sceneAliases.set(entity, sceneId);
    const prev = this.spawnedByEntity.get(entity);
    if (prev) {
      this.spawnedByEntity.delete(entity);
      this.entityBySpawnedKey.delete(formatEntityRef(prev));
    }
  }

  markSceneDeleted(sceneId: string): void {
    this.deletedSceneIds.add(sceneId);
    for (const [eid, alias] of this.sceneAliases) {
      if (alias === sceneId) this.sceneAliases.delete(eid);
    }
  }

  attributeSpawner(entity: EntityId, spawnerSceneId: string): void {
    this.explicitSpawners.set(entity, spawnerSceneId);
  }

  allSceneAliases(world: World): ReadonlyMap<EntityId, string> {
    const out = new Map<EntityId, string>();
    for (const [eid, id] of this.sceneAliases) {
      if (world.isAlive(eid)) out.set(eid, id);
    }
    return out;
  }

  syncWorld(world: World, stepIndex: number): void {
    for (const [eid, ref] of this.spawnedByEntity) {
      if (!world.isAlive(eid)) {
        this.entityBySpawnedKey.delete(formatEntityRef(ref));
      }
    }
    for (const eid of this.sceneAliases.keys()) {
      if (!world.isAlive(eid)) this.sceneAliases.delete(eid);
    }

    for (let slot = 1; slot <= world.maxEntities; slot++) {
      const entity = world.entityAtSlot(slot as SlotIndex);
      if (isNullEntity(entity) || !world.isAlive(entity)) continue;
      if (
        (this.hasScenes && sceneIdOf(world, entity) !== undefined) ||
        this.sceneAliases.has(entity)
      ) {
        continue;
      }
      if (this.spawnedByEntity.has(entity)) continue;

      const spawnerSceneId = this.findSpawnerSceneId(world, entity);
      const ordKey = `${spawnerSceneId}\0${stepIndex}`;
      const spawnOrdinal = this.ordinals.get(ordKey) ?? 0;
      this.ordinals.set(ordKey, spawnOrdinal + 1);
      const ref: Extract<EntityRef, { kind: "spawned" }> = {
        kind: "spawned",
        spawnerSceneId,
        spawnStep: stepIndex,
        spawnOrdinal,
      };
      this.spawnedByEntity.set(entity, ref);
      this.entityBySpawnedKey.set(formatEntityRef(ref), entity);
    }
  }

  entityRefOf(world: World, entity: EntityId): EntityRef | undefined {
    if (isNullEntity(entity)) return undefined;
    if (!world.isAlive(entity)) {
      return this.spawnedByEntity.get(entity);
    }
    const alias = this.sceneAliases.get(entity);
    if (alias !== undefined) return { kind: "scene", sceneId: alias };
    const originId = this.hasScenes ? sceneIdOf(world, entity) : undefined;
    if (originId !== undefined && !this.deletedSceneIds.has(originId)) {
      return { kind: "scene", sceneId: originId };
    }
    let spawned = this.spawnedByEntity.get(entity);
    if (!spawned) {
      this.syncWorld(world, worldStep(world));
      spawned = this.spawnedByEntity.get(entity);
    }
    return spawned;
  }

  resolveEntity(world: World, ref: EntityRef): EntityId | undefined {
    if (ref.kind === "scene") {
      if (this.deletedSceneIds.has(ref.sceneId)) return undefined;
      for (const [eid, id] of this.sceneAliases) {
        if (id === ref.sceneId && world.isAlive(eid)) return eid;
      }
      return this.hasScenes ? sceneEntity(world, ref.sceneId) : undefined;
    }
    const key = formatEntityRef(ref);
    let eid = this.entityBySpawnedKey.get(key);
    if (eid === undefined) {
      this.syncWorld(world, worldStep(world));
      eid = this.entityBySpawnedKey.get(key);
    }
    return eid !== undefined && world.isAlive(eid) ? eid : undefined;
  }

  private findSpawnerSceneId(world: World, entity: EntityId): string {
    const explicit = this.explicitSpawners.get(entity);
    if (explicit !== undefined) return explicit;

    let cursor: EntityId | null = entity;
    const visited = new Set<EntityId>();
    while (cursor !== null && world.isAlive(cursor) && !visited.has(cursor)) {
      visited.add(cursor);
      const alias = this.sceneAliases.get(cursor);
      if (alias !== undefined) return alias;
      const origin = this.hasScenes ? sceneIdOf(world, cursor) : undefined;
      if (origin !== undefined) return origin;
      if (!this.hasChildOf) break;
      const parent = world.getTarget(cursor, ChildOf);
      cursor = isNullEntity(parent) ? null : parent;
    }

    return this.hasScenes ? (currentScene(world).file ?? "__world__") : "__world__";
  }
}

const trackers = new WeakMap<World, EntityRefTracker>();

export function trackerForWorld(world: World): EntityRefTracker {
  let tracker = trackers.get(world);
  if (!tracker) {
    tracker = new EntityRefTracker();
    trackers.set(world, tracker);
  }
  return tracker;
}

export function resolveEntityRefOf(world: World, entity: EntityId): EntityRef | undefined {
  return trackerForWorld(world).entityRefOf(world, entity);
}

export function resolveEntityByRef(world: World, ref: EntityRef): EntityId | undefined {
  return trackerForWorld(world).resolveEntity(world, ref);
}

export function resolveEntityByKey(world: World, key: string): EntityId | undefined {
  const parsed = parseEntityRef(key);
  if (parsed) return trackerForWorld(world).resolveEntity(world, parsed);
  return key.startsWith("#") ? legacySpawnedEntity(world, key) : undefined;
}
