import { xxHash32Words, type Vec2 } from "@takten/math";

import type { PathBuffer, TraceHit } from "./contract";

/** Remembers the last inputs of derived data, to tell whether they changed. */
export class InputWatch {
  private last: number[] = [];
  private next: number[] = [];

  /** Calls `collect` with an array to fill; returns whether it differs from the last time. */
  changed(collect: (out: number[]) => void): boolean {
    const { last, next } = this;
    next.length = 0;
    collect(next);
    let same = next.length === last.length;
    for (let i = 0; same && i < next.length; i++) same = next[i] === last[i];
    this.last = next;
    this.next = last;
    return !same;
  }

  hash(seed: number): number {
    const bytes = Float64Array.from(this.last);
    return xxHash32Words(new Uint32Array(bytes.buffer), seed);
  }
}

/** A line that only touches a wall is stopped this far before it, in world units. */
const SKIN = 1e-4;

/** Moves a point by (dx, dy) and turns what is left along the wall it runs into. */
export function slide(
  trace: (x0: number, y0: number, x1: number, y1: number, hit: TraceHit) => number,
  x: number,
  y: number,
  dx: number,
  dy: number,
  out: Vec2,
): void {
  const hit: TraceHit = { fraction: 1, nx: 0, ny: 0 };
  for (let i = 0; i < 3; i++) {
    if (trace(x, y, x + dx, y + dy, hit) < Infinity) {
      x += dx;
      y += dy;
      break;
    }
    const into = dx * hit.nx + dy * hit.ny;
    if (!(into < 0)) break;
    // Back off along the line until it is SKIN away from the wall.
    const go = Math.max(0, hit.fraction + SKIN / into);
    x += dx * go;
    y += dy * go;
    const rest = 1 - go;
    dx = (dx - into * hit.nx) * rest;
    dy = (dy - into * hit.ny) * rest;
  }
  out.x = x;
  out.y = y;
}

export type LineCost = (x0: number, y0: number, x1: number, y1: number, floor: number) => number;

/** Keep the affordable prefix and return the total paid, including earlier walks and crossings. */
export function cutPath(
  path: PathBuffer,
  x: number,
  y: number,
  budget: number,
  legCost: LineCost,
  spent = 0,
): number {
  for (let i = 0; i < path.length; i++) {
    const nx = path.x[i]!;
    const ny = path.y[i]!;
    const cost = path.cost[i]!;
    if (spent + cost > budget) {
      // A link is indivisible. A walk may cross ground with different prices.
      const floor = path.floor[i]!;
      let reach = 0;
      let used = 0;
      for (let step = 0.5; path.link[i] === 0 && step > 1e-9; step /= 2) {
        const at = reach + step;
        const part = legCost(x, y, x + (nx - x) * at, y + (ny - y) * at, floor);
        // Only the way back to the map leads over something else: as normal ground.
        const way = part < Infinity ? part : cost * at;
        if (spent + way > budget) continue;
        reach = at;
        used = way;
      }
      path.truncate(i);
      if (reach > 0) path.push(x + (nx - x) * reach, y + (ny - y) * reach, used, 0, floor);
      path.partial = true;
      return spent + used;
    }
    spent += cost;
    x = nx;
    y = ny;
  }
  return spent;
}

/**
 * Writes a path and leaves out points that can be skipped: when walking straight past a point costs no more than
 * going through it. So shortcuts neither cut walls nor cross expensive ground. Links stay legs of their own.
 */
export class PathWriter {
  // Last point written, and the one the path goes to at the moment.
  private ax = 0;
  private ay = 0;
  private bx = 0;
  private by = 0;
  /** Cost from a to b. */
  private cost = 0;

  constructor(
    private readonly out: PathBuffer,
    /** Cost of a shortcut, for the whole body. */
    private readonly directCost: LineCost,
    private readonly floor = 0,
  ) {}

  start(x: number, y: number): void {
    this.ax = this.bx = x;
    this.ay = this.by = y;
    this.cost = 0;
  }

  /** Walks from the current point straight to another, which is known to cost `leg`. */
  walkTo(x: number, y: number, leg: number): void {
    const direct = this.directCost(this.ax, this.ay, x, y, this.floor);
    if (direct < Infinity && direct <= (this.cost + leg) * (1 + 1e-9)) {
      this.cost = direct;
    } else {
      this.keep();
      this.cost = leg;
    }
    this.bx = x;
    this.by = y;
  }

  /** Crosses a link from the current point. */
  cross(x: number, y: number, cost: number, link: number): void {
    this.keep();
    this.out.push(x, y, cost, link);
    this.start(x, y);
  }

  end(): void {
    this.out.push(this.bx, this.by, this.cost, 0, this.floor);
  }

  private keep(): void {
    this.out.push(this.bx, this.by, this.cost, 0, this.floor);
    this.ax = this.bx;
    this.ay = this.by;
  }
}
