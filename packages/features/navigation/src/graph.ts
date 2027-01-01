import { detHypot } from "@takten/math";

import { OpenList } from "./openList";

const unitWeight = () => 1;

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
  private readonly goals: Uint8Array;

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
    this.goals = new Uint8Array(points.length);
  }

  /**
   * Points of the cheapest path with both ends, or null. A step costs its length times the weight of the point it
   * leads to: at least 1, or Infinity for a closed one.
   */
  findPath(
    from: number,
    to: number,
    weightOf: (point: number) => number = unitWeight,
  ): number[] | null {
    const { points } = this;
    if (points[to] === undefined || points[from] === undefined) {
      throw new Error(
        `[navigation] no graph path from ${from} to ${to}: there are ${points.length} points`,
      );
    }
    return this.search(from, to, weightOf);
  }

  /**
   * Cheapest path to any listed point, including both ends, or null if none can be reached.
   * The start wins if listed. Otherwise the lowest point index breaks ties.
   * Entry weights follow findPath and must stay constant during this search.
   */
  findPathToAny(
    from: number,
    goals: readonly number[],
    weightOf: (point: number) => number = unitWeight,
  ): number[] | null {
    const { points } = this;
    if (points[from] === undefined) {
      throw new Error(
        `[navigation] invalid graph start ${from}: there are ${points.length} points`,
      );
    }
    if (goals.length === 0) return null;
    // Preserve the fixed-goal A* route even when several tasks share a station.
    const first = goals[0] as number;
    let other = 1;
    while (other < goals.length && goals[other] === first) other++;
    if (other === goals.length) return this.findPath(from, first, weightOf);

    this.goals.fill(0);
    for (const point of goals) {
      if (points[point] === undefined) {
        throw new Error(
          `[navigation] invalid graph goal ${point}: there are ${points.length} points`,
        );
      }
      this.goals[point] = 1;
    }
    if (this.goals[from]) return [from];
    return this.search(from, this.goals, weightOf);
  }

  private search(
    from: number,
    target: number | Uint8Array,
    weightOf: (point: number) => number,
  ): number[] | null {
    const { dist, next, open, points, prev } = this;
    const goal = typeof target === "number" ? points[target] : undefined;
    dist.fill(Infinity);
    open.reset(points.length, dist);
    dist[from] = 0;
    prev[from] = -1;
    open.push(from, 0);
    let end = -1;
    while (open.size > 0) {
      const at = open.pop();
      const cost = dist[at] as number;
      if (at === target) {
        end = at;
        break;
      }
      if (typeof target !== "number") {
        // A zero-length edge can expose a lower-index goal at the same cost.
        if (end >= 0 && cost > (dist[end] as number)) break;
        if (target[at] && (end < 0 || at < end)) end = at;
      }
      const a = points[at] as (typeof points)[number];
      for (const n of next[at] as number[]) {
        // A nonnegative step cannot improve a point already reached at this cost or less.
        const previous = dist[n] as number;
        if (previous <= cost) continue;
        const b = points[n] as (typeof points)[number];
        const weight = weightOf(n);
        if (!(weight >= 1)) {
          throw new Error(`[navigation] graph point ${n}: weight must be >= 1, got ${weight}`);
        }
        if (weight === Infinity) continue;
        const d = cost + weight * detHypot(b.x - a.x, b.y - a.y);
        if (!(d < previous)) continue;
        dist[n] = d;
        prev[n] = at;
        open.push(n, goal ? d + detHypot(goal.x - b.x, goal.y - b.y) : d);
      }
    }
    if (end < 0) return null;
    const path: number[] = [];
    for (let p = end; p !== -1; p = prev[p] as number) path.push(p);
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
