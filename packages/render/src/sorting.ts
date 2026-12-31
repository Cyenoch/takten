import {
  defineComponent,
  f32,
  i32,
  isNullEntity,
  Read,
  type EntityId,
  type World,
} from "@takten/ecs";
import { ChildOf } from "@takten/transform";

/** Where an entity stands, for layers with `sort: "y"`. Without it that is the origin of its transform. */
export const SortOrigin = defineComponent("SortOrigin", {
  /** In the entity's own units, down is positive. */
  offsetY: f32(0),
});

/**
 * Makes an entity and everything below it (`ChildOf`) one picture: nothing else is ever drawn between its parts, and
 * in a layer with `sort: "y"` all of it stands where this entity does. Inside, parts are drawn by their own `zIndex`.
 * A group inside another group has no effect.
 */
export const SortGroup = defineComponent("SortGroup", {
  /** That of the whole group. */
  zIndex: i32(0),
  /**
   * Fades the group as one picture, so that its parts do not show through each other. Between 0 and 1 the group costs
   * a render pass of its own in every view.
   */
  alpha: f32(1),
});

/** Finds the topmost `SortGroup` an entity belongs to; the entity itself if there is none. */
export function createGroupOf(world: World): (e: EntityId) => EntityId {
  const groups = world.query(Read(SortGroup));
  const group = world.field(SortGroup, "zIndex");
  return (e) => {
    if (groups.count() === 0) return e;
    let root = e;
    for (let at = e; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
      if (group.has(at)) root = at;
    }
    return root;
  };
}

/**
 * The draw order of one layer, worked out anew every frame by whoever draws: `clear`, `add` everything, `sort`.
 * Keys count from left to right, all of them ascending from back to front.
 */
export class DrawOrder {
  count = 0;
  private z = new Float64Array(0);
  private line = new Float64Array(0);
  private root = new Uint32Array(0);
  private inner = new Float64Array(0);
  private slot = new Uint32Array(0);
  private part = new Float64Array(0);
  private lastRank = new Uint32Array(0);
  private order = new Uint32Array(0);
  private spare = new Uint32Array(0);

  clear(): void {
    this.count = 0;
  }

  /**
   * `z` and `line` (the y it stands at, or 0) are those of the group, `root` is the slot of the group's entity and
   * `inner` the z inside the group. `lastRank` is what it got last frame, 0 if it is new; it only makes sorting faster.
   */
  add(
    z: number,
    line: number,
    root: number,
    inner: number,
    slot: number,
    part: number,
    lastRank: number,
  ): void {
    const i = this.count++;
    if (i === this.z.length) this.grow(Math.max(64, i * 2));
    this.z[i] = z;
    this.line[i] = line;
    this.root[i] = root;
    this.inner[i] = inner;
    this.slot[i] = slot;
    this.part[i] = part;
    this.lastRank[i] = lastRank;
  }

  /** Calls `visit` with what was the how many-th `add`, and its rank from 1 on. */
  sort(visit: (added: number, rank: number) => void): void {
    this.startFromLastFrame();
    this.mergeRuns();
    for (let i = 0; i < this.count; i++) visit(this.order[i] as number, i + 1);
  }

  /** Little changes from one frame to the next, so the last order has long runs that are right already. */
  private startFromLastFrame(): void {
    const { count, order, spare, lastRank } = this;
    spare.fill(0, 0, count);
    for (let i = 0; i < count; i++) {
      const rank = lastRank[i] as number;
      if (rank > 0 && rank <= count && spare[rank - 1] === 0) spare[rank - 1] = i + 1;
      // Beyond the end, or taken by something that came from another layer.
      else lastRank[i] = 0;
    }
    let n = 0;
    for (let i = 0; i < count; i++) if (spare[i] !== 0) order[n++] = (spare[i] as number) - 1;
    for (let i = 0; i < count; i++) if (lastRank[i] === 0) order[n++] = i;
  }

  private runEnd(from: Uint32Array, start: number) {
    let end = start + 1;
    while (end < this.count && !this.before(from[end] as number, from[end - 1] as number)) end++;
    return Math.min(end, this.count);
  }

  private mergeRuns(): void {
    const { count } = this;
    while (count > 0 && this.runEnd(this.order, 0) < count) {
      const { order: from, spare: to } = this;
      for (let start = 0; start < count;) {
        const middle = this.runEnd(from, start);
        const end = middle < count ? this.runEnd(from, middle) : count;
        let a = start;
        let b = middle;
        for (let i = start; i < end; i++) {
          const second =
            a === middle || (b < end && this.before(from[b] as number, from[a] as number));
          to[i] = from[second ? b++ : a++] as number;
        }
        start = end;
      }
      this.order = to;
      this.spare = from;
    }
  }

  private before(a: number, b: number): boolean {
    const { z, line, root, inner, slot, part } = this;
    if (z[a] !== z[b]) return (z[a] as number) < (z[b] as number);
    if (line[a] !== line[b]) return (line[a] as number) < (line[b] as number);
    if (root[a] !== root[b]) return (root[a] as number) < (root[b] as number);
    if (inner[a] !== inner[b]) return (inner[a] as number) < (inner[b] as number);
    if (slot[a] !== slot[b]) return (slot[a] as number) < (slot[b] as number);
    if (part[a] !== part[b]) return (part[a] as number) < (part[b] as number);
    // Equal keys (e.g. successive particle runs) retain this frame's submission order.
    return a < b;
  }

  private grow(size: number): void {
    const copy = <T extends Float64Array | Uint32Array>(to: T, from: T): T => {
      to.set(from);
      return to;
    };
    this.z = copy(new Float64Array(size), this.z);
    this.line = copy(new Float64Array(size), this.line);
    this.root = copy(new Uint32Array(size), this.root);
    this.inner = copy(new Float64Array(size), this.inner);
    this.slot = copy(new Uint32Array(size), this.slot);
    this.part = copy(new Float64Array(size), this.part);
    this.lastRank = copy(new Uint32Array(size), this.lastRank);
    this.order = new Uint32Array(size);
    this.spare = new Uint32Array(size);
  }
}
