import type { EntityId, Query, World } from "@takten/ecs";
import { detCos, detSin, mat2d, type Vec2 } from "@takten/math";
import { GlobalTransform2D } from "@takten/transform";

import { AREA_BLOCKED, MAX_AREAS } from "./areas";
import { NavLink, NavObstacle } from "./components";

export interface LinkEnds {
  readonly entity: EntityId;
  readonly startX: number;
  readonly startY: number;
  readonly startFloor: number;
  readonly endX: number;
  readonly endY: number;
  readonly endFloor: number;
  readonly bidirectional: boolean;
  readonly layers: number;
  readonly enterCost: number;
  readonly travelCost: number;
  readonly snap: number;
}

export interface PlacedLink {
  readonly from: number;
  readonly to: number;
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly cost: number;
  readonly link: Pick<LinkEnds, "entity" | "layers">;
}

/** True when two baked links connect the same endpoints with the same cost and source link metadata. */
export function sameLink(a: PlacedLink, b: PlacedLink | undefined): boolean {
  return (
    b !== undefined &&
    a.from === b.from &&
    a.to === b.to &&
    a.cost === b.cost &&
    a.link.entity === b.link.entity &&
    a.link.layers === b.link.layers &&
    a.fromX === b.fromX &&
    a.fromY === b.fromY &&
    a.toX === b.toX &&
    a.toY === b.toY
  );
}

/** A world outline in which all ground becomes this area. */
export interface Carved {
  readonly area: number;
  readonly floor: number;
  readonly outline: readonly number[];
}

/** Enough for a circle to look round to agents. */
const CIRCLE_POINTS = 12;

/** A regular polygon around a circle, as x and y in turn: by default the one that round obstacles cut out of the map. */
export function circleOutline(
  x: number,
  y: number,
  radius: number,
  points: number = CIRCLE_POINTS,
): number[] {
  const r = radius / detCos(Math.PI / points);
  const out: number[] = [];
  for (let i = 0; i < points; i++) {
    const angle = ((2 * i + 1) * Math.PI) / points;
    out.push(x + r * detCos(angle), y + r * detSin(angle));
  }
  return out;
}

/** Links and obstacles as the map sees them, read from the entities on every refresh. */
export class NavSurroundings {
  /** Enabled links in world coordinates, by entity id. */
  links: LinkEnds[] = [];
  /** What obstacles make of the map: first the areas in ascending order, then what is blocked, each by entity id. */
  carved: Carved[] = [];
  private readonly linkQuery: Query<readonly [typeof NavLink]>;
  private readonly obstacleQuery: Query<readonly [typeof NavObstacle]>;
  private readonly ids: EntityId[] = [];

  constructor(private readonly world: World) {
    this.linkQuery = world.query(NavLink);
    this.obstacleQuery = world.query(NavObstacle);
  }

  /** Reads them again and writes all values to `out`, so a backend can tell whether anything changed. */
  collect(out: number[]): void {
    this.links = this.sorted(this.linkQuery).map((e) => this.readLink(e));
    this.links = this.links.filter((l) => l.layers !== 0);
    for (const l of this.links) {
      out.push(
        l.entity,
        l.startX,
        l.startY,
        l.startFloor,
        l.endX,
        l.endY,
        l.endFloor,
        l.bidirectional ? 1 : 0,
      );
      out.push(l.layers, l.enterCost, l.travelCost, l.snap);
    }
    this.carved = [];
    for (const e of this.sorted(this.obstacleQuery)) {
      if (!this.world.getField(e, NavObstacle, "carve")) continue;
      const outline = this.outline(e);
      if (outline.length === 0) continue;
      const area = this.world.getField(e, NavObstacle, "area");
      if (area >= MAX_AREAS) {
        throw new Error(
          `[navigation] NavObstacle on entity ${e}: area is ${area}, but the last one is ${MAX_AREAS - 1}`,
        );
      }
      this.carved.push({ area, outline, floor: this.world.getField(e, NavObstacle, "floor") });
    }
    const rank = ({ area }: Carved) => (area === AREA_BLOCKED ? MAX_AREAS : area);
    this.carved.sort((a, b) => rank(a) - rank(b));
    for (const { area, floor, outline } of this.carved) {
      out.push(area, floor, outline.length);
      for (const v of outline) out.push(v);
    }
  }

  /** World outline of an obstacle. */
  outline(e: EntityId): number[] {
    const { world } = this;
    return world.read(e, NavObstacle, (o) => {
      if (o.pointCount === 0) {
        if (o.radius <= 0) return [];
        const c = this.center(e);
        return circleOutline(c.x, c.y, o.radius);
      }
      const out: number[] = [];
      for (let i = 0; i < o.pointCount; i++) {
        const p = { x: o.points.get(2 * i), y: o.points.get(2 * i + 1) };
        this.toWorld(e, p);
        out.push(p.x, p.y);
      }
      return out;
    });
  }

  /** World position of a round obstacle. */
  center(e: EntityId): Vec2 {
    const c = { x: 0, y: 0 };
    this.toWorld(e, c);
    return c;
  }

  private readLink(e: EntityId): LinkEnds {
    return this.world.read(e, NavLink, (l) => {
      const start = { x: l.startX, y: l.startY };
      const end = { x: l.endX, y: l.endY };
      this.toWorld(e, start);
      this.toWorld(e, end);
      if (!(l.enterCost >= 0 && l.travelCost >= 0)) {
        throw new Error(
          `[navigation] NavLink on entity ${e}: enterCost and travelCost must be >= 0, got ${l.enterCost} and ${l.travelCost}`,
        );
      }
      return {
        entity: e,
        startX: start.x,
        startY: start.y,
        startFloor: l.startFloor,
        endX: end.x,
        endY: end.y,
        endFloor: l.endFloor,
        bidirectional: l.bidirectional,
        layers: l.enabled ? l.layers : 0,
        enterCost: l.enterCost,
        travelCost: l.travelCost,
        snap: l.snap,
      };
    });
  }

  private toWorld(e: EntityId, p: Vec2): void {
    if (!this.world.has(e, GlobalTransform2D)) return;
    this.world.read(e, GlobalTransform2D, (m) => void mat2d.transformPoint(p, m, p.x, p.y));
  }

  /** By id: the order of a query may change when unrelated entities come and go. */
  private sorted(q: { count(): number; seek(i: number): EntityId }): EntityId[] {
    const { ids } = this;
    ids.length = 0;
    for (let i = 0, n = q.count(); i < n; i++) ids.push(q.seek(i));
    return ids.sort((a, b) => a - b);
  }
}
