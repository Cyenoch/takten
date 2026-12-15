import type { EntityIndex } from "./entity";
import type { AnyComponentDef, AnyDataComponentDef, Cursor, ReadonlyCursor } from "./schema";
import {
  createCursorView,
  createReadonlyCursorView,
  type AnyComponentStore,
  type ComponentBitsets,
  type CursorHandle,
  type SparseStore,
} from "./storage";
import {
  EcsError,
  NULL_ENTITY,
  makeEntityId,
  type EntityId,
  type SlotIndex,
  type SyncOnly,
} from "./types";

declare const QUERY_TERM_KIND: unique symbol;

export interface ReadTerm<TDef extends AnyDataComponentDef = AnyDataComponentDef> {
  readonly [QUERY_TERM_KIND]: "read";
  readonly kind: "read";
  readonly def: TDef;
}

export interface WriteTerm<TDef extends AnyDataComponentDef = AnyDataComponentDef> {
  readonly [QUERY_TERM_KIND]: "write";
  readonly kind: "write";
  readonly def: TDef;
}

export interface WithTerm<TDef extends AnyComponentDef = AnyComponentDef> {
  readonly [QUERY_TERM_KIND]: "with";
  readonly kind: "with";
  readonly def: TDef;
}

export interface WithoutTerm<TDef extends AnyComponentDef = AnyComponentDef> {
  readonly [QUERY_TERM_KIND]: "without";
  readonly kind: "without";
  readonly def: TDef;
}

export type QueryTerm =
  | AnyDataComponentDef
  | ReadTerm<AnyDataComponentDef>
  | WriteTerm<AnyDataComponentDef>
  | WithTerm<AnyComponentDef>
  | WithoutTerm<AnyComponentDef>;

export function Read<TDef extends AnyDataComponentDef>(def: TDef): ReadTerm<TDef> {
  return { kind: "read", def } as ReadTerm<TDef>;
}

export function Write<TDef extends AnyDataComponentDef>(def: TDef): WriteTerm<TDef> {
  return { kind: "write", def } as WriteTerm<TDef>;
}

export function With<TDef extends AnyComponentDef>(def: TDef): WithTerm<TDef> {
  return { kind: "with", def } as WithTerm<TDef>;
}

export function Without<TDef extends AnyComponentDef>(def: TDef): WithoutTerm<TDef> {
  return { kind: "without", def } as WithoutTerm<TDef>;
}

// ---- Compile-time query validation & cursor tuple inference ----

type LiteralString<T> = string extends T ? never : T;

type TermName<T> = T extends { readonly def: { readonly name: infer N extends string } }
  ? LiteralString<N>
  : T extends { readonly name: infer N extends string }
    ? LiteralString<N>
    : never;

type IncludedTermNames<TTerms extends readonly QueryTerm[]> = TTerms[number] extends infer T
  ? T extends WithoutTerm<AnyComponentDef>
    ? never
    : TermName<T>
  : never;

type ExcludedTermNames<TTerms extends readonly QueryTerm[]> = TTerms[number] extends infer T
  ? T extends WithoutTerm<infer D>
    ? LiteralString<D["name"]>
    : never
  : never;

type FindDuplicateTermName<
  TTerms extends readonly QueryTerm[],
  Seen extends string = never,
> = TTerms extends readonly [infer Head, ...infer Tail extends readonly QueryTerm[]]
  ? [TermName<Head>] extends [never]
    ? FindDuplicateTermName<Tail, Seen>
    : TermName<Head> extends Seen
      ? TermName<Head>
      : FindDuplicateTermName<Tail, Seen | TermName<Head>>
  : never;

export type ValidateQueryTerms<TTerms extends readonly QueryTerm[]> = [
  IncludedTermNames<TTerms> & ExcludedTermNames<TTerms>,
] extends [never]
  ? [FindDuplicateTermName<TTerms>] extends [never]
    ? TTerms
    : readonly [never, `Duplicate component in query: ${FindDuplicateTermName<TTerms>}`]
  : readonly [
      never,
      `Conflicting With/Without for component: ${IncludedTermNames<TTerms> & ExcludedTermNames<TTerms>}`,
    ];

export type CursorArgs<TTerms extends readonly QueryTerm[]> = TTerms extends readonly [
  infer Head,
  ...infer Tail extends readonly QueryTerm[],
]
  ? Head extends ReadTerm<infer D>
    ? [ReadonlyCursor<D["schema"]>, ...CursorArgs<Tail>]
    : Head extends WriteTerm<infer D>
      ? [Cursor<D["schema"]>, ...CursorArgs<Tail>]
      : Head extends AnyDataComponentDef<infer S>
        ? [Cursor<S>, ...CursorArgs<Tail>]
        : CursorArgs<Tail>
  : [];

export interface QueryDef<TTerms extends readonly QueryTerm[] = readonly QueryTerm[]> {
  readonly terms: TTerms;
}

export interface QueryOptions {
  readonly includePendingDestroy?: boolean;
}

export function defineQuery<const TTerms extends readonly QueryTerm[]>(
  ...terms: TTerms & ValidateQueryTerms<TTerms>
): QueryDef<TTerms> {
  return { terms: terms as unknown as TTerms };
}

export interface QueryWorldAccess {
  readonly entityIndex: EntityIndex;
  readonly bitsets: ComponentBitsets;
  /** Shared by every Query of a World: how many query loops are running right now. */
  readonly loops: { depth: number };
  /**
   * Shared by every Query of a World: `sync` collects matches here, then copies them into the
   * Query's own list, which is sized to the matches instead of to `maxEntities`.
   */
  readonly scratchSlots: Uint16Array;
  getCacheEpoch(): number;
  /** Throws if the owning World has been disposed. */
  assertUsable(): void;
  resolveCompIndex(def: AnyComponentDef): number;
  resolveDataStore(def: AnyDataComponentDef): AnyComponentStore;
}

interface ParsedTerm {
  readonly kind: "read" | "write" | "with" | "without";
  readonly def: AnyComponentDef;
}

function parseTerm(term: QueryTerm): ParsedTerm {
  if ("kind" in term) {
    return { kind: term.kind, def: term.def };
  }
  return { kind: "write", def: term };
}

type AnyCallback = (...args: unknown[]) => void;

/**
 * Cached, deterministic, zero-allocation Query with dual-layer access:
 * - Primary: `each((eid, c0, c1, ...) => ...)` using reusable monomorphic cursors (zero `!`).
 * - Fast-path escape hatch: `forEachSlot((slot, eid) => ...)` / `slots()` paired with `world.col()`.
 *
 * Iteration order is ascending slot order, except when the query is driven by a `sparse`
 * component, where it follows that component's packed order. Both are functions of Arena state
 * only, so they are identical after `restore()`.
 *
 * The result set is frozen while an iteration is running: structural changes made by the callback
 * (prefer `world.commands`) become visible to the next `each`/`count`/`slots` call.
 */
function rejectSeekDuringEach(): never {
  throw new EcsError(
    "INVALID_OPERATION",
    "Query.seek() was called while this Query is iterating with each(); it would rebind the cursors of the running loop, so bind a second Query for the inner loop",
  );
}

const NO_SLOTS = new Uint16Array(0);
const NO_CURSORS: readonly unknown[] = Object.freeze([]);

export class Query<TTerms extends readonly QueryTerm[] = readonly QueryTerm[]> {
  private readonly access: QueryWorldAccess;
  private readonly includePendingDestroy: boolean;
  private cachedSlots = NO_SLOTS;
  private cachedCount = 0;

  private readonly requiredBits: Uint32Array[] = [];
  private readonly excludedBits: Uint32Array[] = [];
  private readonly sparseDrivers: SparseStore[] = [];

  private readonly watchedCompIndices: number[] = [];
  private readonly watchedVersions: Uint32Array;
  /** Component bits are a subset of alive bits, so only a query without required terms scans them. */
  private readonly watchesAlive: boolean;
  private lastEpoch = -1;
  private lastAliveVersion = -1;
  private lastPendingVersion = -1;

  /** One row pointer shared by every dense cursor: binding an entity is a single store. */
  private readonly denseHandle: CursorHandle = { idx: 0 };
  /**
   * The generations column as `seek` reads it; `null` while `each` runs. A `seek` reference
   * saved before the loop (`q.seek.bind(q)`) skips the swap of the `seek` field, and then fails
   * on this read with a TypeError before it can rebind the running loop's cursors. Measured on
   * V8: no cost per call, where the same trick on the cursor handle cost 18%.
   */
  private seekGenerations: Uint16Array | null;
  private readonly sparseHandles: CursorHandle[] = [];
  private readonly sparseIndices: Uint16Array[] = [];
  private readonly sparseCursorStores: SparseStore[] = [];
  /**
   * Cursors are built on first use of `cursors` or `each`: building one defines an accessor per
   * field, and a Query that only uses `seek`, `count` or `slots` never needs them.
   */
  private readonly viewSpecs: {
    table: AnyComponentStore["table"];
    handle: CursorHandle;
    read: boolean;
  }[] = [];
  private views: unknown[] = [];
  /** What `cursors` returns: a frozen copy, so a caller cannot swap the cursors `each` passes. */
  private publicCursors: readonly unknown[] = NO_CURSORS;
  private callArgs: unknown[] = [];
  private indexedCallArgs: unknown[] = [];
  private activeIterations = 0;
  /** Without required terms no bit clear signals a removal, so every slot is re-checked. */
  private readonly hasRequired: boolean;
  /** Dense-only cursors and a removal signal: `each` may run its unguarded loops. */
  private readonly fastIterable: boolean;
  /**
   * Points `cursors` at the `index`-th match and returns its EntityId. `index` must be in
   * `[0, count())` of the latest `count()` call and is not bounds-checked.
   *
   * Unlike `each`, a seek loop does not re-check entities: the matches are those of the last
   * `count()`. Inside the loop make structural changes through `world.commands`; an immediate
   * `destroy` / `remove` leaves later indices pointing at freed (or reused) rows.
   * Throws inside `each` of the same Query, whose cursors it would rebind.
   *
   * A per-instance field holding one of two shared functions, not a method with branches: a
   * caller's loop then sees a single branch-free target and inlines it at ~1 ns per entity on
   * V8. One method serving both dense and sparse queries measured 5.9 ns for every dense query
   * once any sparse query had used it, and each conditional in it ~1.4 ns.
   */
  seek: (index: number) => EntityId;
  private readonly idleSeek: (index: number) => EntityId;
  private clearsAtFreeze = 0;
  private releasesAtFreeze = 0;
  private readonly generations: Uint16Array;

  constructor(access: QueryWorldAccess, terms: TTerms, options?: QueryOptions) {
    this.access = access;
    this.includePendingDestroy = options?.includePendingDestroy ?? false;

    const watchedSet = new Set<number>();

    for (let i = 0; i < terms.length; i++) {
      const parsed = parseTerm(terms[i] as QueryTerm);
      const compIdx = access.resolveCompIndex(parsed.def);
      const bits = access.bitsets.bits[compIdx] as Uint32Array;
      watchedSet.add(compIdx);

      if (parsed.kind === "without") {
        this.excludedBits.push(bits);
        continue;
      }
      this.requiredBits.push(bits);
      if (parsed.def.storage === "tag") continue;

      const store = access.resolveDataStore(parsed.def);
      if (store.kind === "sparse") {
        this.sparseDrivers.push(store);
      }
      if (parsed.kind === "with") continue;

      let handle = this.denseHandle;
      if (store.kind === "sparse") {
        handle = { idx: 0 };
        this.sparseHandles.push(handle);
        this.sparseIndices.push(store.sparse);
        this.sparseCursorStores.push(store);
      }
      this.viewSpecs.push({ table: store.table, handle, read: parsed.kind === "read" });
    }

    this.generations = access.entityIndex.generations;
    this.seekGenerations = this.generations;
    const sparseCursors = this.sparseHandles.length;
    this.idleSeek =
      sparseCursors === 0
        ? Query.seekDense
        : sparseCursors === 1
          ? Query.seekOneSparse
          : Query.seekSparse;
    this.seek = this.idleSeek;
    this.hasRequired = this.requiredBits.length > 0;
    this.fastIterable = this.hasRequired && this.sparseHandles.length === 0;
    this.watchesAlive = !this.hasRequired;
    this.watchedCompIndices.push(...watchedSet);
    this.watchedVersions = new Uint32Array(this.watchedCompIndices.length);
  }

  private bindViews(): void {
    if (this.views.length === this.viewSpecs.length) return;
    this.views = this.viewSpecs.map(({ table, handle, read }) =>
      read ? createReadonlyCursorView(table, handle) : createCursorView(table, handle),
    );
    this.publicCursors = Object.freeze([...this.views]);
    this.callArgs = [undefined, ...this.views];
    this.indexedCallArgs = [undefined, undefined, ...this.views];
  }

  private isDirty(): boolean {
    if (this.access.getCacheEpoch() !== this.lastEpoch) return true;
    const entityIndex = this.access.entityIndex;
    if (this.watchesAlive && entityIndex.aliveVersion !== this.lastAliveVersion) return true;
    if (!this.includePendingDestroy && entityIndex.pendingVersion !== this.lastPendingVersion) {
      return true;
    }
    const versions = this.access.bitsets.versions;
    const watched = this.watchedCompIndices;
    const prev = this.watchedVersions;
    for (let i = 0; i < watched.length; i++) {
      if ((versions[watched[i] as number] as number) !== (prev[i] as number)) {
        return true;
      }
    }
    return false;
  }

  private recordCleanState(): void {
    const entityIndex = this.access.entityIndex;
    this.lastEpoch = this.access.getCacheEpoch();
    this.lastAliveVersion = entityIndex.aliveVersion;
    this.lastPendingVersion = entityIndex.pendingVersion;
    const versions = this.access.bitsets.versions;
    const watched = this.watchedCompIndices;
    const prev = this.watchedVersions;
    for (let i = 0; i < watched.length; i++) {
      prev[i] = versions[watched[i] as number] as number;
    }
  }

  /** Smallest sparse required store, when walking its rows beats a word scan of the bitsets. */
  private pickSparseDriver(): SparseStore | undefined {
    const drivers = this.sparseDrivers;
    if (drivers.length === 0) return undefined;
    let driver = drivers[0] as SparseStore;
    for (let i = 1; i < drivers.length; i++) {
      const candidate = drivers[i] as SparseStore;
      if (candidate.count < driver.count) driver = candidate;
    }
    // A row costs about as much as a 32-slot word, so the word scan wins once rows outnumber words.
    return driver.count <= this.access.entityIndex.wordCount ? driver : undefined;
  }

  private sync(): void {
    // Frozen while iterating: rebuilding in place would move slots under a running loop.
    if (this.activeIterations !== 0 || !this.isDirty()) return;
    this.access.assertUsable();

    const entityIndex = this.access.entityIndex;
    const pendingBits = entityIndex.pendingDestroyBits;
    const skipPending = !this.includePendingDestroy;
    const reqBits = this.requiredBits;
    const exclBits = this.excludedBits;
    const out = this.access.scratchSlots;
    let outLen = 0;

    const driver = this.pickSparseDriver();
    if (driver !== undefined) {
      const denseSlots = driver.denseSlots;
      const rowCount = driver.count;
      for (let d = 0; d < rowCount; d++) {
        const slot = denseSlots[d] as number;
        const w = slot >>> 5;
        const bit = 1 << (slot & 31);
        if (skipPending && ((pendingBits[w] as number) & bit) !== 0) continue;

        let match = true;
        for (let r = 0; r < reqBits.length; r++) {
          if ((((reqBits[r] as Uint32Array)[w] as number) & bit) === 0) {
            match = false;
            break;
          }
        }
        if (!match) continue;
        for (let e = 0; e < exclBits.length; e++) {
          if ((((exclBits[e] as Uint32Array)[w] as number) & bit) !== 0) {
            match = false;
            break;
          }
        }
        if (match) {
          out[outLen++] = slot;
        }
      }
    } else {
      // Word-level bitset intersection: ascending slot order, 32 slots rejected per empty word.
      const first = reqBits.length > 0 ? (reqBits[0] as Uint32Array) : entityIndex.aliveBits;
      const wordCount = entityIndex.wordCount;
      for (let w = 0; w < wordCount; w++) {
        let bits = first[w] as number;
        if (bits === 0) continue;
        for (let r = 1; r < reqBits.length; r++) {
          bits &= (reqBits[r] as Uint32Array)[w] as number;
        }
        if (skipPending) {
          bits &= ~(pendingBits[w] as number);
        }
        for (let e = 0; e < exclBits.length; e++) {
          bits &= ~((exclBits[e] as Uint32Array)[w] as number);
        }
        const base = w << 5;
        while (bits !== 0) {
          out[outLen++] = base | (31 - Math.clz32(bits & -bits));
          bits &= bits - 1;
        }
      }
    }

    let own = this.cachedSlots;
    if (own.length < outLen) {
      own = this.cachedSlots = new Uint16Array(Math.min(out.length, Math.max(16, outLen * 2)));
    }
    for (let i = 0; i < outLen; i++) own[i] = out[i] as number;
    this.cachedCount = outLen;
    this.recordCleanState();
  }

  count(): number {
    this.sync();
    return this.cachedCount;
  }

  /**
   * The reusable cursors of this Query, in term order (the same objects `each` passes).
   * Pair with `seek()` for a callback-free loop:
   *
   * ```ts
   * const [pos, vel] = moveQ.cursors;
   * for (let i = 0, n = moveQ.count(); i < n; i++) {
   *   moveQ.seek(i);
   *   pos.x += vel.vx * dt;
   * }
   * ```
   *
   * The loop body lives in the caller's own function, so the JIT inlines the field accessors
   * there. `each(cb)` instead funnels every system's callback through one shared call site,
   * which goes megamorphic (a real call per entity) once several systems use it.
   */
  get cursors(): CursorArgs<TTerms> {
    this.bindViews();
    return this.publicCursors as CursorArgs<TTerms>;
  }

  private static seekDense(this: Query, index: number): EntityId {
    const slot = this.cachedSlots[index] as number;
    const generation = (this.seekGenerations as Uint16Array)[slot] as number;
    this.denseHandle.idx = slot;
    return makeEntityId(slot, generation);
  }

  /** The common sparse join: one sparse cursor, bound without the loop in `bindSparse`. */
  private static seekOneSparse(this: Query, index: number): EntityId {
    const slot = this.cachedSlots[index] as number;
    const generation = (this.seekGenerations as Uint16Array)[slot] as number;
    this.denseHandle.idx = slot;
    (this.sparseHandles[0] as CursorHandle).idx = (this.sparseIndices[0] as Uint16Array)[
      slot
    ] as number;
    return makeEntityId(slot, generation);
  }

  private static seekSparse(this: Query, index: number): EntityId {
    const slot = this.cachedSlots[index] as number;
    const generation = (this.seekGenerations as Uint16Array)[slot] as number;
    this.denseHandle.idx = slot;
    this.bindSparse(slot);
    return makeEntityId(slot, generation);
  }

  isEmpty(): boolean {
    this.sync();
    return this.cachedCount === 0;
  }

  first(): EntityId {
    this.sync();
    if (this.cachedCount === 0) return NULL_ENTITY;
    const slot = this.cachedSlots[0] as number;
    return makeEntityId(slot, this.access.entityIndex.generations[slot] as number);
  }

  /** Returns a subarray view `[0..count())` of matching entity slots (read-only contract). */
  slots(): Uint16Array {
    this.sync();
    return this.cachedSlots.subarray(0, this.cachedCount);
  }

  /**
   * Whether the entity that occupied `slot` when the running loop started is still there and
   * still carries every required component. The iterated set is frozen when a loop starts, so an
   * immediate `destroy` / `remove` from inside the callback can invalidate a slot that has not
   * been visited yet; visiting it would hand out cursors over freed rows or, once the slot is
   * reused, over a different entity. Deferred changes (`commands`) never trip this.
   */
  private stillMatches(slot: number, releasesAtStart: number): boolean {
    const entityIndex = this.access.entityIndex;
    if ((entityIndex.releasedAt[slot] as number) > releasesAtStart) return false;
    const w = slot >>> 5;
    const bit = 1 << (slot & 31);
    const required = this.requiredBits;
    for (let r = 0; r < required.length; r++) {
      if ((((required[r] as Uint32Array)[w] as number) & bit) === 0) return false;
    }
    return true;
  }

  /**
   * Callback iteration over matching slots, for pairing with `world.col(Comp, field)`. For the
   * hottest loops prefer a plain `for` over `slots()`: a callback shared by many systems is not
   * inlined by the engine.
   */
  forEachSlot<R>(fn: (slot: SlotIndex, eid: EntityId) => R, ...sync: SyncOnly<R>): void;
  forEachSlot(fn: (slot: SlotIndex, eid: EntityId) => unknown): void {
    this.sync();
    if (this.cachedCount === 0) return;
    this.freeze();
    this.access.loops.depth++;
    try {
      this.runSlots(fn);
    } finally {
      this.activeIterations--;
      this.access.loops.depth--;
    }
  }

  /**
   * The fast loop's only guard is a counter compare: on V8 a conditional that contains a call
   * costs ~1.3 ns per entity even when never taken, a bare `break` ~0.1 ns. The careful loop is a
   * separate method because a second call site of `fn` in this function stops V8 from inlining
   * the callback (3.4 ns per entity instead of 1.0).
   */
  private runSlots(fn: (slot: SlotIndex, eid: EntityId) => void): void {
    const count = this.cachedCount;
    const slots = this.cachedSlots;
    const gens = this.access.entityIndex.generations;
    const bitsets = this.access.bitsets;
    const clearsAtStart = this.clearsAtFreeze;
    const releasesAtStart = this.releasesAtFreeze;
    let i = 0;
    if (this.hasRequired) {
      for (; i < count; i++) {
        if (bitsets.clears !== clearsAtStart) break;
        const slot = slots[i] as number;
        fn(slot as SlotIndex, makeEntityId(slot, gens[slot] as number));
      }
    }
    if (i < count) this.runSlotsCareful(fn, i, releasesAtStart);
  }

  /** Finishes a loop from `start`, re-checking every slot (see `stillMatches`). */
  private runSlotsCareful(
    fn: (slot: SlotIndex, eid: EntityId) => void,
    start: number,
    releasesAtStart: number,
  ): void {
    const count = this.cachedCount;
    const slots = this.cachedSlots;
    const gens = this.access.entityIndex.generations;
    for (let i = start; i < count; i++) {
      const slot = slots[i] as number;
      if (!this.stillMatches(slot, releasesAtStart)) continue;
      fn(slot as SlotIndex, makeEntityId(slot, gens[slot] as number));
    }
  }

  /**
   * Zero-allocation primary iteration passing reusable monomorphic cursors.
   * The cursors are owned by this Query, so `each` cannot be nested on the same Query instance
   * (bind a second Query for pair loops); doing so throws instead of silently aliasing cursors.
   */
  each<R>(fn: (eid: EntityId, ...cursors: CursorArgs<TTerms>) => R, ...sync: SyncOnly<R>): void;
  each(fn: (eid: EntityId, ...cursors: CursorArgs<TTerms>) => unknown): void {
    this.sync();
    if (this.cachedCount === 0) return;
    this.enterCursorIteration();
    try {
      this.runEach(fn as AnyCallback);
    } finally {
      this.leaveCursorIteration();
    }
  }

  /** Like `each`, also supplying the iteration index `0..count-1`. */
  eachWithIndex<R>(
    fn: (eid: EntityId, index: number, ...cursors: CursorArgs<TTerms>) => R,
    ...sync: SyncOnly<R>
  ): void;
  eachWithIndex(
    fn: (eid: EntityId, index: number, ...cursors: CursorArgs<TTerms>) => unknown,
  ): void {
    this.sync();
    if (this.cachedCount === 0) return;
    this.enterCursorIteration();
    try {
      this.runEachWithIndex(fn as AnyCallback);
    } finally {
      this.leaveCursorIteration();
    }
  }

  /**
   * Starts a loop over the cached list. The list stays frozen until the outermost loop on this
   * Query ends, so a nested loop is checked against the counters of the outermost one: an entity
   * the outer callback already destroyed is still in the list.
   */
  private freeze(): void {
    if (this.activeIterations++ !== 0) return;
    this.clearsAtFreeze = this.access.bitsets.clears;
    this.releasesAtFreeze = this.access.entityIndex.releaseSeq;
  }

  private enterCursorIteration(): void {
    if (this.activeIterations !== 0 && this.viewSpecs.length > 0) {
      throw new EcsError(
        "INVALID_OPERATION",
        "Query.each() was re-entered while this Query is already iterating; its cursors are shared, so bind a second Query (world.query / world.bindQuery) for the inner loop",
      );
    }
    this.bindViews();
    this.freeze();
    this.access.loops.depth++;
    this.seek = rejectSeekDuringEach;
    this.seekGenerations = null;
    // While the loop runs, the sparse stores keep these cursors on their rows across removals.
    const stores = this.sparseCursorStores;
    for (let c = 0; c < stores.length; c++) {
      (stores[c] as SparseStore).liveHandles.push(this.sparseHandles[c] as CursorHandle);
    }
  }

  private leaveCursorIteration(): void {
    this.activeIterations--;
    this.access.loops.depth--;
    if (this.activeIterations === 0) {
      this.seek = this.idleSeek;
      this.seekGenerations = this.generations;
    }
    const stores = this.sparseCursorStores;
    for (let c = stores.length - 1; c >= 0; c--) {
      (stores[c] as SparseStore).liveHandles.pop();
    }
  }

  private bindSparse(slot: number): void {
    const handles = this.sparseHandles;
    const indices = this.sparseIndices;
    for (let c = 0; c < handles.length; c++) {
      (handles[c] as CursorHandle).idx = (indices[c] as Uint16Array)[slot] as number;
    }
  }

  private runEach(fn: AnyCallback): void {
    const count = this.cachedCount;
    const slots = this.cachedSlots;
    const gens = this.access.entityIndex.generations;
    const bitsets = this.access.bitsets;
    const clearsAtStart = this.clearsAtFreeze;
    const releasesAtStart = this.releasesAtFreeze;
    const dense = this.denseHandle;
    const views = this.views;
    const arity = views.length;
    const v0 = views[0];
    const v1 = views[1];
    const v2 = views[2];
    const v3 = views[3];
    const v4 = views[4];
    const v5 = views[5];

    let i = 0;
    // One fast loop per arity so the user callback stays inlinable; see `runSlots` for the guard.
    if (this.fastIterable) {
      switch (arity) {
        case 0:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            fn(makeEntityId(slot, gens[slot] as number));
          }
          break;
        case 1:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            dense.idx = slot;
            fn(makeEntityId(slot, gens[slot] as number), v0);
          }
          break;
        case 2:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            dense.idx = slot;
            fn(makeEntityId(slot, gens[slot] as number), v0, v1);
          }
          break;
        case 3:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            dense.idx = slot;
            fn(makeEntityId(slot, gens[slot] as number), v0, v1, v2);
          }
          break;
        case 4:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            dense.idx = slot;
            fn(makeEntityId(slot, gens[slot] as number), v0, v1, v2, v3);
          }
          break;
        case 5:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            dense.idx = slot;
            fn(makeEntityId(slot, gens[slot] as number), v0, v1, v2, v3, v4);
          }
          break;
        case 6:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            dense.idx = slot;
            fn(makeEntityId(slot, gens[slot] as number), v0, v1, v2, v3, v4, v5);
          }
          break;
      }
    }
    if (i < count) this.runEachCareful(fn, i, clearsAtStart, releasesAtStart);
  }

  /**
   * Sparse cursors, queries without required terms, wide queries, and whatever remains after the
   * fast loop observed a removal.
   */
  private runEachCareful(
    fn: AnyCallback,
    start: number,
    clearsAtStart: number,
    releasesAtStart: number,
  ): void {
    const count = this.cachedCount;
    const slots = this.cachedSlots;
    const gens = this.access.entityIndex.generations;
    const bitsets = this.access.bitsets;
    const dense = this.denseHandle;
    const views = this.views;
    const arity = views.length;
    const v0 = views[0];
    const v1 = views[1];
    const v2 = views[2];
    const v3 = views[3];
    const v4 = views[4];
    const v5 = views[5];
    const always = !this.hasRequired;
    const hasSparse = this.sparseHandles.length > 0;
    const args = this.callArgs;
    for (let i = start; i < count; i++) {
      const slot = slots[i] as number;
      if (
        (always || bitsets.clears !== clearsAtStart) &&
        !this.stillMatches(slot, releasesAtStart)
      ) {
        continue;
      }
      dense.idx = slot;
      if (hasSparse) this.bindSparse(slot);
      const eid = makeEntityId(slot, gens[slot] as number);
      switch (arity) {
        case 0:
          fn(eid);
          break;
        case 1:
          fn(eid, v0);
          break;
        case 2:
          fn(eid, v0, v1);
          break;
        case 3:
          fn(eid, v0, v1, v2);
          break;
        case 4:
          fn(eid, v0, v1, v2, v3);
          break;
        case 5:
          fn(eid, v0, v1, v2, v3, v4);
          break;
        case 6:
          fn(eid, v0, v1, v2, v3, v4, v5);
          break;
        default:
          // Rare wide queries: reuse one pre-sized argument array (no per-entity allocation).
          args[0] = eid;
          fn.apply(undefined, args);
      }
    }
  }

  private runEachWithIndex(fn: AnyCallback): void {
    const count = this.cachedCount;
    const slots = this.cachedSlots;
    const gens = this.access.entityIndex.generations;
    const bitsets = this.access.bitsets;
    const clearsAtStart = this.clearsAtFreeze;
    const releasesAtStart = this.releasesAtFreeze;
    const dense = this.denseHandle;
    const views = this.views;
    const arity = views.length;
    const v0 = views[0];
    const v1 = views[1];
    const v2 = views[2];

    let i = 0;
    // One fast loop per arity so the user callback stays inlinable; see `runSlots` for the guard.
    if (this.fastIterable) {
      switch (arity) {
        case 0:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            fn(makeEntityId(slot, gens[slot] as number), i);
          }
          break;
        case 1:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            dense.idx = slot;
            fn(makeEntityId(slot, gens[slot] as number), i, v0);
          }
          break;
        case 2:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            dense.idx = slot;
            fn(makeEntityId(slot, gens[slot] as number), i, v0, v1);
          }
          break;
        case 3:
          for (; i < count; i++) {
            if (bitsets.clears !== clearsAtStart) break;
            const slot = slots[i] as number;
            dense.idx = slot;
            fn(makeEntityId(slot, gens[slot] as number), i, v0, v1, v2);
          }
          break;
      }
    }
    if (i < count) this.runEachWithIndexCareful(fn, i, clearsAtStart, releasesAtStart);
  }

  /**
   * Sparse cursors, queries without required terms, wide queries, and whatever remains after the
   * fast loop observed a removal.
   */
  private runEachWithIndexCareful(
    fn: AnyCallback,
    start: number,
    clearsAtStart: number,
    releasesAtStart: number,
  ): void {
    const count = this.cachedCount;
    const slots = this.cachedSlots;
    const gens = this.access.entityIndex.generations;
    const bitsets = this.access.bitsets;
    const dense = this.denseHandle;
    const views = this.views;
    const arity = views.length;
    const v0 = views[0];
    const v1 = views[1];
    const v2 = views[2];
    const always = !this.hasRequired;
    const hasSparse = this.sparseHandles.length > 0;
    const args = this.indexedCallArgs;
    for (let i = start; i < count; i++) {
      const slot = slots[i] as number;
      if (
        (always || bitsets.clears !== clearsAtStart) &&
        !this.stillMatches(slot, releasesAtStart)
      ) {
        continue;
      }
      dense.idx = slot;
      if (hasSparse) this.bindSparse(slot);
      const eid = makeEntityId(slot, gens[slot] as number);
      switch (arity) {
        case 0:
          fn(eid, i);
          break;
        case 1:
          fn(eid, i, v0);
          break;
        case 2:
          fn(eid, i, v0, v1);
          break;
        case 3:
          fn(eid, i, v0, v1, v2);
          break;
        default:
          // Rare wide queries: reuse one pre-sized argument array (no per-entity allocation).
          args[0] = eid;
          args[1] = i;
          fn.apply(undefined, args);
      }
    }
  }
}
