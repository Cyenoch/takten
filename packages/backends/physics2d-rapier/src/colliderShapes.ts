import type { EntityId, World } from "@takten/ecs";
import { detAtan2 } from "@takten/math";
import { Collider2D, ShapeKind, type Frame2D } from "@takten/physics2d";
import { Hulls, STRIDE, partCount, type Colliders } from "@takten/physics2d/queries";

import { OPEN_SIDE_COS } from "./geometry";
import type { Outline } from "./blocks";
import type { HullAt } from "./covers";
import type { Rapier, Raw } from "./rapier";

export interface PlacedShape {
  readonly shape: Raw<"RawShape">;
  readonly x: number;
  readonly y: number;
  readonly angle: number;
}

/** A line that is solid on the right of each piece in screen coordinates, and whose joints are part of one surface. */
const ORIENTED = 1;

/** Makes the shapes of Rapier from those of the contract. */
export class ColliderShapes {
  private readonly hulls = new Hulls(8);
  private readonly c;

  constructor(
    world: World,
    private readonly colliders: Colliders,
    private readonly rapier: Rapier,
  ) {
    this.c = world.readColumns(Collider2D);
  }

  /** Throws for an invalid shape. `at` is relative to the body, or in the world for a static collider. */
  bounds(slot: number, entity: EntityId, at: Readonly<Frame2D>) {
    const { hulls } = this;
    const parts = this.build(slot, entity, at);
    let [minX, minY, maxX, maxY, radius] = [Infinity, Infinity, -Infinity, -Infinity, 0];
    for (let i = 0; i < parts; i++) {
      minX = Math.min(minX, hulls.minX[i]!);
      minY = Math.min(minY, hulls.minY[i]!);
      maxX = Math.max(maxX, hulls.maxX[i]!);
      maxY = Math.max(maxY, hulls.maxY[i]!);
      for (let k = i * STRIDE; k < i * STRIDE + hulls.count[i]!; k++) {
        const [x, y] = [hulls.x[k]!, hulls.y[k]!];
        radius = Math.max(radius, Math.sqrt(x * x + y * y) + hulls.radius[i]!);
      }
    }
    return { minX, minY, maxX, maxY, /** Of the farthest point from the origin. */ radius };
  }

  /** Half the width of a collider where it is thinnest. */
  thickness(slot: number, entity: EntityId, at: Readonly<Frame2D>): number {
    const { hulls } = this;
    this.build(slot, entity, at);
    const count = hulls.count[0]!;
    if (count < 3) return hulls.radius[0]!;
    let least = Infinity;
    for (let side = 0; side < count; side++) {
      let depth = 0;
      for (let k = 0; k < count; k++) {
        const [dx, dy] = [hulls.x[side]! - hulls.x[k]!, hulls.y[side]! - hulls.y[k]!];
        depth = Math.max(depth, dx * hulls.nx[side]! + dy * hulls.ny[side]!);
      }
      least = Math.min(least, depth / 2);
    }
    return least + hulls.radius[0]!;
  }

  /** Of a box or polygon, clockwise on the screen. */
  cornersOf(slot: number, entity: EntityId, at: Readonly<Frame2D>): number[] | undefined {
    const kind = this.c.shape[slot];
    if (kind !== ShapeKind.Box && kind !== ShapeKind.Polygon) return undefined;
    this.build(slot, entity, at);
    return Array.from(
      { length: 2 * this.hulls.count[0]! },
      (_, i) => (i % 2 === 0 ? this.hulls.x : this.hulls.y)[i >> 1]!,
    );
  }

  private build(slot: number, entity: EntityId, at: Readonly<Frame2D>): number {
    const source = this.colliders.shapeAt(slot);
    const parts = partCount(source.shape, source.vertexCount);
    for (let i = 0; i < parts; i++) this.hulls.set(i, source, at.x, at.y, at.rotation, entity, i);
    return parts;
  }

  /**
   * Segments share a corner only where the surface is flat or turns away from the open side. Rapier lets a segment push
   * along the mean normal of its corners, over its whole length: in front of a wall a body would stop at the other end.
   */
  outline({ segments }: Outline): PlacedShape {
    const count = segments.length / 4;
    const name = (at: number) => `${segments[at]},${segments[at + 1]}`;
    const ending = new Map<string, number[]>();
    for (let i = 0; i < count; i++) {
      const key = name(4 * i + 2);
      ending.set(key, [...(ending.get(key) ?? []), i]);
    }
    const turn = (from: number, to: number) => {
      const x = (i: number) => segments[4 * i + 2]! - segments[4 * i]!;
      const y = (i: number) => segments[4 * i + 3]! - segments[4 * i + 1]!;
      return x(from) * y(to) - y(from) * x(to);
    };
    const edges = new Uint32Array(2 * count);
    for (let i = 0; i < count; i++) {
      const before = ending.get(name(4 * i))?.find((other) => turn(other, i) >= 0);
      edges[2 * i] = before === undefined ? 2 * i : 2 * before + 1;
      edges[2 * i + 1] = 2 * i + 1;
    }
    const shape = this.rapier.raw.RawShape.polyline(segments, edges, ORIENTED);
    return { shape, x: 0, y: 0, angle: 0 };
  }

  /** Undefined if nothing of it is solid: a one-way collider without a side that is up. */
  solid(slot: number, entity: EntityId, at: Readonly<Frame2D>): PlacedShape | undefined {
    const { c, hulls } = this;
    const { RawShape } = this.rapier.raw;
    const parts = this.build(slot, entity, at);
    const kind = c.shape[slot]!;
    if (kind >= ShapeKind.Chain || (c.oneWay[slot] === 1 && hulls.count[0]! > 2)) {
      const segments: number[] = [];
      for (let i = 0; i < parts; i++) this.sides(i, c.oneWay[slot] === 1, segments);
      return segments.length === 0
        ? undefined
        : this.outline({ segments: Float32Array.from(segments), version: 0 });
    }
    const points = (n: number) =>
      Float32Array.from({ length: 2 * n }, (_, i) => (i % 2 === 0 ? hulls.x : hulls.y)[i >> 1]!);
    if (hulls.count[0]! < 3) return this.round({ hulls, index: 0 });
    if (kind === ShapeKind.Box) {
      const x = (hulls.x[0]! + hulls.x[2]!) / 2;
      const y = (hulls.y[0]! + hulls.y[2]!) / 2;
      return {
        shape: RawShape.cuboid(c.halfWidth[slot]!, c.halfHeight[slot]!),
        x,
        y,
        angle: at.rotation,
      };
    }
    const shape = RawShape.convexHull(points(hulls.count[0]!));
    if (!shape) throw new Error(`[physics2d-rapier] the polygon of entity ${entity} is too flat`);
    return { shape, x: 0, y: 0, angle: 0 };
  }

  /** A circle, a capsule or a segment. */
  round({ hulls, index }: HullAt): PlacedShape {
    const { RawShape, RawVector } = this.rapier.raw;
    const at = index * STRIDE;
    const radius = hulls.radius[index]!;
    const [x0, y0] = [hulls.x[at]!, hulls.y[at]!];
    if (hulls.count[index] === 1) return { shape: RawShape.ball(radius), x: x0, y: y0, angle: 0 };
    const [x1, y1] = [hulls.x[at + 1]!, hulls.y[at + 1]!];
    const [ex, ey] = [x1 - x0, y1 - y0];
    const half = Math.sqrt(ex * ex + ey * ey) / 2;
    const place = { x: (x0 + x1) / 2, y: (y0 + y1) / 2, angle: detAtan2(-ex, ey) };
    if (radius > 0) return { shape: RawShape.capsule(half, radius), ...place };
    const [from, to] = [new RawVector(0, -half), new RawVector(0, half)];
    const shape = RawShape.segment(from, to);
    from.free();
    to.free();
    return { shape, ...place };
  }

  private sides(hull: number, onlyUp: boolean, out: number[]): void {
    const { hulls } = this;
    const count = hulls.isEdge[hull] === 1 ? 1 : hulls.count[hull]!;
    for (let k = 0; k < count; k++) {
      const from = hull * STRIDE + k;
      const to = hull * STRIDE + ((k + 1) % hulls.count[hull]!);
      const up = hulls.nx[from]! * hulls.upX[hull]! + hulls.ny[from]! * hulls.upY[hull]!;
      if (onlyUp && up < OPEN_SIDE_COS) continue;
      out.push(hulls.x[from]!, hulls.y[from]!, hulls.x[to]!, hulls.y[to]!);
    }
  }
}
