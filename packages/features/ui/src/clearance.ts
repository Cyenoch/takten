import type { Rect, Vec2 } from "@takten/math";

import { intersect, reacts } from "./geometry";
import { isInside, type UiNode } from "./node";
import { relayout } from "./restyle";
import type { Ui } from "./ui";

/** Between what the host draws and the interface. */
const GAP = 6;
const EPSILON = 0.01;
/** Layouts it may ask for at a time. */
const MAX_TRIES = 5;

type Way = "down" | "left";
const WAYS: readonly Way[] = ["down", "left"];

/** Extra margin that keeps a box away from its usual place. */
export type Push = Readonly<Record<Way, number>>;

interface Pushed {
  readonly push: Record<Way, number>;
  /** How far that got it. */
  readonly moved: Record<Way, number>;
  /** Its margin does not move it that way. */
  readonly stuck: Record<Way, boolean>;
  asked: { readonly way: Way; readonly by: number; readonly from: number } | undefined;
}

/** How far a box has to go to be clear of everything the host draws, one way or the other. */
export function wayOut(r: Rect, occluded: readonly Rect[]): Record<Way, number> | undefined {
  let out: Record<Way, number> | undefined;
  for (const o of occluded) {
    const covered = intersect(r, o);
    if (!covered || covered.width < EPSILON || covered.height < EPSILON) continue;
    out ??= { down: 0, left: 0 };
    out.down = Math.max(out.down, o.y + o.height + GAP - r.y);
    out.left = Math.max(out.left, r.x + r.width + GAP - o.x);
  }
  return out;
}

export interface Bounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

function containsPoint(bounds: Bounds, x: number, y: number): boolean {
  return (
    x >= bounds.left - 1e-4 &&
    x <= bounds.right + 1e-4 &&
    y >= bounds.top - 1e-4 &&
    y <= bounds.bottom + 1e-4
  );
}

/** Shifts `spot` out of `occluded` rectangles while keeping the full marker inside `validBounds`. */
export function clearOccluded(
  spot: Vec2,
  validBounds: Bounds,
  extLeft: number,
  extTop: number,
  markerW: number,
  markerH: number,
  occluded: readonly Rect[],
  preferAbove = false,
): Vec2 | undefined {
  const makeRect = (x: number, y: number): Rect => ({
    x: x - extLeft,
    y: y - extTop,
    width: markerW,
    height: markerH,
  });
  if (occluded.length === 0) return containsPoint(validBounds, spot.x, spot.y) ? spot : undefined;
  let current: Vec2 = { x: spot.x, y: spot.y };
  for (let pass = 0; pass < 4; pass++) {
    const own = makeRect(current.x, current.y);
    const out = wayOut(own, occluded);
    if (!out) return containsPoint(validBounds, current.x, current.y) ? current : undefined;
    // Try `wayOut`'s down/left displacements first (smaller displacement first), then up/right as fallback.
    const candidates: Vec2[] =
      out.down <= out.left
        ? [
            { x: current.x, y: current.y + out.down },
            { x: current.x - out.left, y: current.y },
          ]
        : [
            { x: current.x - out.left, y: current.y },
            { x: current.x, y: current.y + out.down },
          ];
    // Compute upward/rightward escape distances in case down/left both exit the usable viewport.
    let up = 0;
    let right = 0;
    for (const o of occluded) {
      const x0 = Math.max(own.x, o.x);
      const y0 = Math.max(own.y, o.y);
      const x1 = Math.min(own.x + own.width, o.x + o.width);
      const y1 = Math.min(own.y + own.height, o.y + o.height);
      if (x1 - x0 < EPSILON || y1 - y0 < EPSILON) continue;
      up = Math.max(up, own.y + own.height + GAP - o.y);
      right = Math.max(right, o.x + o.width + GAP - own.x);
    }
    if (up > 0) {
      const above = { x: current.x, y: current.y - up };
      if (preferAbove) candidates.unshift(above);
      else candidates.push(above);
    }
    if (right > 0) candidates.push({ x: current.x + right, y: current.y });

    let next: Vec2 | undefined;
    // Prefer a candidate that is immediately clear and inside bounds; otherwise pick the first in-bounds shift.
    for (const cand of candidates) {
      if (!containsPoint(validBounds, cand.x, cand.y)) continue;
      if (!wayOut(makeRect(cand.x, cand.y), occluded)) return cand;
      next ??= cand;
    }
    if (!next) return undefined;
    current = next;
  }
  return containsPoint(validBounds, current.x, current.y) &&
    !wayOut(makeRect(current.x, current.y), occluded)
    ? current
    : undefined;
}

/** Where a box comes to rest, whatever it is doing now. */
function restRect(node: UiNode): Rect {
  let { x, y } = node.box;
  for (let p = node.parent; p; p = p.parent) {
    x += p.box.x - p.scrollX;
    y += p.box.y - p.scrollY;
  }
  return { x, y, width: node.box.width, height: node.box.height };
}

/** Everything that the player has to see or touch. What scrolls can be scrolled out of the way. */
function* important(node: UiNode): Generator<UiNode> {
  if (node.layout.display === "none" || node.scroller) return;
  if (reacts(node) || node.text || node.icon || node.image) yield node;
  for (const child of node.children) yield* important(child);
}

const along = (node: UiNode, way: Way): number => {
  const r = restRect(node);
  return way === "down" ? r.y : -r.x;
};

/**
 * Moves what would be under the menu button of a mini game. It goes by the place where a box comes to rest, so one that
 * moves in is right from its first frame. The largest group that still fits on the screen moves as a whole, by a margin,
 * so that nothing inside of it shifts and its neighbours make room.
 */
export class Clearance {
  /** What keeps clear: its content may go anywhere inside of it. */
  readonly areas = new Set<UiNode>();
  private readonly pushed = new Map<UiNode, Pushed>();
  private tries = 0;
  private released = false;

  constructor(private readonly ui: Ui) {}

  hasPushed(): boolean {
    return this.pushed.size > 0;
  }

  /** Before the layouts of one frame. */
  begin(resized: boolean): void {
    this.tries = 0;
    this.released = false;
    for (const [node, p] of this.pushed) {
      p.asked = undefined;
      for (const way of WAYS) p.stuck[way] = false;
      if (node.disposed) this.pushed.delete(node);
      else if (resized) this.release(node);
    }
  }

  /** After each layout. What it changes causes another one. */
  check(): void {
    const { occluded } = this.ui.viewport.peek();
    if (occluded.length === 0) return;
    this.learn();
    if (!this.released) {
      this.released = true;
      for (const [node, { moved }] of this.pushed) {
        if (!this.covered(node, moved, occluded)) this.release(node);
      }
      if (!this.ui.root.cache) return;
    }
    if (this.tries++ >= MAX_TRIES) return;
    const moving = new Map<UiNode, { way: Way; by: number }>();
    for (const area of this.areas) {
      for (const node of important(area)) {
        const out = wayOut(restRect(node), occluded);
        if (!out) continue;
        const going = [...moving].find(([group]) => isInside(node, group));
        if (going) {
          going[1].by = Math.max(going[1].by, out[going[1].way]);
          continue;
        }
        const move = this.groupFor(node, area, out);
        // Something in it goes already; whether that was enough shows in the next layout.
        if (!move || [...moving.keys()].some((group) => isInside(group, move.group))) continue;
        moving.set(move.group, { way: move.way, by: out[move.way] });
      }
    }
    for (const [group, { way, by }] of moving) this.push(group, way, by);
  }

  /** Whether something in it would be under the host's button without the push. */
  private covered(node: UiNode, moved: Push, occluded: readonly Rect[]): boolean {
    for (const n of important(node)) {
      const r = restRect(n);
      if (wayOut({ ...r, x: r.x + moved.left, y: r.y - moved.down }, occluded)) return true;
    }
    return false;
  }

  private groupFor(
    node: UiNode,
    area: UiNode,
    out: Push,
  ): { readonly group: UiNode; readonly way: Way } | undefined {
    const room = restRect(area);
    for (const way of [...WAYS].sort((a, b) => out[a] - out[b])) {
      let group: UiNode | undefined;
      for (let n: UiNode | null = node; n && n !== area; n = n.parent) {
        const r = restRect(n);
        const fits =
          way === "down"
            ? r.y + r.height + out.down <= room.y + room.height + EPSILON
            : r.x - out.left >= room.x - EPSILON;
        if (fits && !this.pushed.get(n)?.stuck[way]) group = n;
      }
      if (group) return { group, way };
    }
    return undefined;
  }

  private push(group: UiNode, way: Way, by: number): void {
    let p = this.pushed.get(group);
    if (!p) {
      p = {
        push: { down: 0, left: 0 },
        moved: { down: 0, left: 0 },
        stuck: { down: false, left: false },
        asked: undefined,
      };
      this.pushed.set(group, p);
    }
    // Something centred moves by half of its margin.
    const effect = p.push[way] > 0 ? p.moved[way] / p.push[way] : 1;
    const ask = by / effect;
    p.asked = { way, by: ask, from: along(group, way) };
    p.push[way] += ask;
    group.push = { ...p.push };
    relayout(group);
  }

  /** What the last pushes did. */
  private learn(): void {
    for (const [node, p] of this.pushed) {
      const { asked } = p;
      if (!asked) continue;
      p.asked = undefined;
      const moved = along(node, asked.way) - asked.from;
      if (moved > EPSILON) {
        p.moved[asked.way] += moved;
        continue;
      }
      p.stuck[asked.way] = true;
      p.push[asked.way] -= asked.by;
      node.push = { ...p.push };
      relayout(node);
    }
  }

  private release(node: UiNode): void {
    this.pushed.delete(node);
    node.push = undefined;
    relayout(node);
  }
}
