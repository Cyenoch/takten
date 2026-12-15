import { detHypot } from "@takten/math";

import { OpenList } from "./openList";

export interface NavGraphSource {
  readonly points: readonly { readonly x: number; readonly y: number }[];
  /** Connections between points by index. */
  readonly edges: readonly {
    readonly from: number;
    readonly to: number;
    readonly oneWay?: boolean;
  }[];
}

/**
 * Cheapest paths between free points, like stations or rooms, without a map. It never changes: what is open at the
 * moment comes in with each search, from the World.
 */
export class NavGraph {
  readonly points: NavGraphSource["points"];
  private readonly next: readonly number[][];
  private readonly open: OpenList;
  private readonly dist: Float64Array;
  private readonly prev: Int32Array;

  constructor({ points, edges }: NavGraphSource) {
    this.points = points;
    this.next = points.map(() => []);
    edges.forEach(({ from, to, oneWay = false }, i) => {
      const a = this.next[from];
      const b = this.next[to];
      if (a === undefined || b === undefined) {
        throw new Error(
          `[navigation] graph edge ${i} connects ${from} and ${to}, but there are ${points.length} points`,
        );
      }
      a.push(to);
      if (!oneWay) b.push(from);
    });
    this.open = new OpenList(points.length);
    this.dist = new Float64Array(points.length);
    this.prev = new Int32Array(points.length);
  }

  /**
   * Points of the cheapest path with both ends, or null. A step costs its length times the weight of the point it
   * leads to: at least 1, or Infinity for a closed one.
   */
  findPath(
    from: number,
    to: number,
    weightOf: (point: number) => number = () => 1,
  ): number[] | null {
    const { dist, next, open, points, prev } = this;
    const goal = points[to];
    if (goal === undefined || points[from] === undefined) {
      throw new Error(
        `[navigation] no graph path from ${from} to ${to}: there are ${points.length} points`,
      );
    }
    dist.fill(Infinity);
    open.reset(points.length, dist);
    dist[from] = 0;
    prev[from] = -1;
    open.push(from, 0);
    while (open.size > 0) {
      const at = open.pop();
      if (at === to) break;
      const a = points[at] as (typeof points)[number];
      for (const n of next[at] as number[]) {
        const b = points[n] as (typeof points)[number];
        const weight = weightOf(n);
        if (!(weight >= 1)) {
          throw new Error(`[navigation] graph point ${n}: weight must be >= 1, got ${weight}`);
        }
        const d = (dist[at] as number) + weight * detHypot(b.x - a.x, b.y - a.y);
        if (!(d < (dist[n] as number))) continue;
        dist[n] = d;
        prev[n] = at;
        open.push(n, d + detHypot(goal.x - b.x, goal.y - b.y));
      }
    }
    if (dist[to] === Infinity) return null;
    const path: number[] = [];
    for (let p = to; p !== -1; p = prev[p] as number) path.push(p);
    return path.reverse();
  }

  /** Closest point that is allowed, or -1. */
  closestPoint(x: number, y: number, allowed: (point: number) => boolean = () => true): number {
    let best = -1;
    let bestD = Infinity;
    this.points.forEach((p, i) => {
      const d = detHypot(p.x - x, p.y - y);
      if (d >= bestD || !allowed(i)) return;
      best = i;
      bestD = d;
    });
    return best;
  }
}
