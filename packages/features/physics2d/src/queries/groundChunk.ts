import type { EntityId } from "@takten/ecs";
import { detCos, detSin, xxHash32Words } from "@takten/math";

import { Collider2D, ShapeKind } from "../components";
import type { Frame2D } from "../hierarchy";
import type { StaticShape2D } from "../staticGround";
import { Grid } from "./broadphase";
import { emptyBounds, type Bounds } from "./groundChanges";
import { Hulls, partCount, type ShapeSource } from "./hulls";

const MAX_HULLS = 0xffff;
const DEFAULTS = Collider2D.schema;

const scratch = new Hulls(1);
let floats = new Float64Array(1024);

function fillSource(shape: StaticShape2D): ShapeSource {
  return {
    shape: shape.shape,
    radius: shape.radius ?? 0,
    halfWidth: shape.halfWidth ?? 0,
    halfHeight: shape.halfHeight ?? 0,
    vertexCount: shape.vertexCount ?? 0,
    vertices: shape.vertices ?? [],
    base: 0,
    offsetX: shape.offsetX ?? 0,
    offsetY: shape.offsetY ?? 0,
  };
}

/** A `StaticShape2D` with nothing left out. */
export interface GroundShape {
  readonly shape: StaticShape2D;
  readonly source: ShapeSource;
  readonly layer: number;
  readonly mask: number;
  readonly friction: number;
  readonly restitution: number;
  readonly isSensor: boolean;
  readonly oneWay: boolean;
  readonly oneWayMargin: number;
  readonly upX: number;
  readonly upY: number;
  readonly velocityX: number;
  readonly velocityY: number;
  readonly tag: number;
}

function complete(shape: StaticShape2D): GroundShape {
  return {
    shape,
    source: fillSource(shape),
    layer: (shape.layer ?? DEFAULTS.layer.defaultValue) >>> 0,
    mask: (shape.mask ?? DEFAULTS.mask.defaultValue) >>> 0,
    friction: shape.friction ?? DEFAULTS.friction.defaultValue,
    restitution: shape.restitution ?? DEFAULTS.restitution.defaultValue,
    isSensor: shape.isSensor ?? false,
    oneWay: shape.oneWay ?? false,
    oneWayMargin: shape.oneWayMargin ?? 0,
    upX: shape.upX ?? 0,
    upY: shape.upY ?? -1,
    velocityX: shape.velocityX ?? 0,
    velocityY: shape.velocityY ?? 0,
    tag: shape.tag ?? 0,
  };
}

/** Of everything that a source can say about a chunk, never 0. */
function hashOf(shapes: readonly GroundShape[]): number {
  let n = 0;
  for (const s of shapes) {
    const { base, offsetX, offsetY, radius, halfWidth, halfHeight, vertices } = s.source;
    const points = s.source.shape >= ShapeKind.Polygon ? 2 * s.source.vertexCount : 0;
    if (n + 16 + points > floats.length) {
      const grown = new Float64Array(2 * (floats.length + points));
      grown.set(floats);
      floats = grown;
    }
    floats[n++] = s.source.shape + 8 * s.source.vertexCount;
    floats[n++] = +s.isSensor + 2 * +s.oneWay + 4 * s.tag;
    floats[n++] = radius;
    floats[n++] = halfWidth;
    floats[n++] = halfHeight;
    floats[n++] = offsetX;
    floats[n++] = offsetY;
    floats[n++] = s.layer;
    floats[n++] = s.mask;
    floats[n++] = s.friction;
    floats[n++] = s.restitution;
    floats[n++] = s.oneWayMargin;
    floats[n++] = s.velocityX;
    floats[n++] = s.velocityY;
    if (s.oneWay) {
      floats[n++] = s.upX;
      floats[n++] = s.upY;
    }
    for (let k = 0; k < points; k++) floats[n++] = vertices[base + k]!;
  }
  return xxHash32Words(new Uint32Array(floats.buffer, 0, 2 * n)) || 1;
}

/** The hulls of a chunk in world space, as `Colliders` has those of entities. */
interface ChunkHulls {
  readonly hulls: Hulls;
  readonly grid: Grid;
  /** Per hull the index of its shape. */
  readonly shapeOf: Uint16Array;
}

/** A loaded chunk with its owner at one place. Never changes: another one takes its place. */
export class GroundChunk {
  readonly hash: number;
  readonly bounds: Readonly<Bounds>;
  readonly hasSensors: boolean;
  /** Per shape, and the number of all at the end. */
  readonly firstHull: Uint32Array;
  private built: ChunkHulls | null = null;

  constructor(
    readonly owner: EntityId,
    readonly cx: number,
    readonly cy: number,
    /** Where the owner was. */
    readonly place: Readonly<Frame2D>,
    readonly shapes: readonly GroundShape[],
    hash: number,
  ) {
    this.hash = hash;
    this.hasSensors = shapes.some((s) => s.isSensor);
    this.firstHull = new Uint32Array(shapes.length + 1);
    const bounds = emptyBounds();
    let hulls = 0;
    shapes.forEach((s, index) => {
      this.firstHull[index] = hulls;
      const parts = partCount(s.source.shape, s.source.vertexCount);
      this.check(s, index);
      for (let part = 0; part < parts; part++) {
        this.setHull(scratch, 0, index, part);
        const box = [scratch.minX[0]!, scratch.minY[0]!, scratch.maxX[0]!, scratch.maxY[0]!];
        // Backends calculate with 32 bits.
        if (!box.every((n) => Number.isFinite(Math.fround(n)))) {
          throw new Error(`${this.name}, shape ${index}: it is too large or too far away`);
        }
        bounds.minX = Math.min(bounds.minX, scratch.minX[0]!);
        bounds.minY = Math.min(bounds.minY, scratch.minY[0]!);
        bounds.maxX = Math.max(bounds.maxX, scratch.maxX[0]!);
        bounds.maxY = Math.max(bounds.maxY, scratch.maxY[0]!);
      }
      hulls += parts;
    });
    if (hulls > MAX_HULLS) {
      throw new Error(
        `${this.name}: ${hulls} shapes, at most ${MAX_HULLS} are possible; every edge of a chain counts as one`,
      );
    }
    this.firstHull[shapes.length] = hulls;
    this.bounds = bounds;
  }

  static of(
    owner: EntityId,
    cx: number,
    cy: number,
    place: Readonly<Frame2D>,
    shapes: readonly StaticShape2D[],
  ): GroundChunk {
    const all = shapes.map(complete);
    return new GroundChunk(owner, cx, cy, place, all, hashOf(all));
  }

  movedTo(place: Readonly<Frame2D>): GroundChunk {
    return new GroundChunk(this.owner, this.cx, this.cy, place, this.shapes, this.hash);
  }

  /** Where queries look. The last hull is spare. */
  get hulls(): ChunkHulls {
    return (this.built ??= this.build());
  }

  private get name(): string {
    return `[physics2d] static ground of entity ${this.owner}, chunk ${this.cx}, ${this.cy}`;
  }

  private build(): ChunkHulls {
    const count = this.firstHull[this.shapes.length]!;
    const hulls = new Hulls(count + 1);
    const shapeOf = new Uint16Array(count);
    this.shapes.forEach((_, index) => {
      const first = this.firstHull[index]!;
      for (let i = first; i < this.firstHull[index + 1]!; i++) {
        this.setHull(hulls, i, index, i - first);
        shapeOf[i] = index;
      }
    });
    const grid = new Grid(hulls);
    grid.build(count, 0);
    return { hulls, grid, shapeOf };
  }

  private setHull(hulls: Hulls, i: number, index: number, part: number): void {
    const { x, y, rotation } = this.place;
    try {
      hulls.set(i, this.shapes[index]!.source, x, y, rotation, this.owner, part);
    } catch (cause) {
      throw new Error(`${this.name}, shape ${index}: ${(cause as Error).message}`, { cause });
    }
    const { oneWay, upX, upY } = this.shapes[index]!;
    if (!oneWay) return;
    const [c, s] = [detCos(rotation), detSin(rotation)];
    hulls.upX[i] = c * upX - s * upY;
    hulls.upY[i] = s * upX + c * upY;
  }

  private check(s: GroundShape, index: number): void {
    const numbers = [s.friction, s.restitution, s.oneWayMargin, s.velocityX, s.velocityY];
    if (!numbers.every((n) => Number.isFinite(Math.fround(n)))) {
      throw new Error(
        `${this.name}, shape ${index}: friction, restitution, oneWayMargin or velocity is not finite`,
      );
    }
    if (s.friction < 0 || s.restitution < 0) {
      throw new Error(`${this.name}, shape ${index}: friction or restitution is negative`);
    }
    if (s.oneWay && !(Math.abs(s.upX * s.upX + s.upY * s.upY - 1) < 1e-6)) {
      throw new Error(`${this.name}, shape ${index}: upX, upY is no unit vector`);
    }
    if (!Number.isInteger(s.tag) || s.tag < 0 || s.tag > 255) {
      throw new Error(`${this.name}, shape ${index}: tag must be 0 to 255, got ${s.tag}`);
    }
  }
}
