import type { ArenaBuffer, ArenaLayout, ArenaRange, RowTable } from "./arena";
import { allocDefId } from "./schema";
import { EcsError, MAX_CAPACITY } from "./types";

declare const RELATION_DEF_BRAND: unique symbol;

export type RelationDeletePolicy = "orphan" | "cascade";

export interface ExclusiveRelationDef<TName extends string = string> {
  readonly [RELATION_DEF_BRAND]: "exclusive";
  readonly id: number;
  readonly name: TName;
  readonly exclusive: true;
  /** When true, `relate()` rejects any edge that would close a cycle (tree-shaped hierarchies). */
  readonly acyclic: boolean;
  readonly onDeleteTarget: RelationDeletePolicy;
}

export interface MultiRelationDef<TName extends string = string> {
  readonly [RELATION_DEF_BRAND]: "multi";
  readonly id: number;
  readonly name: TName;
  readonly exclusive: false;
  readonly capacity: number;
  readonly onDeleteTarget: RelationDeletePolicy;
}

export type AnyRelationDef = ExclusiveRelationDef<string> | MultiRelationDef<string>;

export function defineRelation<const TName extends string>(
  name: TName,
  options?: {
    readonly exclusive?: true;
    readonly acyclic?: boolean;
    readonly onDeleteTarget?: RelationDeletePolicy;
  },
): ExclusiveRelationDef<TName>;
export function defineRelation<const TName extends string>(
  name: TName,
  options: {
    readonly exclusive: false;
    readonly capacity: number;
    readonly onDeleteTarget?: RelationDeletePolicy;
  },
): MultiRelationDef<TName>;
export function defineRelation<const TName extends string>(
  name: TName,
  options?: {
    readonly exclusive?: boolean;
    readonly acyclic?: boolean;
    readonly capacity?: number;
    readonly onDeleteTarget?: RelationDeletePolicy;
  },
): ExclusiveRelationDef<TName> | MultiRelationDef<TName> {
  if (!name) {
    throw new EcsError("INVALID_CONFIG", "Relation name must be a non-empty string");
  }
  const onDeleteTarget = options?.onDeleteTarget ?? "orphan";
  if (options?.exclusive === false) {
    const capacity = options.capacity ?? 0;
    if (!Number.isInteger(capacity) || capacity <= 0 || capacity > MAX_CAPACITY) {
      throw new EcsError(
        "INVALID_CONFIG",
        `Multi-relation "${name}" requires an integer capacity in [1, ${MAX_CAPACITY}], got ${capacity}`,
      );
    }
    return {
      id: allocDefId(),
      name,
      exclusive: false,
      capacity,
      onDeleteTarget,
    } as MultiRelationDef<TName>;
  }
  return {
    id: allocDefId(),
    name,
    exclusive: true,
    acyclic: options?.acyclic ?? false,
    onDeleteTarget,
  } as ExclusiveRelationDef<TName>;
}

export interface ExclusiveRelationOffsets {
  readonly targetSlot: ArenaRange;
  readonly firstChild: ArenaRange;
  readonly nextSibling: ArenaRange;
  readonly prevSibling: ArenaRange;
  readonly countOffset: number;
}

export interface MultiRelationOffsets {
  /** Six per-edge u16 columns: source, target, nextOut, prevOut, nextIn, prevIn. */
  readonly edges: readonly ArenaRange[];
  readonly headOut: ArenaRange;
  readonly headIn: ArenaRange;
  readonly countOffset: number;
}

export function planExclusiveRelation(
  layout: ArenaLayout,
  slots: RowTable,
): ExclusiveRelationOffsets {
  return {
    targetSlot: slots.column(2),
    firstChild: slots.column(2),
    nextSibling: slots.column(2),
    prevSibling: slots.column(2),
    countOffset: layout.reserve(4, 4),
  };
}

export function planMultiRelation(
  layout: ArenaLayout,
  capacity: number,
  slots: RowTable,
  name = "relation",
): MultiRelationOffsets {
  const countOffset = layout.reserve(4, 4);
  const edges = layout.table(countOffset, capacity, false, `relation:${name}`);
  return {
    edges: Array.from({ length: 6 }, () => edges.column(2)),
    headOut: slots.column(2),
    headIn: slots.column(2),
    countOffset,
  };
}

/**
 * Each running `each*Slot` loop keeps its next position in a walker list. An edge removal
 * repoints the walkers standing on that edge, so a visitor may unrelate or destroy anything.
 */
function repoint(walkers: number[], from: number, to: number): void {
  for (let i = 0; i < walkers.length; i++) {
    if (walkers[i] === from) walkers[i] = to;
  }
}

/**
 * Non-fragmenting Arena-backed store for exclusive (`N-to-1`) relations: every source has at
 * most one target. Uses intrusive doubly-linked child lists for O(1) attach/detach and
 * zero-alloc source iteration.
 */
export class ExclusiveRelationStore {
  readonly kind = "exclusive" as const;
  revision = 0;
  readonly def: ExclusiveRelationDef;
  readonly targetSlot: Uint16Array;
  readonly firstChild: Uint16Array;
  readonly nextSibling: Uint16Array;
  readonly prevSibling: Uint16Array;
  readonly countView: Uint32Array;
  private readonly maxEntities: number;
  /** Next source slot of every running `eachSourceSlot` loop. */
  private readonly walkers: number[] = [];

  constructor(
    arena: ArenaBuffer,
    def: ExclusiveRelationDef,
    offsets: ExclusiveRelationOffsets,
    slotCount: number,
  ) {
    this.def = def;
    this.maxEntities = slotCount - 1;
    this.targetSlot = arena.u16(offsets.targetSlot.offset, slotCount);
    this.firstChild = arena.u16(offsets.firstChild.offset, slotCount);
    this.nextSibling = arena.u16(offsets.nextSibling.offset, slotCount);
    this.prevSibling = arena.u16(offsets.prevSibling.offset, slotCount);
    this.countView = arena.u32(offsets.countOffset, 1);
  }

  get count(): number {
    return this.countView[0] as number;
  }

  /** True when `ancestorSlot` is `slot` itself or reachable from it by following targets. */
  private reaches(slot: number, ancestorSlot: number): boolean {
    let cur = slot;
    // Bounded walk: a pre-existing cycle (possible only when `acyclic` is off) cannot hang it.
    for (let steps = 0; cur !== 0 && steps <= this.maxEntities; steps++) {
      if (cur === ancestorSlot) return true;
      cur = this.targetSlot[cur] as number;
    }
    return false;
  }

  relate(sourceSlot: number, targetSlot: number): boolean {
    if (sourceSlot === targetSlot) {
      throw new EcsError(
        "INVALID_OPERATION",
        `Cannot relate slot ${sourceSlot} to itself in exclusive relation "${this.def.name}"`,
      );
    }
    const current = this.targetSlot[sourceSlot] as number;
    if (current === targetSlot) return false;
    // Checked before the old edge is detached so a rejected relate leaves the graph untouched.
    if (this.def.acyclic && this.reaches(targetSlot, sourceSlot)) {
      throw new EcsError(
        "INVALID_OPERATION",
        `Relating slot ${sourceSlot} to slot ${targetSlot} would create a cycle in acyclic relation "${this.def.name}"`,
      );
    }
    if (current !== 0) {
      this.unrelate(sourceSlot);
    }

    this.revision++;
    const oldFirst = this.firstChild[targetSlot] as number;
    this.targetSlot[sourceSlot] = targetSlot;
    this.nextSibling[sourceSlot] = oldFirst;
    this.prevSibling[sourceSlot] = 0;
    if (oldFirst !== 0) {
      this.prevSibling[oldFirst] = sourceSlot;
    }
    this.firstChild[targetSlot] = sourceSlot;
    this.countView[0] = (this.countView[0] as number) + 1;
    return true;
  }

  unrelate(sourceSlot: number): boolean {
    const target = this.targetSlot[sourceSlot] as number;
    if (target === 0) return false;

    this.revision++;
    const prev = this.prevSibling[sourceSlot] as number;
    const next = this.nextSibling[sourceSlot] as number;

    if (prev !== 0) {
      this.nextSibling[prev] = next;
    } else {
      this.firstChild[target] = next;
    }
    if (next !== 0) {
      this.prevSibling[next] = prev;
    }
    if (this.walkers.length !== 0) repoint(this.walkers, sourceSlot, next);

    this.targetSlot[sourceSlot] = 0;
    this.nextSibling[sourceSlot] = 0;
    this.prevSibling[sourceSlot] = 0;
    this.countView[0] = (this.countView[0] as number) - 1;
    return true;
  }

  getTargetSlot(sourceSlot: number): number {
    return this.targetSlot[sourceSlot] as number;
  }

  has(sourceSlot: number, targetSlot: number): boolean {
    return (this.targetSlot[sourceSlot] as number) === targetSlot;
  }

  /** Number of target hops above `sourceSlot`. Throws if the chain loops back on itself. */
  getDepth(sourceSlot: number): number {
    let depth = 0;
    let cur = this.targetSlot[sourceSlot] as number;
    while (cur !== 0) {
      depth++;
      if (depth > this.maxEntities) {
        throw new EcsError(
          "INVALID_OPERATION",
          `Cycle in exclusive relation "${this.def.name}" reached from slot ${sourceSlot}; depth is undefined (define the relation with acyclic: true to reject cycles at relate())`,
        );
      }
      cur = this.targetSlot[cur] as number;
    }
    return depth;
  }

  /** Sources related during the visit are not visited; ones unrelated before their turn are skipped. */
  eachSourceSlot(targetSlot: number, visitor: (sourceSlot: number) => void): void {
    const walkers = this.walkers;
    const at = walkers.length;
    walkers.push(this.firstChild[targetSlot] as number);
    try {
      for (let cur = walkers[at] as number; cur !== 0; cur = walkers[at] as number) {
        walkers[at] = this.nextSibling[cur] as number;
        visitor(cur);
      }
    } finally {
      walkers.length = at;
    }
  }

  /**
   * Removes every edge where `slot` is source or target. With `onDeleteTarget: "cascade"` the
   * former sources are written to `out[0..n)` and `n` is returned; otherwise returns 0.
   * `out` must hold at least `maxEntities` slots.
   */
  cleanupOnDestroy(slot: number, out: Uint16Array): number {
    this.unrelate(slot);

    let child = this.firstChild[slot] as number;
    if (child === 0) return 0;
    this.revision++;
    this.firstChild[slot] = 0;
    const shouldCascade = this.def.onDeleteTarget === "cascade";
    let detached = 0;
    let outLen = 0;

    while (child !== 0) {
      const next = this.nextSibling[child] as number;
      this.targetSlot[child] = 0;
      this.nextSibling[child] = 0;
      this.prevSibling[child] = 0;
      if (this.walkers.length !== 0) repoint(this.walkers, child, 0);
      detached++;
      if (shouldCascade) {
        out[outLen++] = child;
      }
      child = next;
    }
    this.countView[0] = (this.countView[0] as number) - detached;
    return outLen;
  }
}

/**
 * Non-fragmenting Arena-backed fixed-capacity edge pool for many-to-many relations.
 *
 * Edges are packed (`[0, count)`, swap-and-pop with tail zeroing) and each edge is threaded on
 * two intrusive doubly-linked lists: the out-list of its source and the in-list of its target.
 * Lookups, per-entity iteration and teardown therefore cost O(degree of that entity), not
 * O(edges in the pool). Links are edge references `index + 1`, with `0` meaning "none".
 *
 * Per-entity iteration order is newest edge first; `eachEdgeSlot` follows pool order.
 */
export class MultiRelationStore {
  readonly kind = "multi" as const;
  readonly def: MultiRelationDef;
  readonly capacity: number;
  readonly edgeSource: Uint16Array;
  readonly edgeTarget: Uint16Array;
  private readonly nextOut: Uint16Array;
  private readonly prevOut: Uint16Array;
  private readonly nextIn: Uint16Array;
  private readonly prevIn: Uint16Array;
  private readonly headOut: Uint16Array;
  private readonly headIn: Uint16Array;
  readonly countView: Uint32Array;
  /** Next edge reference of every running `eachTargetSlot` / `eachSourceSlot` loop. */
  private readonly outWalkers: number[] = [];
  private readonly inWalkers: number[] = [];

  constructor(
    arena: ArenaBuffer,
    def: MultiRelationDef,
    offsets: MultiRelationOffsets,
    slotCount: number,
  ) {
    this.def = def;
    this.capacity = def.capacity;
    const edgeColumn = (i: number): Uint16Array =>
      arena.u16((offsets.edges[i] as ArenaRange).offset, def.capacity);
    this.edgeSource = edgeColumn(0);
    this.edgeTarget = edgeColumn(1);
    this.nextOut = edgeColumn(2);
    this.prevOut = edgeColumn(3);
    this.nextIn = edgeColumn(4);
    this.prevIn = edgeColumn(5);
    this.headOut = arena.u16(offsets.headOut.offset, slotCount);
    this.headIn = arena.u16(offsets.headIn.offset, slotCount);
    this.countView = arena.u32(offsets.countOffset, 1);
  }

  get count(): number {
    return this.countView[0] as number;
  }

  private indexOfEdge(sourceSlot: number, targetSlot: number): number {
    const edgeTarget = this.edgeTarget;
    const nextOut = this.nextOut;
    for (
      let ref = this.headOut[sourceSlot] as number;
      ref !== 0;
      ref = nextOut[ref - 1] as number
    ) {
      if ((edgeTarget[ref - 1] as number) === targetSlot) return ref - 1;
    }
    return -1;
  }

  has(sourceSlot: number, targetSlot: number): boolean {
    return this.indexOfEdge(sourceSlot, targetSlot) !== -1;
  }

  relate(sourceSlot: number, targetSlot: number): boolean {
    if (this.indexOfEdge(sourceSlot, targetSlot) !== -1) return false;
    const edge = this.countView[0] as number;
    if (edge >= this.capacity) {
      throw new EcsError(
        "CAPACITY_EXCEEDED",
        `Multi-relation "${this.def.name}" capacity (${this.capacity}) exceeded`,
        {
          capacity: {
            kind: "relation",
            name: this.def.name,
            required: this.capacity + 1,
            available: this.capacity,
            capacity: this.capacity,
            unit: "count",
          },
        },
      );
    }
    const ref = edge + 1;
    this.edgeSource[edge] = sourceSlot;
    this.edgeTarget[edge] = targetSlot;
    this.countView[0] = ref;

    const outHead = this.headOut[sourceSlot] as number;
    this.nextOut[edge] = outHead;
    if (outHead !== 0) this.prevOut[outHead - 1] = ref;
    this.headOut[sourceSlot] = ref;

    const inHead = this.headIn[targetSlot] as number;
    this.nextIn[edge] = inHead;
    if (inHead !== 0) this.prevIn[inHead - 1] = ref;
    this.headIn[targetSlot] = ref;
    return true;
  }

  unrelate(sourceSlot: number, targetSlot: number): boolean {
    const edge = this.indexOfEdge(sourceSlot, targetSlot);
    if (edge === -1) return false;
    this.removeEdgeAt(edge);
    return true;
  }

  private removeEdgeAt(edge: number): void {
    const { edgeSource, edgeTarget, nextOut, prevOut, nextIn, prevIn, headOut, headIn } = this;

    // 1. Unlink `edge` from both lists.
    const outPrev = prevOut[edge] as number;
    const outNext = nextOut[edge] as number;
    if (outPrev !== 0) nextOut[outPrev - 1] = outNext;
    else headOut[edgeSource[edge] as number] = outNext;
    if (outNext !== 0) prevOut[outNext - 1] = outPrev;

    const inPrev = prevIn[edge] as number;
    const inNext = nextIn[edge] as number;
    if (inPrev !== 0) nextIn[inPrev - 1] = inNext;
    else headIn[edgeTarget[edge] as number] = inNext;
    if (inNext !== 0) prevIn[inNext - 1] = inPrev;
    const walked = this.outWalkers.length !== 0 || this.inWalkers.length !== 0;
    if (walked) {
      repoint(this.outWalkers, edge + 1, outNext);
      repoint(this.inWalkers, edge + 1, inNext);
    }

    // 2. Move the last edge into the hole and repoint its four neighbours at the new index.
    const last = (this.countView[0] as number) - 1;
    if (edge !== last) {
      const ref = edge + 1;
      if (walked) {
        repoint(this.outWalkers, last + 1, ref);
        repoint(this.inWalkers, last + 1, ref);
      }
      const src = edgeSource[last] as number;
      const dst = edgeTarget[last] as number;
      const movedOutPrev = prevOut[last] as number;
      const movedOutNext = nextOut[last] as number;
      const movedInPrev = prevIn[last] as number;
      const movedInNext = nextIn[last] as number;
      edgeSource[edge] = src;
      edgeTarget[edge] = dst;
      prevOut[edge] = movedOutPrev;
      nextOut[edge] = movedOutNext;
      prevIn[edge] = movedInPrev;
      nextIn[edge] = movedInNext;
      if (movedOutPrev !== 0) nextOut[movedOutPrev - 1] = ref;
      else headOut[src] = ref;
      if (movedOutNext !== 0) prevOut[movedOutNext - 1] = ref;
      if (movedInPrev !== 0) nextIn[movedInPrev - 1] = ref;
      else headIn[dst] = ref;
      if (movedInNext !== 0) prevIn[movedInNext - 1] = ref;
    }

    // 3. Zero the vacated tail row so equal edge sets always produce equal Arena bytes per row.
    edgeSource[last] = 0;
    edgeTarget[last] = 0;
    nextOut[last] = 0;
    prevOut[last] = 0;
    nextIn[last] = 0;
    prevIn[last] = 0;
    this.countView[0] = last;
  }

  /** Edges added during the visit are not visited; ones removed before their turn are skipped. */
  eachSourceSlot(targetSlot: number, visitor: (sourceSlot: number) => void): void {
    const walkers = this.inWalkers;
    const at = walkers.length;
    walkers.push(this.headIn[targetSlot] as number);
    try {
      for (let ref = walkers[at] as number; ref !== 0; ref = walkers[at] as number) {
        walkers[at] = this.nextIn[ref - 1] as number;
        visitor(this.edgeSource[ref - 1] as number);
      }
    } finally {
      walkers.length = at;
    }
  }

  /** Edges added during the visit are not visited; ones removed before their turn are skipped. */
  eachTargetSlot(sourceSlot: number, visitor: (targetSlot: number) => void): void {
    const walkers = this.outWalkers;
    const at = walkers.length;
    walkers.push(this.headOut[sourceSlot] as number);
    try {
      for (let ref = walkers[at] as number; ref !== 0; ref = walkers[at] as number) {
        walkers[at] = this.nextOut[ref - 1] as number;
        visitor(this.edgeTarget[ref - 1] as number);
      }
    } finally {
      walkers.length = at;
    }
  }

  eachEdgeSlot(visitor: (sourceSlot: number, targetSlot: number) => void): void {
    const count = this.countView[0] as number;
    for (let i = 0; i < count; i++) {
      visitor(this.edgeSource[i] as number, this.edgeTarget[i] as number);
    }
  }

  /** Same contract as `ExclusiveRelationStore.cleanupOnDestroy`. Cascaded sources are distinct. */
  cleanupOnDestroy(slot: number, out: Uint16Array): number {
    // Out-edges first: this also removes a self-edge, so the in-list below never yields `slot`.
    for (let ref = this.headOut[slot] as number; ref !== 0; ref = this.headOut[slot] as number) {
      this.removeEdgeAt(ref - 1);
    }
    const shouldCascade = this.def.onDeleteTarget === "cascade";
    let outLen = 0;
    for (let ref = this.headIn[slot] as number; ref !== 0; ref = this.headIn[slot] as number) {
      if (shouldCascade) {
        out[outLen++] = this.edgeSource[ref - 1] as number;
      }
      this.removeEdgeAt(ref - 1);
    }
    return outLen;
  }
}

export type AnyRelationStore = ExclusiveRelationStore | MultiRelationStore;
