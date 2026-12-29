import {
  ArenaBuffer,
  ArenaLayout,
  DeterministicRng,
  plainExternalBytes,
  roomFor,
  type SnapshotReport,
} from "./arena";
import type { BlueprintDef, BlueprintEntry } from "./blueprint";
import { CommandInbox, Commands } from "./commands";
import {
  EntityIndex,
  HDR_LAYOUT_HASH_BYTE_OFFSET,
  HDR_TICK_BYTE_OFFSET,
  HDR_USED_SLOTS_BYTE_OFFSET,
  planEntityIndex,
} from "./entity";
import { EventBus, type AnyEventDef } from "./events";
import {
  Query,
  type QueryDef,
  type QueryOptions,
  type QueryTerm,
  type QueryWorldAccess,
  type ValidateQueryTerms,
} from "./query";
import {
  ExclusiveRelationStore,
  MultiRelationStore,
  planExclusiveRelation,
  planMultiRelation,
  type AnyRelationDef,
  type AnyRelationStore,
  type ExclusiveRelationDef,
  type ExclusiveRelationOffsets,
  type MultiRelationDef,
  type MultiRelationOffsets,
} from "./relations";
import { ResourceRegistry } from "./resources";
import {
  type AnyComponentDef,
  type AnyDataComponentDef,
  type AnyResourceDef,
  type BinaryResourceDef,
  type ColumnMap,
  type ComponentInit,
  type ComponentSchema,
  type ComponentSnapshot,
  type Cursor,
  type FieldTypedArray,
  type FieldValue,
  type RawResourceDef,
  type ReadonlyCursor,
  type ResizableRawResourceDef,
  type RuntimeResourceDef,
  type ScalarKeys,
  type ScalarLogicalValue,
  type TagDef,
} from "./schema";
import {
  ComponentBitsets,
  DenseStore,
  SparseStore,
  planComponentBitsets,
  planDenseStore,
  planSparseStore,
  createFieldRef,
  schemaSignature,
  type AnyComponentStore,
  type FieldRef,
  type SoATable,
  type SparseLayoutOffsets,
  type StoreLayoutOffsets,
} from "./storage";
import {
  DISPOSE_SYMBOL,
  EcsError,
  NULL_ENTITY,
  entityGeneration,
  entitySlot,
  makeEntityId,
  type EntityId,
  type SlotIndex,
  type SyncOnly,
  type Unsubscribe,
} from "./types";

export interface ComponentHook {
  readonly onAdd?: (world: World, eid: EntityId) => void;
  readonly onRemove?: (world: World, eid: EntityId) => void;
}

export type LifecycleListener = (world: World, eid: EntityId) => void;

export interface ComponentLifecycleHandlers<TSchema extends ComponentSchema = ComponentSchema> {
  /** Called when the component is added. May return a cleanup function run on removal or teardown. */
  readonly onAdd?: (
    world: World,
    eid: EntityId,
    data: ReadonlyCursor<TSchema>,
  ) => void | (() => void);
  /** Called before the component is removed, while its data is still readable. */
  readonly onRemove?: (world: World, eid: EntityId, data: ReadonlyCursor<TSchema>) => void;
}

export interface TagLifecycleHandlers {
  /** Called when the tag is added. May return a cleanup function run on removal or teardown. */
  readonly onAdd?: (world: World, eid: EntityId) => void | (() => void);
  /** Called before the tag is removed. */
  readonly onRemove?: (world: World, eid: EntityId) => void;
}

export interface ObserveOptions {
  /** Fire `onAdd` immediately for entities currently carrying the component, in slot order. */
  readonly immediate?: boolean;
  /** Run pending cleanups returned by `onAdd` when unsubscribing (default true). */
  readonly cleanupOnUnsubscribe?: boolean;
}

export interface WorldConfig {
  readonly maxEntities?: number;
  readonly seed?: number;
  readonly components?: readonly AnyComponentDef[];
  readonly relations?: readonly AnyRelationDef[];
  readonly resources?: readonly AnyResourceDef[];
  readonly events?: readonly AnyEventDef[];
  readonly commandCapacity?: number;
}

export interface EntityInspection {
  readonly eid: EntityId;
  readonly slot: SlotIndex;
  readonly generation: number;
  readonly pendingDestroy: boolean;
  readonly components: Record<string, ComponentSnapshot<ComponentSchema>>;
  readonly tags: string[];
  readonly relations: Record<string, EntityId[]>;
}

export interface WorldStats {
  readonly tick: number;
  readonly aliveCount: number;
  readonly maxEntities: number;
  readonly arenaByteLength: number;
  readonly componentCounts: Record<string, number>;
  readonly relationCounts: Record<string, number>;
}

// Listener lists live in one flat array: four lists per component, then the destroy observers.
// The order of the constants is the firing order within add (hooks, then observers) and within
// remove (observers, then hooks, while the component data is still readable).
const LISTENERS_PER_COMPONENT = 4;

const LOCK_NONE = 0;
const LOCK_DISPOSED = 1;
/** The World is reading an init / patch object, whose getters must not call back into it. */
const LOCK_READING_VALUES = 2;
const LOCK_RESTORING_RAW = 3;
const ADD_HOOKS = 0;
const ADD_OBSERVERS = 1;
const REMOVE_OBSERVERS = 2;
const REMOVE_HOOKS = 3;

/** Registered defs deduplicated by identity; two distinct defs sharing a name are rejected. */
function uniqueDefs<T extends { readonly id: number; readonly name: string }>(
  kind: string,
  items: readonly T[] | undefined,
): T[] {
  const byName = new Map<string, T>();
  for (const item of items ?? []) {
    const existing = byName.get(item.name);
    if (existing === undefined) {
      byName.set(item.name, item);
    } else if (existing.id !== item.id) {
      throw new EcsError(
        "INVALID_CONFIG",
        `Two different ${kind} definitions are both named "${item.name}"; names must be unique within a World`,
      );
    }
  }
  return [...byName.values()];
}

function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  }
  return h >>> 0;
}

function popcount32(value: number): number {
  let v = value - ((value >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/**
 * Part of every layout fingerprint. Raise it when the same definitions get another place in the Arena or in copies of
 * it, so that snapshots and saves from before are refused instead of read wrongly.
 */
export const ARENA_FORMAT = 4;

export interface SnapshotSlot {
  room: Uint8Array;
  snapshot: Uint8Array;
  length: number;
}

/** Narrow module-private accessor for package-internal snapshot helpers. */
interface WorldSnapshotInternals {
  readonly arena: ArenaBuffer;
  readonly commands: Commands;
  readonly events: EventBus;
  readonly resources: ResourceRegistry;
  cacheEpoch: number;
  _restoreCount: number;
  rawRestore: RawRestoreSession | undefined;
  lock: number;
  assertUsable(): void;
  assertStepBoundary(op: string): void;
  assertSnapshotReady(): void;
  reconcileObservers(): void;
}

interface PreparedRaw {
  publish(): void;
  discard(): void;
}

interface RawOwner {
  readonly def: RawResourceDef | ResizableRawResourceDef;
  readonly offset: number;
  readonly prepare: (bytes: Uint8Array, tick: number) => PreparedRaw;
}

interface RawRestoreSession {
  readonly owners: Map<number, RawOwner>;
  phase: "ready" | "restoring" | "faulted" | "terminated";
}

function replaceArena(w: WorldSnapshotInternals, view: Uint8Array, prepare?: () => void): void {
  if (!w.arena.tryReplace(view, prepare)) {
    throw new EcsError(
      "SNAPSHOT_MISMATCH",
      `Snapshot of ${view.byteLength} bytes is damaged: its counts of entities, rows and bytes ask for another length or exceed a capacity`,
    );
  }
  w.arena.mutationEpoch++;
  w.commands.clear();
  w.events.clearAll();
  w.cacheEpoch++;
  w._restoreCount++;
}

function replaceWithOwners(
  w: WorldSnapshotInternals,
  view: Uint8Array,
  session: RawRestoreSession,
): void {
  const prepared: PreparedRaw[] = [];
  let transferred = 0;
  w.lock = LOCK_RESTORING_RAW;
  try {
    replaceArena(w, view, () => {
      const tick = new DataView(view.buffer, view.byteOffset).getUint32(HDR_TICK_BYTE_OFFSET, true);
      for (const { def, offset, prepare } of session.owners.values()) {
        const bytes = w.arena.candidateRaw(
          view,
          offset,
          def.kind === "raw" ? def.byteLength : undefined,
        );
        try {
          prepared.push(prepare(bytes, tick));
        } catch (cause) {
          throw new EcsError(
            "SNAPSHOT_CORRUPT",
            `RawResource "${def.name}" at tick ${tick}: ${String(cause)}`,
            { cause },
          );
        }
      }
    });
    // Ownership transfers on entry, even if a faulty publisher throws while releasing its old state.
    for (const owner of prepared) {
      transferred++;
      owner.publish();
    }
  } catch (error) {
    const errors = [error];
    for (let i = prepared.length - 1; i >= transferred; i--) {
      try {
        prepared[i]!.discard();
      } catch (cleanup) {
        errors.push(cleanup);
      }
    }
    if (errors.length > 1)
      throw new AggregateError(errors, "Raw restore cleanup failed", { cause: error });
    throw error;
  } finally {
    w.lock = LOCK_NONE;
  }
}

/** Package-internal non-mutating snapshot breakdown for `inspectSnapshot(world)`. */
export function inspectWorldSnapshot(world: World): SnapshotReport {
  const w = world as unknown as WorldSnapshotInternals;
  w.assertUsable();
  return w.arena.inspectSnapshot();
}

/** Owned buffers can measure and copy directly after checking the step boundary. */
export function snapshotArena(world: World): ArenaBuffer {
  const w = world as unknown as WorldSnapshotInternals;
  w.assertSnapshotReady();
  return w.arena;
}

/** Package-internal capture for `SnapshotBuffer` into an owned slot. */
export function captureSnapshotSlot(
  world: World,
  slot: SnapshotSlot,
  canonicalNaN: boolean,
): number {
  const arena = snapshotArena(world);
  if (canonicalNaN) arena.normalizeFloats();
  const length = arena.measure();
  const grown = length > slot.room.byteLength;
  const room = grown ? roomFor(length, arena.bytes.length) : slot.room;
  arena.copyPrepared(room, length);
  if (grown) {
    slot.room = room;
    slot.snapshot = room.subarray(0, length);
    slot.length = length;
  } else if (slot.length !== length) {
    slot.snapshot = room.subarray(0, length);
    slot.length = length;
  }
  return length;
}

/**
 * Single restore implementation shared by `World.prototype.restore` (after external validation)
 * and `SnapshotRing` (owned slot view). `view` is validated completely before the Arena changes.
 */
export function restoreWorld(world: World, view: Uint8Array): void {
  const w = world as unknown as WorldSnapshotInternals;
  w.assertUsable();
  w.assertStepBoundary("restore");
  const session = w.rawRestore;
  if (!session) return replaceWorld(world, w, view);
  if (session.phase === "restoring" || session.phase === "terminated") {
    throw new EcsError("INVALID_OPERATION", `Cannot restore while the session is ${session.phase}`);
  }
  const recovering = session.phase === "faulted";
  const before = w._restoreCount;
  session.phase = "restoring";
  try {
    replaceWorld(world, w, view, session);
    if (world.restoreStatus === "faulted")
      throw new EcsError("INVALID_OPERATION", "A raw resource owner faulted during restore");
    session.phase = "ready";
    if (!session.owners.size) w.rawRestore = undefined;
  } catch (error) {
    if (recovering) session.phase = session.owners.size > 0 ? "terminated" : "faulted";
    else if (world.restoreStatus !== "faulted")
      session.phase = w._restoreCount === before ? "ready" : "faulted";
    throw error;
  }
}

function replaceWorld(
  world: World,
  w: WorldSnapshotInternals,
  view: Uint8Array,
  session?: RawRestoreSession,
): void {
  const arenaBytes = w.arena.bytes;
  const at = HDR_LAYOUT_HASH_BYTE_OFFSET;
  if (
    view.byteLength < at + 4 ||
    view[at] !== arenaBytes[at] ||
    view[at + 1] !== arenaBytes[at + 1] ||
    view[at + 2] !== arenaBytes[at + 2] ||
    view[at + 3] !== arenaBytes[at + 3]
  ) {
    throw new EcsError(
      "SNAPSHOT_MISMATCH",
      `Snapshot has a different layout or snapshot format version (received ${view.byteLength < at + 4 ? "truncated header" : new DataView(view.buffer, view.byteOffset).getUint32(at, true)}, expected ${world.layoutHash}, Arena v${ARENA_FORMAT}). Regenerate checkpoints and recordings with this build.`,
    );
  }
  if (session) replaceWithOwners(w, view, session);
  else replaceArena(w, view);
  let firstError: unknown;
  let failed = false;
  try {
    w.reconcileObservers();
  } catch (error) {
    failed = true;
    firstError = error;
  }
  try {
    w.resources.notifyRestore(world);
  } catch (error) {
    if (!failed) {
      failed = true;
      firstError = error;
    }
  }
  if (failed) {
    world.faultStep();
    throw firstError;
  }
}

/**
 * Deterministic Single-Arena ECS World.
 * - All deterministic state (Header, RNG, EntityIndex, Bitsets, Dense/Sparse Stores,
 *   Relations, Binary/Raw Resources) lives in one 8B-aligned `ArrayBuffer`.
 * - Non-snapshot state (RuntimeResources, EventBus, Hooks/Observers, Query caches)
 *   lives outside the Arena and stays synced across `restore()`.
 *
 * After `dispose()` every method throws `WORLD_DISPOSED`, except `disposed` and `dispose()`.
 */
export class World {
  readonly maxEntities: number;
  readonly arenaByteLength: number;
  /** Layout fingerprint stored in the snapshot header. */
  get layoutHash(): number {
    return this.arena.words[HDR_LAYOUT_HASH_BYTE_OFFSET >>> 2]!;
  }

  /** Report a write through a cached column or raw view before changing the first element. */
  markMutated(): void {
    this.arena.mutationEpoch++;
  }

  /** Acquire mutable byte views in the step that writes them. */
  get arenaBytes(): Uint8Array {
    this.markMutated();
    return this.arena.bytes;
  }
  readonly rng: DeterministicRng;
  readonly events: EventBus;
  readonly commands: Commands;
  readonly inbox: CommandInbox<unknown>;

  private readonly arena: ArenaBuffer;
  private readonly entityIndex: EntityIndex;
  private readonly bitsets: ComponentBitsets;

  private readonly compDefs: readonly AnyComponentDef[];
  /** Indexed by `def.id`; `-1` (or out of range) means "not registered in this World". */
  private readonly compIdxByDefId: Int32Array;
  private readonly storesByDefId: (AnyComponentStore | undefined)[];
  private readonly storesByCompIdx: (AnyComponentStore | undefined)[];

  private readonly relationStores: AnyRelationStore[] = [];
  private readonly relationStoreById = new Map<number, AnyRelationStore>();
  private readonly resources: ResourceRegistry;

  /** Copy-on-write lists, so subscribing or unsubscribing inside a callback is safe. */
  private readonly listeners: LifecycleListener[][];
  /** Reconcilers for active `World.observe` subscriptions, invoked on `restoreWorld()`. */
  private readonly observerReconcilers: (() => void)[] = [];
  /** `(slot, component)` pairs whose remove listeners are running, to stop re-entrant removal. */
  private readonly detaching: number[] = [];
  /** Entities whose blueprint failed inside their own `remove()`; destroyed once it unwinds. */
  private readonly halfBuilt: EntityId[] = [];

  /** Ring of slots awaiting teardown; a slot is in it at most once (`destroyQueuedBits`). */
  private readonly destroyQueue: Uint16Array;
  private readonly destroyQueuedBits: Uint32Array;
  private readonly cascadeScratch: Uint16Array;
  private destroyHead = 0;
  private destroyLen = 0;
  private draining = false;
  private readonly queryLoops = { depth: 0 };
  private listenerDepth = 0;
  /** Running `read()` / `mutate()` callbacks. */
  private borrowDepth = 0;
  /** Slot whose components are being removed right now (`0` = none). */
  private teardownSlot = 0;
  /** Slots whose teardown is paused under a nested one (see `discardHalfBuilt`). */
  private readonly pausedTeardowns: number[] = [];

  private cacheEpoch = 0;
  private _restoreCount = 0;
  private rawRestore?: RawRestoreSession;
  private stepPhase: "idle" | "preparing" | "running" = "idle";
  private initialCommands = 0;
  private initialEvents = 0;
  private initialEpoch = 0;
  /** `LOCK_NONE`, or why every World call is refused right now. */
  private lock = LOCK_NONE;

  constructor(config?: WorldConfig) {
    const maxEntities = config?.maxEntities ?? 4096;
    const compDefs = uniqueDefs("component", config?.components);
    const relDefs = uniqueDefs("relation", config?.relations);
    const resDefs = uniqueDefs("resource", config?.resources);

    this.maxEntities = maxEntities;
    this.compDefs = compDefs;
    this.resources = new ResourceRegistry(resDefs);

    // ---- Pass 1: plan the Single Arena layout (and its fingerprint) ----
    const layout = new ArenaLayout();
    const slotCount = maxEntities + 1;
    const wordCount = (slotCount + 31) >>> 5;
    let signature = `format:${ARENA_FORMAT}|max:${maxEntities}`;

    const entityOffsets = planEntityIndex(layout, maxEntities);
    const slots = layout.table(
      entityOffsets.headerOffset + HDR_USED_SLOTS_BYTE_OFFSET,
      slotCount,
      false,
      "ecs.slots",
    );
    const bitsetOffsets = planComponentBitsets(layout, compDefs.length, wordCount);

    const storeOffsets = compDefs.map(
      (def, index): StoreLayoutOffsets | SparseLayoutOffsets | undefined => {
        if (def.storage === "dense") {
          signature += `|dense:${JSON.stringify(def.name)}{${schemaSignature(def.schema)}}`;
          const table = layout.table(
            slots.countOffset,
            slotCount,
            false,
            `component:${def.name}`,
            bitsetOffsets[index],
          );
          return planDenseStore(def, table);
        }
        if (def.storage === "sparse") {
          signature += `|sparse:${JSON.stringify(def.name)}:${def.capacity}{${schemaSignature(def.schema)}}`;
          if (def.slotOrder) signature += "|slotOrder";
          if (def.compatibility !== undefined)
            signature += "|keys:" + JSON.stringify(def.compatibility);
          return planSparseStore(layout, def, slots);
        }
        signature += `|tag:${JSON.stringify(def.name)}`;
        return undefined;
      },
    );

    const relationOffsets = relDefs.map((rel): ExclusiveRelationOffsets | MultiRelationOffsets => {
      if (rel.exclusive) {
        signature += `|rel1:${JSON.stringify(rel.name)}`;
        return planExclusiveRelation(layout, slots);
      }
      signature += `|relN:${JSON.stringify(rel.name)}:${rel.capacity}`;
      return planMultiRelation(layout, rel.capacity, slots, rel.name);
    });

    signature += this.resources.plan(layout);

    // ---- Pass 2: allocate the Single Arena and bind views ----
    this.arena = new ArenaBuffer(layout);
    this.arenaByteLength = this.arena.bytes.length;

    this.entityIndex = new EntityIndex(this.arena, entityOffsets, maxEntities);
    this.entityIndex.layoutHash = fnv1a32(signature);
    this.rng = new DeterministicRng(this.entityIndex.rngState);
    this.rng.seed(config?.seed ?? 1);

    this.bitsets = new ComponentBitsets(this.arena, bitsetOffsets, wordCount);

    let maxDefId = 0;
    for (const def of compDefs) {
      if (def.id > maxDefId) maxDefId = def.id;
    }
    this.compIdxByDefId = new Int32Array(maxDefId + 1).fill(-1);
    this.storesByDefId = Array.from({ length: maxDefId + 1 }, () => undefined);
    const usedSlots = (): number => this.entityIndex.usedSlotCount;
    this.storesByCompIdx = compDefs.map((def, compIdx) => {
      this.compIdxByDefId[def.id] = compIdx;
      let store: AnyComponentStore | undefined;
      if (def.storage === "dense") {
        store = new DenseStore(
          this.arena,
          def,
          compIdx,
          storeOffsets[compIdx] as StoreLayoutOffsets,
          slotCount,
          usedSlots,
        );
      } else if (def.storage === "sparse") {
        store = new SparseStore(
          this.arena,
          def,
          compIdx,
          storeOffsets[compIdx] as SparseLayoutOffsets,
          slotCount,
        );
      }
      this.storesByDefId[def.id] = store;
      return store;
    });

    for (let i = 0; i < relDefs.length; i++) {
      const rel = relDefs[i] as AnyRelationDef;
      const store = rel.exclusive
        ? new ExclusiveRelationStore(
            this.arena,
            rel,
            relationOffsets[i] as ExclusiveRelationOffsets,
            slotCount,
          )
        : new MultiRelationStore(
            this.arena,
            rel,
            relationOffsets[i] as MultiRelationOffsets,
            slotCount,
          );
      this.relationStores.push(store);
      this.relationStoreById.set(store.def.id, store);
    }

    this.resources.bind(this.arena);

    this.events = new EventBus();
    for (const eventDef of config?.events ?? []) {
      this.events.register(eventDef);
    }

    this.listeners = Array.from(
      { length: compDefs.length * LISTENERS_PER_COMPONENT + 1 },
      () => [],
    );
    this.destroyQueue = new Uint16Array(slotCount);
    this.destroyQueuedBits = new Uint32Array(wordCount);
    this.cascadeScratch = new Uint16Array(slotCount);

    this.inbox = new CommandInbox();
    this.commands = new Commands(
      {
        reserveEntity: () => this.spawn(),
        markDestroy: (eid) => {
          if (!this.entityIndex.isAlive(eid)) return false;
          this.entityIndex.markPendingDestroy(eid);
          return true;
        },
        applyAdd: (eid, def, init) => {
          if (this.canAttach(eid)) this.add(eid, def, init);
        },
        applyAddTag: (eid, def) => {
          if (this.canAttach(eid)) this.addTag(eid, def);
        },
        applyRemove: (eid, def) => {
          this.remove(eid, def);
        },
        applyDestroy: (eid) => {
          this.destroyImmediate(eid);
        },
        applyRelate: (source, rel, target) => {
          if (this.entityIndex.isAlive(source) && this.entityIndex.isAlive(target)) {
            this.relate(source, rel, target);
          }
        },
        applyUnrelate: (source, rel, target) => {
          if (rel.exclusive) {
            this.unrelate(source, rel);
          } else {
            this.unrelate(source, rel, target);
          }
        },
        applyBlueprint: (eid, bp, overrides) => {
          if (this.canAttach(eid)) this.buildFromBlueprint(eid, bp, overrides);
        },
      },
      config?.commandCapacity ?? 4096,
      maxEntities,
    );

    // Last: nothing after this can throw and leave created runtime values undisposed.
    this.resources.createRuntime();
  }

  // ---- Internal resolution & guards ----

  private assertUsable(): void {
    if (this.lock !== LOCK_NONE) throw this.lockedError();
  }

  private lockedError(): EcsError {
    if (this.lock === LOCK_RESTORING_RAW) {
      return new EcsError(
        "INVALID_OPERATION",
        "Cannot reenter the World during raw restore preparation or publication",
      );
    }
    return this.lock === LOCK_DISPOSED
      ? new EcsError("WORLD_DISPOSED", "Cannot operate on a disposed World")
      : new EcsError(
          "INVALID_OPERATION",
          "The World was called from a getter of the init / patch object it is reading; pass an object of plain values",
        );
  }

  /**
   * Writes a new row from `init`. Property getters of `init` are user code running in the middle
   * of a structural change, so the World refuses every call while it reads them; if one throws,
   * the row is zeroed again (rows without the component are all-zero).
   */
  private initRow<TSchema extends ComponentSchema>(
    table: SoATable<TSchema>,
    row: number,
    init: ComponentInit<TSchema> | undefined,
  ): void {
    if (init === undefined) {
      table.initAt(row);
      return;
    }
    this.lock = LOCK_READING_VALUES;
    try {
      table.initAt(row, init);
    } catch (error) {
      table.zeroAt(row);
      throw error;
    } finally {
      this.lock = LOCK_NONE;
    }
  }

  private patchRow<TSchema extends ComponentSchema>(
    table: SoATable<TSchema>,
    row: number,
    patch: ComponentInit<TSchema>,
  ): void {
    this.lock = LOCK_READING_VALUES;
    try {
      table.patchAt(row, patch);
    } finally {
      this.lock = LOCK_NONE;
    }
  }

  private compIndex(def: AnyComponentDef): number {
    const idx = this.compIdxByDefId[def.id];
    if (idx === undefined || idx < 0) {
      throw new EcsError(
        "COMPONENT_NOT_REGISTERED",
        `Component "${def.name}" is not registered in this World (add it to WorldConfig.components)`,
      );
    }
    return idx;
  }

  private dataStore<TSchema extends ComponentSchema>(
    def: AnyDataComponentDef<TSchema>,
  ): AnyComponentStore<TSchema> {
    const store = this.storesByDefId[def.id];
    if (store === undefined) {
      throw new EcsError(
        "COMPONENT_NOT_REGISTERED",
        `Component "${def.name}" is not registered in this World (add it to WorldConfig.components)`,
      );
    }
    // The registry is heterogeneous; `def.id` is what ties the store back to `TSchema`.
    return store as AnyComponentStore<TSchema>;
  }

  private relationStore(rel: ExclusiveRelationDef): ExclusiveRelationStore;
  private relationStore(rel: MultiRelationDef): MultiRelationStore;
  private relationStore(rel: AnyRelationDef): AnyRelationStore;
  private relationStore(rel: AnyRelationDef): AnyRelationStore {
    const store = this.relationStoreById.get(rel.id);
    if (store === undefined) {
      throw new EcsError(
        "RELATION_NOT_REGISTERED",
        `Relation "${rel.name}" is not registered in this World (add it to WorldConfig.relations)`,
      );
    }
    return store;
  }

  /** Error text is only built on the failure path, so guards cost nothing when they pass. */
  private notAlive(eid: EntityId, op: string, subject: string): EcsError {
    return new EcsError(
      "INVALID_ENTITY",
      `${op}(${subject}): entity ${eid} (slot=${entitySlot(eid)}, gen=${entityGeneration(eid)}) is not alive`,
    );
  }

  private liveSlot(eid: EntityId, op: string, subject: string): number {
    if (!this.entityIndex.isAlive(eid)) throw this.notAlive(eid, op, subject);
    return entitySlot(eid);
  }

  /** Slot of a live entity that may still receive components (not mid-teardown). */
  private attachSlot(eid: EntityId, op: string, name: string): number {
    const slot = this.liveSlot(eid, op, name);
    if (this.isTearingDown(slot)) {
      throw new EcsError(
        "INVALID_OPERATION",
        `${op}(${name}): entity ${eid} is being destroyed; a destroy/remove listener cannot attach components to it`,
      );
    }
    return slot;
  }

  private canAttach(eid: EntityId): boolean {
    return this.entityIndex.isAlive(eid) && !this.isTearingDown(entitySlot(eid));
  }

  private isTearingDown(slot: number): boolean {
    return (
      slot === this.teardownSlot ||
      (this.pausedTeardowns.length !== 0 && this.pausedTeardowns.includes(slot))
    );
  }

  /** Storage row of a component the entity must currently carry. */
  private rowOf(eid: EntityId, store: AnyComponentStore, op: string): number {
    const slot = this.liveSlot(eid, op, store.def.name);
    if (!this.bitsets.has(store.compIdx, slot)) {
      throw new EcsError(
        "MISSING_COMPONENT",
        `${op}(${store.def.name}): entity ${eid} (slot=${slot}) does not have component "${store.def.name}"`,
      );
    }
    return store.kind === "dense" ? slot : (store.sparse[slot] as number);
  }

  // ---- Tick & basic state ----

  get tick(): number {
    return this.entityIndex.tick;
  }

  advanceTick(): number {
    this.assertCanStep();
    this.markMutated();
    return this.entityIndex.advanceTick();
  }

  get aliveCount(): number {
    return this.entityIndex.aliveCount;
  }

  get disposed(): boolean {
    return this.lock === LOCK_DISPOSED;
  }

  // ---- Entity lifecycle ----

  /** Checks the slots and sparse rows for one new entity per blueprint without reserving them. */
  assertSpawnCapacity(blueprints: readonly BlueprintDef[]): void {
    this.assertUsable();
    this.entityIndex.assertSpawnCapacity(blueprints.length);
    const rows = new Map<SparseStore, { count: number; lastPart: number }>();
    let overflow: { store: SparseStore; name: string } | undefined;
    for (let part = 0; part < blueprints.length; part++) {
      const blueprint = blueprints[part]!;
      for (const { def } of blueprint.entries) {
        const store = this.storesByDefId[def.id];
        if (store?.kind !== "sparse") continue;
        let batch = rows.get(store);
        if (!batch) {
          batch = { count: 0, lastPart: -1 };
          rows.set(store, batch);
        }
        if (batch.lastPart === part) continue;
        batch.lastPart = part;
        batch.count++;
        if (!overflow && store.count + batch.count > store.capacity) {
          overflow = { store, name: blueprint.name };
        }
      }
    }
    // Name the first part that would fail, but report the capacity for the whole batch.
    if (overflow) overflow.store.nextRow(rows.get(overflow.store)!.count, overflow.name);
  }

  spawn(): EntityId {
    this.assertUsable();
    return this.entityIndex.spawn();
  }

  /** Spawns an entity and applies `bp` then `overrides`; a failing entry destroys the entity. */
  spawnBlueprint(bp: BlueprintDef, overrides?: readonly BlueprintEntry[]): EntityId {
    this.assertUsable();
    const eid = this.entityIndex.spawn();
    this.buildFromBlueprint(eid, bp, overrides);
    return eid;
  }

  private buildFromBlueprint(
    eid: EntityId,
    bp: BlueprintDef,
    overrides: readonly BlueprintEntry[] | undefined,
  ): void {
    try {
      // Blueprint entries are added with their override already merged in, so add listeners
      // see the final values; the second pass only adds components the blueprint does not have.
      this.applyBlueprintEntries(eid, bp.entries, overrides);
      if (overrides !== undefined) {
        for (const override of overrides) {
          if (bp.entries.some((item) => item.def.id === override.def.id)) continue;
          if (override.kind === "tag") {
            this.addTag(eid, override.def);
          } else {
            this.add(eid, override.def, override.init);
          }
        }
      }
    } catch (error) {
      // Never leave a half-built entity behind (e.g. a sparse store ran out of capacity).
      this.discardHalfBuilt(eid);
      throw error;
    }
  }

  /**
   * Destroys an entity whose blueprint failed part-way. Inside a destroy/remove listener
   * `destroyImmediate` only queues, and the error about to propagate empties that queue, so the
   * entity is torn down here instead, with the teardown it interrupts kept guarded. If a listener
   * had queued it already, its queue entry is cancelled. Only an entity with its own `remove()`
   * running up the stack waits (tearing it down would pull the component out from under that
   * call); it is destroyed as soon as the outermost destroy/remove unwinds, error or not.
   */
  private discardHalfBuilt(eid: EntityId): void {
    if (!this.entityIndex.isAlive(eid)) return;
    const slot = entitySlot(eid);
    if (!this.destroysDeferred()) {
      this.destroyImmediate(eid);
      return;
    }
    if (this.detaching.some((token) => Math.floor(token / 0x10000) === slot)) {
      this.halfBuilt.push(eid);
      return;
    }
    this.destroyQueuedBits[slot >>> 5] =
      (this.destroyQueuedBits[slot >>> 5] as number) & ~(1 << (slot & 31));
    const outer = this.teardownSlot;
    if (outer !== 0) this.pausedTeardowns.push(outer);
    try {
      this.teardown(slot);
    } finally {
      if (outer !== 0) this.pausedTeardowns.pop();
      this.teardownSlot = outer;
    }
  }

  private applyBlueprintEntries(
    eid: EntityId,
    entries: readonly BlueprintEntry[],
    overrides: readonly BlueprintEntry[] | undefined,
  ): void {
    for (const item of entries) {
      if (item.kind === "tag") {
        this.addTag(eid, item.def);
      } else {
        let init = item.init;
        if (overrides !== undefined) {
          for (const override of overrides) {
            if (override.kind === "tag" || override.def.id !== item.def.id) continue;
            if (override.init === undefined) continue;
            init = init === undefined ? override.init : { ...init, ...override.init };
          }
        }
        this.add(eid, item.def, init);
      }
    }
  }

  isAlive(eid: EntityId): boolean {
    this.assertUsable();
    return this.entityIndex.isAlive(eid);
  }

  isPendingDestroy(eid: EntityId): boolean {
    this.assertUsable();
    return this.entityIndex.isPendingDestroy(eid);
  }

  /** Alive and not pending-destroy. */
  isActive(eid: EntityId): boolean {
    this.assertUsable();
    return this.entityIndex.isActive(eid);
  }

  /** Marks a live entity pending-destroy without queueing its destruction. */
  markDestroy(eid: EntityId): boolean {
    this.assertUsable();
    return this.entityIndex.markPendingDestroy(eid);
  }

  flush(): void {
    this.assertUsable();
    this.commands.flush();
  }

  /**
   * Destroys `eid` and everything that cascades from it, right now. Returns false if the entity
   * is not alive or is already being destroyed.
   *
   * Re-entrant: a call made from a destroy/remove listener queues the entity behind the ones
   * already being destroyed instead of recursing, and it is destroyed once the outermost
   * `destroyImmediate` / `remove` has finished its own work; until then it is alive and
   * pending-destroy. If a listener throws, the entity being torn down and the ones still queued
   * stay alive and pending-destroy, and the error propagates.
   */
  destroyImmediate(eid: EntityId): boolean {
    this.assertUsable();
    if (!this.entityIndex.isAlive(eid)) return false;
    const slot = entitySlot(eid);
    if (this.isTearingDown(slot) || !this.enqueueDestroy(slot)) return false;
    if (!this.destroysDeferred()) this.drainDestroyQueue();
    return true;
  }

  /** True inside a destroy drain or the remove listeners of a `remove()` call. */
  private destroysDeferred(): boolean {
    return this.draining || this.detaching.length !== 0;
  }

  private enqueueDestroy(slot: number): boolean {
    const w = slot >>> 5;
    const bit = 1 << (slot & 31);
    const queued = this.destroyQueuedBits[w] as number;
    if ((queued & bit) !== 0) return false;
    this.destroyQueuedBits[w] = queued | bit;
    this.entityIndex.markSlotPendingDestroy(slot);

    let tail = this.destroyHead + this.destroyLen;
    if (tail >= this.destroyQueue.length) tail -= this.destroyQueue.length;
    this.destroyQueue[tail] = slot;
    this.destroyLen++;
    return true;
  }

  /** Next queued slot, or `0` for an entry that `discardHalfBuilt` cancelled. */
  private dequeueDestroy(): number {
    const slot = this.destroyQueue[this.destroyHead] as number;
    this.destroyHead = this.destroyHead + 1 === this.destroyQueue.length ? 0 : this.destroyHead + 1;
    this.destroyLen--;
    const bit = 1 << (slot & 31);
    const queued = this.destroyQueuedBits[slot >>> 5] as number;
    if ((queued & bit) === 0) return 0;
    this.destroyQueuedBits[slot >>> 5] = queued & ~bit;
    return slot;
  }

  private drainDestroyQueue(): void {
    this.draining = true;
    try {
      while (this.destroyLen > 0) {
        const slot = this.dequeueDestroy();
        if (slot !== 0) this.teardown(slot);
      }
    } finally {
      this.abandonDestroyQueue();
      this.teardownSlot = 0;
      this.draining = false;
      if (this.halfBuilt.length !== 0 && this.detaching.length === 0) this.destroyHalfBuilt();
    }
  }

  private destroyHalfBuilt(): void {
    while (this.halfBuilt.length !== 0) this.destroyImmediate(this.halfBuilt.pop() as EntityId);
  }

  /** Empties the destroy queue; the entities left in it stay alive and pending-destroy. */
  private abandonDestroyQueue(): void {
    while (this.destroyLen > 0) this.dequeueDestroy();
    this.destroyHead = 0;
  }

  private teardown(slot: number): void {
    const eid = makeEntityId(slot, this.entityIndex.generations[slot] as number);
    this.teardownSlot = slot;

    // 1. Destroy observers run while every component is still readable.
    this.fire(this.compDefs.length * LISTENERS_PER_COMPONENT, eid);

    // 2. Remove every present component (observers -> hooks -> clear bit -> zero/pop).
    for (let compIdx = 0; compIdx < this.compDefs.length; compIdx++) {
      if (!this.bitsets.has(compIdx, slot)) continue;
      this.fireRemove(slot, compIdx, eid);
      this.clearComponent(slot, compIdx);
    }

    // 3. Drop every relation edge touching the slot and queue the cascaded sources.
    const scratch = this.cascadeScratch;
    for (const relStore of this.relationStores) {
      const cascaded = relStore.cleanupOnDestroy(slot, scratch);
      for (let k = 0; k < cascaded; k++) {
        this.enqueueDestroy(scratch[k] as number);
      }
    }

    // 4. Release the slot: bump generation, push onto the LIFO free list.
    this.entityIndex.releaseSlot(slot);
    this.teardownSlot = 0;
  }

  // ---- Lifecycle listeners ----

  private fire(listIndex: number, eid: EntityId): void {
    const list = this.listeners[listIndex] as LifecycleListener[];
    if (list.length === 0) return;
    this.listenerDepth++;
    try {
      for (let i = 0; i < list.length; i++) {
        (list[i] as LifecycleListener)(this, eid);
      }
    } finally {
      this.listenerDepth--;
    }
  }

  private fireAdd(compIdx: number, eid: EntityId): void {
    const base = compIdx * LISTENERS_PER_COMPONENT;
    this.fire(base + ADD_HOOKS, eid);
    this.fire(base + ADD_OBSERVERS, eid);
  }

  /**
   * Runs the remove listeners of one component. Returns false without firing when they are
   * already running further up the stack for the same `(slot, component)`.
   */
  private fireRemove(slot: number, compIdx: number, eid: EntityId): boolean {
    const base = compIdx * LISTENERS_PER_COMPONENT;
    if (
      (this.listeners[base + REMOVE_OBSERVERS] as LifecycleListener[]).length === 0 &&
      (this.listeners[base + REMOVE_HOOKS] as LifecycleListener[]).length === 0
    ) {
      return true;
    }
    const token = slot * 0x10000 + compIdx;
    if (this.detaching.includes(token)) return false;
    this.detaching.push(token);
    try {
      this.fire(base + REMOVE_OBSERVERS, eid);
      this.fire(base + REMOVE_HOOKS, eid);
    } finally {
      this.detaching.pop();
    }
    return true;
  }

  private clearComponent(slot: number, compIdx: number): void {
    this.bitsets.clear(compIdx, slot);
    this.markMutated();
    const store = this.storesByCompIdx[compIdx];
    if (store === undefined) return;
    if (store.kind === "dense") {
      if (store.liveHandles.length !== 0) store.parkHandles(slot);
      store.table.zeroAt(slot);
    } else {
      store.removeSlot(slot);
    }
  }

  private subscribe(listIndex: number, listener: LifecycleListener): Unsubscribe {
    const lists = this.listeners;
    lists[listIndex] = [...(lists[listIndex] as LifecycleListener[]), listener];
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = lists[listIndex] as LifecycleListener[];
      const at = current.indexOf(listener);
      if (at !== -1) lists[listIndex] = current.filter((_, i) => i !== at);
    };
  }

  /** Hooks run before observers on add and after observers on remove. */
  registerHook(def: AnyComponentDef, hook: ComponentHook): Unsubscribe {
    this.assertUsable();
    const base = this.compIndex(def) * LISTENERS_PER_COMPONENT;
    const offAdd =
      hook.onAdd === undefined ? undefined : this.subscribe(base + ADD_HOOKS, hook.onAdd);
    const offRemove =
      hook.onRemove === undefined ? undefined : this.subscribe(base + REMOVE_HOOKS, hook.onRemove);
    return () => {
      offAdd?.();
      offRemove?.();
    };
  }

  onAdd(def: AnyComponentDef, listener: LifecycleListener): Unsubscribe {
    this.assertUsable();
    return this.subscribe(this.compIndex(def) * LISTENERS_PER_COMPONENT + ADD_OBSERVERS, listener);
  }

  /** Fires before the component is removed, while its data is still readable. */
  onRemove(def: AnyComponentDef, listener: LifecycleListener): Unsubscribe {
    this.assertUsable();
    return this.subscribe(
      this.compIndex(def) * LISTENERS_PER_COMPONENT + REMOVE_OBSERVERS,
      listener,
    );
  }

  /** Fires once per destroyed entity, before any of its components are removed. */
  onDestroy(listener: LifecycleListener): Unsubscribe {
    this.assertUsable();
    return this.subscribe(this.compDefs.length * LISTENERS_PER_COMPONENT, listener);
  }

  /**
   * Typed component/tag lifecycle subscription. `onAdd` receives a scoped `ReadonlyCursor` (for
   * data components) and may return a cleanup callback executed on removal or unsubscribe.
   */
  observe<TSchema extends ComponentSchema>(
    def: AnyDataComponentDef<TSchema>,
    handlers: ComponentLifecycleHandlers<TSchema>,
    options?: ObserveOptions,
  ): Unsubscribe;
  observe(def: TagDef, handlers: TagLifecycleHandlers, options?: ObserveOptions): Unsubscribe;
  observe(
    def: AnyComponentDef,
    handlers: ComponentLifecycleHandlers<ComponentSchema> | TagLifecycleHandlers,
    options?: ObserveOptions,
  ): Unsubscribe {
    this.assertUsable();
    const compIdx = this.compIndex(def);
    const cleanups = new Map<EntityId, () => void>();
    const opTokens = new Map<EntityId, number>();
    let opSeq = 0;
    let active = true;
    let pendingInitial: Set<EntityId> | undefined;

    const invokeAdd = (_world: World, eid: EntityId): void => {
      pendingInitial?.delete(eid);
      if (!active || !handlers.onAdd || !this.has(eid, def)) return;
      const token = ++opSeq;
      opTokens.set(eid, token);
      let cleanup: (() => void) | void;
      try {
        cleanup =
          def.storage === "tag"
            ? (handlers.onAdd as TagLifecycleHandlers["onAdd"])!(this, eid)
            : this.read(eid, def, (data) =>
                (handlers.onAdd as ComponentLifecycleHandlers["onAdd"])!(this, eid, data),
              );
      } catch (error) {
        if (opTokens.get(eid) === token) opTokens.delete(eid);
        throw error;
      }
      if (typeof cleanup === "function") {
        if (!active || opTokens.get(eid) !== token || !this.has(eid, def)) {
          if (opTokens.get(eid) === token) opTokens.delete(eid);
          cleanup();
          return;
        }
        opTokens.delete(eid);
        const prior = cleanups.get(eid);
        if (prior !== undefined) {
          cleanups.delete(eid);
          try {
            prior();
          } catch (error) {
            cleanups.set(eid, cleanup);
            throw error;
          }
        }
        cleanups.set(eid, cleanup);
      } else if (opTokens.get(eid) === token) {
        opTokens.delete(eid);
      }
    };

    const invokeRemove = (_world: World, eid: EntityId): void => {
      pendingInitial?.delete(eid);
      opTokens.delete(eid);
      const cleanup = cleanups.get(eid);
      if (cleanup !== undefined) cleanups.delete(eid);
      try {
        if (handlers.onRemove) {
          if (def.storage === "tag") {
            (handlers.onRemove as TagLifecycleHandlers["onRemove"])!(this, eid);
          } else {
            this.read(eid, def, (data) =>
              (handlers.onRemove as ComponentLifecycleHandlers["onRemove"])!(this, eid, data),
            );
          }
        }
      } finally {
        cleanup?.();
      }
    };

    const reconcile = (): void => {
      if (!active || cleanups.size === 0) return;
      let firstError: unknown;
      let failed = false;
      for (const [eid, cleanup] of Array.from(cleanups)) {
        if (this.has(eid, def)) continue;
        cleanups.delete(eid);
        opTokens.delete(eid);
        try {
          cleanup();
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
        }
      }
      if (failed) throw firstError;
    };

    const initial: EntityId[] = [];
    if (options?.immediate && handlers.onAdd) {
      for (let slot = 1; slot <= this.maxEntities; slot++) {
        if (!this.bitsets.has(compIdx, slot)) continue;
        const eid = this.entityIndex.entityAtSlot(slot as SlotIndex);
        if (eid !== NULL_ENTITY) initial.push(eid);
      }
      if (initial.length > 0) pendingInitial = new Set(initial);
    }

    const base = compIdx * LISTENERS_PER_COMPONENT;
    const offAdd = handlers.onAdd ? this.subscribe(base + ADD_OBSERVERS, invokeAdd) : undefined;
    const offRemove =
      handlers.onRemove || handlers.onAdd
        ? this.subscribe(base + REMOVE_OBSERVERS, invokeRemove)
        : undefined;
    this.observerReconcilers.push(reconcile);

    if (initial.length > 0 && pendingInitial !== undefined) {
      for (let i = 0; i < initial.length; i++) {
        if (!active) break;
        const eid = initial[i] as EntityId;
        if (!pendingInitial.has(eid)) continue;
        invokeAdd(this, eid);
      }
      pendingInitial = undefined;
    }

    return () => {
      if (!active) return;
      active = false;
      offAdd?.();
      offRemove?.();
      const recIdx = this.observerReconcilers.indexOf(reconcile);
      if (recIdx !== -1) this.observerReconcilers.splice(recIdx, 1);
      opTokens.clear();
      if (options?.cleanupOnUnsubscribe !== false && cleanups.size > 0) {
        const pending = [...cleanups.values()];
        cleanups.clear();
        let firstError: unknown;
        let failed = false;
        for (let i = pending.length - 1; i >= 0; i--) {
          try {
            pending[i]!();
          } catch (error) {
            if (!failed) {
              failed = true;
              firstError = error;
            }
          }
        }
        if (failed) throw firstError;
      } else {
        cleanups.clear();
      }
    };
  }

  // ---- Component operations ----

  /** Attaches the component (schema defaults, then `init`); patches `init` if already present. */
  add<TSchema extends ComponentSchema>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
    init?: ComponentInit<TSchema>,
  ): void {
    this.assertUsable();
    const store = this.dataStore(def);
    const slot = this.attachSlot(eid, "add", def.name);
    const compIdx = store.compIdx;

    if (this.bitsets.has(compIdx, slot)) {
      if (init !== undefined) {
        const row = store.kind === "dense" ? slot : (store.sparse[slot] as number);
        this.patchRow(store.table, row, init);
      }
      return;
    }
    if (store.kind === "dense") {
      this.initRow(store.table, slot, init);
    } else {
      this.initRow(store.table, store.nextRow(), init);
      store.claimRow(slot);
    }
    this.bitsets.set(compIdx, slot);
    this.markMutated();
    this.fireAdd(compIdx, eid);
  }

  addTag(eid: EntityId, def: TagDef): void {
    this.assertUsable();
    const compIdx = this.compIndex(def);
    const slot = this.attachSlot(eid, "addTag", def.name);
    if (this.bitsets.set(compIdx, slot)) {
      this.markMutated();
      this.fireAdd(compIdx, eid);
    }
  }

  /** Returns false if the entity is not alive, lacks the component, or is already removing it. */
  remove(eid: EntityId, def: AnyComponentDef): boolean {
    this.assertUsable();
    const compIdx = this.compIndex(def);
    if (!this.entityIndex.isAlive(eid)) return false;
    const slot = entitySlot(eid);
    if (!this.bitsets.has(compIdx, slot)) return false;
    let removed = false;
    try {
      if (!this.fireRemove(slot, compIdx, eid)) return false;
      this.clearComponent(slot, compIdx);
      removed = true;
    } finally {
      // Entities the listeners destroyed were queued; the outermost remove settles them.
      if (!this.destroysDeferred()) {
        if (this.destroyLen !== 0) {
          if (removed) this.drainDestroyQueue();
          else this.abandonDestroyQueue();
        }
        if (this.halfBuilt.length !== 0) this.destroyHalfBuilt();
      }
    }
    return true;
  }

  has(eid: EntityId, def: AnyComponentDef): boolean {
    this.assertUsable();
    const compIdx = this.compIndex(def);
    return this.entityIndex.isAlive(eid) && this.bitsets.has(compIdx, entitySlot(eid));
  }

  set<TSchema extends ComponentSchema>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
    patch: ComponentInit<TSchema>,
  ): void {
    this.assertUsable();
    const store = this.dataStore(def);
    this.patchRow(store.table, this.rowOf(eid, store, "set"), patch);
  }

  /** Allocates a plain-object copy; use `read`/`getField`/cursors on hot paths. */
  get<TSchema extends ComponentSchema>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
  ): ComponentSnapshot<TSchema> {
    this.assertUsable();
    const store = this.dataStore(def);
    return store.table.snapshotAt(this.rowOf(eid, store, "get"));
  }

  /** Zero-allocation scoped read. The cursor is only valid inside `fn`; nesting is safe. */
  read<TSchema extends ComponentSchema, R>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
    fn: (cursor: ReadonlyCursor<TSchema>) => R,
    ...sync: SyncOnly<R>
  ): R;
  read<TSchema extends ComponentSchema, R>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
    fn: (cursor: ReadonlyCursor<TSchema>) => R,
  ): R {
    this.assertUsable();
    const store = this.dataStore(def);
    const cursors = store.readCursors;
    const view = cursors.acquire(this.rowOf(eid, store, "read"));
    this.borrowDepth++;
    try {
      return fn(view);
    } finally {
      this.borrowDepth--;
      cursors.release();
    }
  }

  /** Zero-allocation scoped write. The cursor is only valid inside `fn`; nesting is safe. */
  mutate<TSchema extends ComponentSchema, R>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
    fn: (cursor: Cursor<TSchema>) => R,
    ...sync: SyncOnly<R>
  ): R;
  mutate<TSchema extends ComponentSchema, R>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
    fn: (cursor: Cursor<TSchema>) => R,
  ): R {
    this.assertUsable();
    const store = this.dataStore(def);
    const cursors = store.writeCursors;
    const view = cursors.acquire(this.rowOf(eid, store, "mutate"));
    this.borrowDepth++;
    try {
      return fn(view);
    } finally {
      this.borrowDepth--;
      cursors.release();
    }
  }

  getField<TSchema extends ComponentSchema, K extends ScalarKeys<TSchema>>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
    field: K,
  ): FieldValue<TSchema[K]> {
    this.assertUsable();
    const store = this.dataStore(def);
    const row = this.rowOf(eid, store, "getField");
    // `K` is constrained to scalar keys, so the logical value is exactly `FieldValue<TSchema[K]>`.
    return store.table.getScalarField(row, field) as FieldValue<TSchema[K]>;
  }

  setField<TSchema extends ComponentSchema, K extends ScalarKeys<TSchema>>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
    field: K,
    value: FieldValue<TSchema[K]>,
  ): void {
    this.assertUsable();
    const store = this.dataStore(def);
    const row = this.rowOf(eid, store, "setField");
    store.table.setScalarField(row, field, value as ScalarLogicalValue);
  }

  /**
   * Binds one scalar field for repeated random access: `const hp = world.field(Health, "cur")`,
   * then `hp.has(e)` / `hp.get(e)` / `hp.set(e, v)`. The component and field are resolved here
   * once, so each call only checks the entity. Works for dense and sparse components alike.
   * Bind it once per system, not per entity. After `dispose()` every entity counts as missing.
   */
  field<TSchema extends ComponentSchema, K extends ScalarKeys<TSchema>>(
    def: AnyDataComponentDef<TSchema>,
    field: K,
  ): FieldRef<FieldValue<TSchema[K]>> {
    this.assertUsable();
    const store = this.dataStore(def);
    const runtime = store.table.fieldMap.get(field);
    if (runtime === undefined || runtime.def.isFixedArray) {
      throw new EcsError(
        "INVALID_CONFIG",
        `Scalar field "${field}" not found on component "${def.name}"`,
      );
    }
    const missing = (eid: EntityId): EcsError => {
      try {
        this.rowOf(eid, store, "field");
      } catch (error) {
        return error as EcsError;
      }
      return this.notAlive(eid, "field", def.name);
    };
    // `K` is constrained to scalar keys, so the logical value is exactly `FieldValue<TSchema[K]>`.
    return createFieldRef(
      runtime,
      this.bitsets.bits[store.compIdx] as Uint32Array,
      this.entityIndex.generations,
      store.kind === "sparse" ? store.sparse : undefined,
      missing,
    ) as FieldRef<FieldValue<TSchema[K]>>;
  }

  // ---- Fast-Path Column Escape Hatch ----

  /**
   * Acquire raw columns in the step that writes them. Index a field with the entity slot for `dense` components and with
   * `indexOf(eid, def)` for `sparse` ones; a fixedArray field holds `stride()` values per row.
   */
  col<TSchema extends ComponentSchema, K extends keyof TSchema & string>(
    def: AnyDataComponentDef<TSchema>,
    field: K,
  ): FieldTypedArray<TSchema[K]> {
    this.assertUsable();
    const column = this.dataStore(def).table.columnMap[field];
    if (column === undefined) {
      throw new EcsError("INVALID_CONFIG", `Field "${field}" not found on component "${def.name}"`);
    }
    this.markMutated();
    return column;
  }

  /** Borrow columns for inspecting values without acquiring write access. */
  readColumns<TSchema extends ComponentSchema>(
    def: AnyDataComponentDef<TSchema>,
  ): {
    readonly [K in keyof TSchema]: Readonly<FieldTypedArray<TSchema[K]>>;
  } {
    this.assertUsable();
    return this.dataStore(def).table.columnMap;
  }

  columns<TSchema extends ComponentSchema>(def: AnyDataComponentDef<TSchema>): ColumnMap<TSchema> {
    this.assertUsable();
    const columns = this.dataStore(def).table.columnMap;
    this.markMutated();
    return columns;
  }

  /** Values per row in `col(def, field)`: the fixedArray length, or 1 for a scalar field. */
  stride<TSchema extends ComponentSchema, K extends keyof TSchema & string>(
    def: AnyDataComponentDef<TSchema>,
    field: K,
  ): number {
    this.assertUsable();
    const runtime = this.dataStore(def).table.fieldMap.get(field);
    if (runtime === undefined) {
      throw new EcsError("INVALID_CONFIG", `Field "${field}" not found on component "${def.name}"`);
    }
    return runtime.length;
  }

  /** Row of `eid` in the columns of `def`, or `-1` if the entity is dead or lacks the component. */
  indexOf(eid: EntityId, def: AnyDataComponentDef): number {
    this.assertUsable();
    const store = this.dataStore(def);
    if (!this.entityIndex.isAlive(eid)) return -1;
    const slot = entitySlot(eid);
    if (!this.bitsets.has(store.compIdx, slot)) return -1;
    return store.kind === "dense" ? slot : (store.sparse[slot] as number);
  }

  slotOf(eid: EntityId): SlotIndex {
    return entitySlot(eid);
  }

  /** Handle of the live entity occupying `slot`, or `NULL_ENTITY`. */
  entityAtSlot(slot: SlotIndex): EntityId {
    this.assertUsable();
    return this.entityIndex.entityAtSlot(slot);
  }

  // ---- Queries ----

  /**
   * Binds a new Query with its own cursors and match list. Create each Query once (at setup) and
   * reuse it: every call allocates a Query and rescans the matches on its first use.
   */
  query<const TTerms extends readonly QueryTerm[]>(
    ...terms: TTerms & ValidateQueryTerms<TTerms>
  ): Query<TTerms> {
    return this.bindTerms<TTerms>(terms);
  }

  bindQuery<const TTerms extends readonly QueryTerm[]>(
    def: QueryDef<TTerms>,
    options?: QueryOptions,
  ): Query<TTerms> {
    return this.bindTerms(def.terms, options);
  }

  private bindTerms<TTerms extends readonly QueryTerm[]>(
    terms: TTerms,
    options?: QueryOptions,
  ): Query<TTerms> {
    this.assertUsable();
    this.queryAccess ??= {
      entityIndex: this.entityIndex,
      bitsets: this.bitsets,
      loops: this.queryLoops,
      scratchSlots: new Uint16Array(this.entityIndex.maxEntities),
      getCacheEpoch: () => this.cacheEpoch,
      assertUsable: () => this.assertUsable(),
      resolveCompIndex: (def) => this.compIndex(def),
      resolveDataStore: (def) => this.dataStore(def),
    };
    return new Query(this.queryAccess, terms, options);
  }

  /** One per World: binding a Query allocates no closures of its own. */
  private queryAccess: QueryWorldAccess | undefined;

  // ---- Relations ----

  relate(source: EntityId, rel: AnyRelationDef, target: EntityId): void {
    this.assertUsable();
    const store = this.relationStore(rel);
    if (
      store.relate(this.relateSlot(source, rel, "source"), this.relateSlot(target, rel, "target"))
    )
      this.markMutated();
  }

  /** Builds its error context only on failure: `relate` runs once per edge in bulk attaches. */
  private relateSlot(eid: EntityId, rel: AnyRelationDef, role: string): number {
    if (!this.entityIndex.isAlive(eid)) throw this.notAlive(eid, "relate", `${rel.name} ${role}`);
    return entitySlot(eid);
  }

  unrelate(source: EntityId, rel: ExclusiveRelationDef): boolean;
  unrelate(source: EntityId, rel: MultiRelationDef, target: EntityId): boolean;
  unrelate(source: EntityId, rel: AnyRelationDef, target: EntityId = NULL_ENTITY): boolean {
    this.assertUsable();
    const store = this.relationStore(rel);
    if (!this.entityIndex.isAlive(source)) return false;
    const removed =
      store.kind === "exclusive"
        ? store.unrelate(entitySlot(source))
        : this.entityIndex.isAlive(target) &&
          store.unrelate(entitySlot(source), entitySlot(target));
    if (removed) this.markMutated();
    return removed;
  }

  hasRelation(source: EntityId, rel: AnyRelationDef, target: EntityId): boolean {
    this.assertUsable();
    const store = this.relationStore(rel);
    if (!this.entityIndex.isAlive(source) || !this.entityIndex.isAlive(target)) return false;
    return store.has(entitySlot(source), entitySlot(target));
  }

  /** Cache invalidation token for exclusive edges, pending destruction and relevant memberships. */
  hierarchyRevision(rel: ExclusiveRelationDef, components: readonly AnyComponentDef[]): number {
    this.assertUsable();
    const store = this.relationStore(rel) as ExclusiveRelationStore;
    let revision = store.revision + this.entityIndex.pendingVersion + this.restoreCount;
    for (const def of components) revision += this.bitsets.versions[this.compIndex(def)]!;
    return revision;
  }

  getTarget(source: EntityId, rel: ExclusiveRelationDef): EntityId {
    this.assertUsable();
    const store = this.relationStore(rel);
    if (!this.entityIndex.isAlive(source)) return NULL_ENTITY;
    return this.entityIndex.entityAtSlot(store.getTargetSlot(entitySlot(source)));
  }

  /** Number of target hops above `source` (0 for a root). Throws if the chain is cyclic. */
  getDepth(source: EntityId, rel: ExclusiveRelationDef): number {
    this.assertUsable();
    const store = this.relationStore(rel);
    if (!this.entityIndex.isAlive(source)) return 0;
    return store.getDepth(entitySlot(source));
  }

  /**
   * Visits every entity related to `target`. The visitor may relate, unrelate and destroy:
   * sources related during the visit are not visited, ones unrelated before their turn are
   * skipped.
   */
  eachSource(target: EntityId, rel: AnyRelationDef, visitor: (source: EntityId) => void): void {
    this.assertUsable();
    const store = this.relationStore(rel);
    if (!this.entityIndex.isAlive(target)) return;
    this.borrowDepth++;
    try {
      store.eachSourceSlot(entitySlot(target), (srcSlot) => {
        visitor(this.entityIndex.entityAtSlot(srcSlot));
      });
    } finally {
      this.borrowDepth--;
    }
  }

  /** Visits every target of `source`, under the same rules as `eachSource`. */
  eachTarget(source: EntityId, rel: MultiRelationDef, visitor: (target: EntityId) => void): void {
    this.assertUsable();
    const store = this.relationStore(rel);
    if (!this.entityIndex.isAlive(source)) return;
    this.borrowDepth++;
    try {
      store.eachTargetSlot(entitySlot(source), (dstSlot) => {
        visitor(this.entityIndex.entityAtSlot(dstSlot));
      });
    } finally {
      this.borrowDepth--;
    }
  }

  /** Visits every edge in pool order. Do not relate, unrelate or destroy inside the visitor. */
  eachEdge(rel: MultiRelationDef, visitor: (source: EntityId, target: EntityId) => void): void {
    this.assertUsable();
    const store = this.relationStore(rel);
    this.borrowDepth++;
    try {
      store.eachEdgeSlot((srcSlot, dstSlot) => {
        visitor(this.entityIndex.entityAtSlot(srcSlot), this.entityIndex.entityAtSlot(dstSlot));
      });
    } finally {
      this.borrowDepth--;
    }
  }

  // ---- Resources ----

  /** Arena-backed singleton row; the returned cursor stays valid for the World's lifetime. */
  resource<TSchema extends ComponentSchema>(
    def: BinaryResourceDef<string, TSchema>,
  ): Cursor<TSchema> {
    this.assertUsable();
    return this.resources.binary(def);
  }

  /** A borrowed read-only view. Fetch again after a resize or restore. */
  readRawResource(def: RawResourceDef | ResizableRawResourceDef): Readonly<Uint8Array> {
    this.assertUsable();
    return this.resources.raw(def);
  }

  /**
   * The writable bytes of a raw resource. Acquire the view during the step that writes it.
   * Fetch again after a resize or restore because an older view retains its length.
   */
  rawResource(def: RawResourceDef | ResizableRawResourceDef): Uint8Array {
    this.assertUsable();
    const bytes = this.resources.raw(def);
    this.markMutated();
    return bytes;
  }

  /**
   * Bind the sole runtime owner of this raw resource. Decode an isolated copy of the used
   * bytes and the candidate tick synchronously. Throw to reject before replacement.
   * On acceptance publish by a non-throwing swap at the new restoreCount, before observers.
   * Ownership transfers on entry to publish. Rejection discards outstanding candidates in
   * reverse order. Callbacks must not reenter the World. Returns an unsubscribe.
   */
  prepareRawRestore(
    def: RawResourceDef | ResizableRawResourceDef,
    prepare: RawOwner["prepare"],
  ): Unsubscribe {
    this.assertUsable();
    const offset = this.resources.raw(def).byteOffset;
    const session = (this.rawRestore ??= { owners: new Map<number, RawOwner>(), phase: "ready" });
    if (session.owners.has(def.id)) {
      throw new EcsError(
        "INVALID_OPERATION",
        `RawResource "${def.name}" already has a restore owner`,
      );
    }
    const owner = { def, offset, prepare };
    session.owners.set(def.id, owner);
    return () => {
      if (session.owners.get(def.id) !== owner) return;
      this.assertUsable();
      session.owners.delete(def.id);
      if (!session.owners.size && session.phase === "ready") this.rawRestore = undefined;
    };
  }

  /** A failed solve or restore notification requires a known-good recovery before stepping. */
  get restoreStatus(): RawRestoreSession["phase"] {
    return this.rawRestore?.phase ?? "ready";
  }

  /**
   * @internal Host-side cache invalidation token. Writable views count on acquisition.
   * Runtime objects are outside the Arena. Use restoreCount for restores and stateHash for replay.
   */
  get mutationEpoch(): number {
    return (
      this.arena.mutationEpoch +
      this.entityIndex.aliveVersion +
      this.entityIndex.pendingVersion +
      this.rng.mutationEpoch +
      this.commands.enqueuedCount
    );
  }

  /** @internal Take a constant-size baseline, including queued input from before this step. */
  beginStep(): void {
    this.assertCanStep();
    if (this.stepPhase !== "idle")
      throw new EcsError("INVALID_OPERATION", "Cannot start a nested step");
    this.initialCommands = this.commands.pendingCount;
    this.initialEpoch = this.mutationEpoch;
    this.initialEvents = this.events.mutationEpoch;
    this.stepPhase = "preparing";
  }

  /** @internal Replay and playtest hooks can checkpoint their input boundary before systems run. */
  beginStepSystems(): void {
    this.stepPhase = "running";
  }

  /** @internal A committed step may publish checkpoints from its after-step hooks. */
  commitStep(): void {
    this.stepPhase = "idle";
  }

  /** @internal Failed writes require the caller to restore a known-good checkpoint. */
  abortStep(reason: "capacity" | "unconsumed" | "error"): void {
    this.stepPhase = "idle";
    const eventsChanged = this.events.mutationEpoch !== this.initialEvents;
    if (eventsChanged) this.events.clearAll();
    if (
      reason === "capacity" ||
      (eventsChanged && reason !== "unconsumed") ||
      this.mutationEpoch !== this.initialEpoch ||
      this.commands.pendingCount !== this.initialCommands
    )
      this.faultStep();
  }

  /** An owner or step failed mid-mutation. Requires a known-good recovery before stepping or snapshotting. */
  faultStep(): void {
    if (this.lock !== LOCK_RESTORING_RAW) this.assertUsable();
    const session = (this.rawRestore ??= { owners: new Map<number, RawOwner>(), phase: "ready" });
    if (session.phase !== "terminated") session.phase = "faulted";
  }

  assertCanStep(): void {
    this.assertUsable();
    if (this.rawRestore && this.rawRestore.phase !== "ready") {
      throw new EcsError(
        "INVALID_OPERATION",
        `Cannot step while the restore session is ${this.rawRestore.phase}`,
      );
    }
  }

  /** Changes how many bytes are in use and returns them. The first ones stay as they are, new ones are 0. */
  resizeRawResource(def: ResizableRawResourceDef, byteLength: number): Uint8Array {
    this.assertUsable();
    const bytes = this.resources.resize(def, byteLength);
    this.markMutated();
    return bytes;
  }

  getResource<TValue>(def: RuntimeResourceDef<string, TValue>): TValue {
    this.assertUsable();
    return this.resources.get(def);
  }

  setResource<TValue>(def: RuntimeResourceDef<string, TValue>, value: TValue): void {
    this.assertUsable();
    this.resources.set(def, value);
  }

  hasResource(def: AnyResourceDef): boolean {
    this.assertUsable();
    return this.resources.has(def);
  }

  // ---- Snapshot, Restore, StateHash, Disposal ----

  /**
   * Snapshot and restore are only defined at a step boundary: deferred commands live outside the
   * Arena while their `pendingDestroy` marks and reserved entities live inside it, so capturing
   * in between would produce a state that no `restore()` can reproduce. A query loop or a
   * lifecycle listener up the stack would keep running over rows the restore just replaced.
   */
  private assertStepBoundary(op: string): void {
    this.events.assertIdle(op);
    if (
      this.commands.isFlushing ||
      this.draining ||
      this.listenerDepth !== 0 ||
      this.borrowDepth !== 0 ||
      this.queryLoops.depth !== 0
    ) {
      throw new EcsError(
        "INVALID_OPERATION",
        `${op}() cannot run inside flush(), a lifecycle listener, a read() / mutate() callback, a relation visitor or a query loop (each / eachWithIndex / forEachSlot)`,
      );
    }
  }

  /** Length of a snapshot of the present state. It follows the state, up to `arenaByteLength`. */
  get snapshotByteLength(): number {
    this.assertUsable();
    return this.arena.copiedLength;
  }

  private assertSnapshotReady(): void {
    this.assertUsable();
    if (this.stepPhase === "running")
      throw new EcsError("INVALID_OPERATION", "Cannot snapshot an uncommitted step");
    const status = this.restoreStatus;
    if (status === "faulted" || status === "terminated")
      throw new EcsError(
        "INVALID_OPERATION",
        `Cannot capture a snapshot while the restore session is ${status}`,
      );
    this.assertStepBoundary("snapshot");
    if (this.commands.pendingCount !== 0) {
      throw new EcsError(
        "INVALID_OPERATION",
        `snapshot() with ${this.commands.pendingCount} unflushed command(s); flush() before capturing`,
      );
    }
    const pendingEvents = this.events.pendingCount();
    if (pendingEvents !== 0) {
      throw new EcsError(
        "INVALID_OPERATION",
        `snapshot() with ${pendingEvents} undelivered event(s); events live outside the Arena, so drain them before capturing`,
      );
    }
  }

  /**
   * Copies the state: everything in the Arena except rows and bytes that are not in use. With a `target`, which needs
   * `snapshotByteLength` bytes or more and must not alias `world.arenaBytes`, the copy is in its first bytes and the
   * result is a view of them.
   *
   * Throws while commands are still queued or events are undelivered: both live outside the Arena, so a state captured
   * with them pending could not be replayed.
   *
   * NaN bit patterns are unified first, so snapshots of equal states are byte-equal on every
   * machine. `canonicalNaN: false` skips that scan (most of the cost of a capture); the copy
   * restores exactly the same, but its bytes are only comparable on the machine that made it.
   */
  snapshot(target?: Uint8Array, options?: { readonly canonicalNaN?: boolean }): Uint8Array {
    this.assertSnapshotReady();
    const view =
      target === undefined ? undefined : plainExternalBytes(target, this.arena.buffer, "snapshot");
    if (options?.canonicalNaN !== false) this.arena.normalizeFloats();
    const length = this.arena.measure();
    const into = view ?? new Uint8Array(length);
    if (into.byteLength < length) {
      throw new EcsError(
        "SNAPSHOT_MISMATCH",
        `Target buffer length (${into.byteLength}) is less than the ${length} bytes of the snapshot`,
      );
    }
    this.arena.copyPrepared(into, length);
    return into.byteLength === length ? into : into.subarray(0, length);
  }

  /**
   * Replaces the state with `snapshot`, which must come from a World with the same layout
   * (same `maxEntities`, components, relations and Arena resources, in the same order) and
   * must not alias `world.arenaBytes`.
   * Everything outside the Arena that belonged to the abandoned timeline is dropped: queued
   * commands and pending events. Query caches resync, then runtime resources get `onRestore`
   * followed on success by `afterRestore`. Each pass runs in registration order and rethrows its
   * first error after notifying the rest. The `inbox` (external input) is kept.
   */
  restore(snapshot: Uint8Array): void {
    this.assertUsable();
    this.assertStepBoundary("restore");
    restoreWorld(this, plainExternalBytes(snapshot, this.arena.buffer, "restore"));
  }

  /**
   * How many times `restore()` has replaced the Arena. A `restore()` that throws has replaced it
   * exactly when this count went up (publication, an observer or a resource callback failed).
   */
  get restoreCount(): number {
    return this._restoreCount;
  }

  /** xxHash32 of what `snapshot()` returns: the state with every NaN as one bit pattern. */
  stateHash(seed = 0): number {
    this.assertUsable();
    return this.arena.hash(seed);
  }

  /** @internal */
  reconcileObservers(): void {
    if (this.observerReconcilers.length === 0) return;
    let firstError: unknown;
    let failed = false;
    for (const fn of this.observerReconcilers.slice()) {
      try {
        fn();
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
    if (failed) throw firstError;
  }

  /** Idempotent. Disposes runtime resources and drops commands, inbox, events and listeners. */
  dispose(): void {
    if (this.lock === LOCK_DISPOSED) return;
    this.assertUsable();
    this.events.assertIdle("dispose");
    this.lock = LOCK_DISPOSED;
    this.cacheEpoch++; // Forces every bound Query through its disposed check on next use.
    // No entity is alive in a disposed World: pre-bound `field()` refs then report every entity
    // as missing without paying for a disposed check on each access.
    for (const bits of this.bitsets.bits) bits.fill(0);
    this.entityIndex.aliveBits.fill(0);

    this.commands.close();
    this.inbox.clear();
    this.events.clearAll();
    this.observerReconcilers.length = 0;
    this.rawRestore?.owners.clear();
    for (let i = 0; i < this.listeners.length; i++) {
      this.listeners[i] = [];
    }
    this.resources.dispose();
  }

  [DISPOSE_SYMBOL](): void {
    this.dispose();
  }

  // ---- DevTools Reflection ----

  inspect(eid: EntityId): EntityInspection | null {
    this.assertUsable();
    if (!this.entityIndex.isAlive(eid)) return null;
    const slot = entitySlot(eid);
    const components: Record<string, ComponentSnapshot<ComponentSchema>> = {};
    const tags: string[] = [];

    for (let i = 0; i < this.compDefs.length; i++) {
      if (!this.bitsets.has(i, slot)) continue;
      const name = (this.compDefs[i] as AnyComponentDef).name;
      const store = this.storesByCompIdx[i];
      if (store === undefined) {
        tags.push(name);
      } else {
        const row = store.kind === "dense" ? slot : (store.sparse[slot] as number);
        components[name] = store.table.snapshotAt(row);
      }
    }

    const relations: Record<string, EntityId[]> = {};
    for (const store of this.relationStores) {
      const targets: EntityId[] = [];
      if (store.kind === "exclusive") {
        const targetSlot = store.getTargetSlot(slot);
        if (targetSlot !== 0) targets.push(this.entityIndex.entityAtSlot(targetSlot));
      } else {
        store.eachTargetSlot(slot, (dstSlot) => {
          targets.push(this.entityIndex.entityAtSlot(dstSlot));
        });
      }
      if (targets.length > 0) {
        relations[store.def.name] = targets;
      }
    }

    return {
      eid,
      slot,
      generation: entityGeneration(eid),
      pendingDestroy: this.entityIndex.isSlotPendingDestroy(slot),
      components,
      tags,
      relations,
    };
  }

  /** Live count of entities carrying `def` (O(1) for sparse components). */
  componentCount(def: AnyComponentDef): number {
    this.assertUsable();
    const store = this.storesByDefId[def.id];
    if (store?.kind === "sparse") return store.count;
    const compIdx = this.compIdxByDefId[def.id];
    if (compIdx === undefined || compIdx < 0) return 0;
    const bits = this.bitsets.bits[compIdx] as Uint32Array;
    let total = 0;
    for (let w = 0; w < bits.length; w++) {
      total += popcount32(bits[w] as number);
    }
    return total;
  }

  /** Live edge count of relation `rel` (O(1)). */
  relationCount(rel: AnyRelationDef): number {
    this.assertUsable();
    return this.relationStoreById.get(rel.id)?.count ?? 0;
  }

  stats(): WorldStats {
    this.assertUsable();
    const componentCounts: Record<string, number> = {};
    for (let i = 0; i < this.compDefs.length; i++) {
      const bits = this.bitsets.bits[i] as Uint32Array;
      let total = 0;
      for (let w = 0; w < bits.length; w++) {
        total += popcount32(bits[w] as number);
      }
      componentCounts[(this.compDefs[i] as AnyComponentDef).name] = total;
    }

    const relationCounts: Record<string, number> = {};
    for (const store of this.relationStores) {
      relationCounts[store.def.name] = store.count;
    }

    return {
      tick: this.tick,
      aliveCount: this.aliveCount,
      maxEntities: this.maxEntities,
      arenaByteLength: this.arenaByteLength,
      componentCounts,
      relationCounts,
    };
  }
}

export function createWorld(config?: WorldConfig): World {
  return new World(config);
}
