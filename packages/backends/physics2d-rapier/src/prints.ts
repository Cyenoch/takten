import type { World } from "@takten/ecs";
import { xxHash32Words } from "@takten/math";
import { Collider2D, ShapeKind } from "@takten/physics2d";

const FLOATS = 11;
const INTS = 4;
const VERTICES = Collider2D.schema.vertices.length;

const words = new Uint32Array(2 * FLOATS + INTS + VERTICES);
const floats = new Float64Array(words.buffer, 0, FLOATS);
const ints = words.subarray(2 * FLOATS, 2 * FLOATS + INTS);
const vertices = new Float32Array(words.buffer, 4 * (2 * FLOATS + INTS), VERTICES);

/** Fingerprints of everything about a collider and its place, remembered as long as nothing changes. */
export class Prints {
  private readonly c;
  private readonly floats: Float64Array;
  private readonly ints: Uint32Array;
  private readonly vertices: Float32Array;
  private readonly prints: Uint32Array;

  constructor(world: World) {
    const n = world.maxEntities + 1;
    this.c = world.readColumns(Collider2D);
    this.floats = new Float64Array(n * FLOATS);
    this.ints = new Uint32Array(n * INTS);
    this.vertices = new Float32Array(n * VERTICES);
    this.prints = new Uint32Array(n);
  }

  /** Never 0. */
  of(slot: number, x: number, y: number, rotation: number): number {
    const { c } = this;
    // Adding 0 makes -0 the same as 0, as the comparison below does.
    floats[0] = x + 0;
    floats[1] = y + 0;
    floats[2] = rotation + 0;
    floats[3] = c.radius[slot]! + 0;
    floats[4] = c.halfWidth[slot]! + 0;
    floats[5] = c.halfHeight[slot]! + 0;
    floats[6] = c.offsetX[slot]! + 0;
    floats[7] = c.offsetY[slot]! + 0;
    floats[8] = c.friction[slot]! + 0;
    floats[9] = c.restitution[slot]! + 0;
    floats[10] = c.density[slot]! + 0;
    ints[0] = c.layer[slot]!;
    ints[1] = c.mask[slot]!;
    ints[2] = c.isSensor[slot]! | (c.oneWay[slot]! << 1);
    ints[3] = c.shape[slot]! | (c.vertexCount[slot]! << 8);
    const hasVertices = c.shape[slot]! >= ShapeKind.Polygon;
    for (let k = 0; k < VERTICES; k++)
      vertices[k] = hasVertices ? c.vertices[slot * VERTICES + k]! + 0 : 0;
    if (this.isKnown(slot)) return this.prints[slot]!;
    this.floats.set(floats, slot * FLOATS);
    this.ints.set(ints, slot * INTS);
    this.vertices.set(vertices, slot * VERTICES);
    return (this.prints[slot] = xxHash32Words(words) || 1);
  }

  private isKnown(slot: number): boolean {
    if (this.prints[slot] === 0) return false;
    for (let k = 0; k < FLOATS; k++) if (this.floats[slot * FLOATS + k] !== floats[k]) return false;
    for (let k = 0; k < INTS; k++) if (this.ints[slot * INTS + k] !== ints[k]) return false;
    if (ints[3]! % 256 < ShapeKind.Polygon) return true;
    for (let k = 0; k < VERTICES; k++)
      if (this.vertices[slot * VERTICES + k] !== vertices[k]) return false;
    return true;
  }
}
