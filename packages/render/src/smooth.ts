import { WHITE } from "@takten/math";

import type { MeshData } from "./mesh";

/** Corners sharper than this (as 1 + cosine between their normals) keep their place; the rim ends there. */
const SHARPEST = 0.25;
/** Numbers per rim corner: the edge into it, the edge out of it, twice the area of the triangles behind them. */
const STRIDE = 6;

/** Gives vertices with equal positions the same number. */
function weld(positions: Float32Array): Uint32Array {
  const count = positions.length / 2;
  const ids = new Uint32Array(count);
  const size = 2 ** Math.ceil(Math.log2(2 * count + 1));
  const table = new Int32Array(size).fill(-1);
  for (let v = 0; v < count; v++) {
    const x = positions[2 * v] as number;
    const y = positions[2 * v + 1] as number;
    let slot = (Math.imul(x * 8191, 0x9e3779b1) ^ Math.imul(y * 8191, 0x85ebca6b)) & (size - 1);
    for (;;) {
      const other = table[slot] as number;
      if (other < 0) {
        table[slot] = v;
        ids[v] = v;
        break;
      }
      if (positions[2 * other] === x && positions[2 * other + 1] === y) {
        ids[v] = other;
        break;
      }
      slot = (slot + 1) & (size - 1);
    }
  }
  return ids;
}

/**
 * A mesh whose outline fades out over one pixel, which makes its edges smooth without MSAA. The rim is made of
 * triangles, so it needs no shader of its own.
 *
 * Triangles belong together where their corners have the same position; every edge with a triangle on only one
 * side gets a rim.
 */
export class SmoothMesh {
  /** Maximum rim offset in pixels. The sum of the two unit normals has length sqrt(2 * spread). */
  static readonly maxOutset = 1 / Math.sqrt(2 * SHARPEST);

  /** The same object all the time; `resize` writes into its `positions`. */
  readonly data: MeshData;
  private readonly base: Float32Array;
  /** Per vertex: its rim corner and the way it moves from there. -1 is inwards, 1 outwards, 0 stays. */
  private readonly corners: Uint32Array;
  private readonly sides: Int8Array;
  private readonly rim: Float32Array;

  constructor(mesh: MeshData) {
    const { positions, indices } = mesh;
    const weldedIds = weld(positions);
    const x = (v: number) => positions[2 * v] as number;
    const y = (v: number) => positions[2 * v + 1] as number;

    // Triangles with equal winding; half-edge h runs from corner h to the next corner of its triangle.
    const tips: number[] = [];
    const areas: number[] = [];
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i] as number;
      const b = indices[i + 1] as number;
      const c = indices[i + 2] as number;
      const area = (x(b) - x(a)) * (y(c) - y(a)) - (x(c) - x(a)) * (y(b) - y(a));
      if (area === 0) continue;
      if (area > 0) tips.push(a, b, c);
      else tips.push(a, c, b);
      areas.push(Math.abs(area));
    }
    const tip = (h: number) => tips[h] as number;
    const welded = (h: number) => weldedIds[tip(h)] as number;
    const next = (h: number) => (h % 3 === 2 ? h - 2 : h + 1);
    const previous = (h: number) => (h % 3 === 0 ? h + 2 : h - 1);
    const count = positions.length / 2;
    const edges = new Map<number, number>();
    for (let h = 0; h < tips.length; h++) edges.set(welded(h) * count + welded(next(h)), h);
    const twin = (h: number) => edges.get(welded(next(h)) * count + welded(h));

    // One rim corner where every outer edge starts. The triangles around that point move with it.
    const cornerOf = new Int32Array(tips.length).fill(-1);
    const startOf = new Map<number, number>();
    const endOf = new Map<number, number>();
    const rim: number[] = [];
    for (let out = 0; out < tips.length; out++) {
      if (twin(out) !== undefined) continue;
      const corner = rim.length / STRIDE;
      let h = out;
      let into = previous(h);
      for (let turns = 0; turns < tips.length; turns++) {
        cornerOf[h] = corner;
        into = previous(h);
        const across = twin(into);
        if (across === undefined) break;
        h = across;
      }
      startOf.set(out, corner);
      endOf.set(into, corner);
      const [p, a, b] = [tip(into), tip(out), tip(next(out))];
      rim.push(x(a) - x(p), y(a) - y(p), x(b) - x(a), y(b) - y(a));
      rim.push(areas[Math.floor(into / 3)] as number, areas[Math.floor(out / 3)] as number);
    }

    const sources: number[] = [];
    const corners: number[] = [];
    const sides: number[] = [];
    const known = new Map<number, number>();
    const vertex = (source: number, corner: number, side: -1 | 1): number => {
      const key = (source * (tips.length + 1) + corner + 1) * 2 + (side < 0 ? 0 : 1);
      let index = known.get(key);
      if (index === undefined) {
        index = sources.length;
        known.set(key, index);
        sources.push(source);
        corners.push(Math.max(corner, 0));
        sides.push(corner < 0 ? 0 : side);
      }
      return index;
    };
    const inner = (h: number) => vertex(tip(h), cornerOf[h] as number, -1);
    const triangles: number[] = [];
    for (let h = 0; h < tips.length; h += 3) {
      triangles.push(inner(h), inner(h + 1), inner(h + 2));
      // The rim follows its triangle, so that what the mesh draws later still covers it.
      for (let k = h; k < h + 3; k++) {
        const start = startOf.get(k);
        const end = endOf.get(k);
        if (start === undefined || end === undefined) continue;
        const [a, b] = [inner(k), inner(next(k))];
        const [c, d] = [vertex(tip(next(k)), end, 1), vertex(tip(k), start, 1)];
        triangles.push(a, b, c, a, c, d);
      }
    }

    this.corners = new Uint32Array(corners);
    this.sides = new Int8Array(sides);
    this.rim = new Float32Array(rim);
    this.base = new Float32Array(sources.flatMap((v) => [x(v), y(v)]));
    this.data = {
      positions: this.base.slice(),
      uvs: new Float32Array(
        sources.flatMap((v) => [mesh.uvs[2 * v] ?? 0, mesh.uvs[2 * v + 1] ?? 0]),
      ),
      indices: new Uint32Array(triangles),
      color: mesh.color,
      colors: new Uint32Array(
        sources.map((v, i) => {
          const color = mesh.colors?.[v] ?? WHITE;
          return sides[i] === 1 ? (color & 0xffffff00) >>> 0 : color;
        }),
      ),
    };
  }

  /** Makes the rim one pixel wide where one local unit is `scaleX` by `scaleY` pixels large. */
  resize(scaleX: number, scaleY: number): void {
    const { rim, base, corners, sides } = this;
    const { positions } = this.data;
    const offsets = new Float32Array((rim.length / STRIDE) * 3);
    for (let i = 0, o = 0; i < rim.length; i += STRIDE, o += 3) {
      const ax = (rim[i] as number) * scaleX;
      const ay = (rim[i + 1] as number) * scaleY;
      const bx = (rim[i + 2] as number) * scaleX;
      const by = (rim[i + 3] as number) * scaleY;
      const a = Math.hypot(ax, ay);
      const b = Math.hypot(bx, by);
      const spread = 1 + (ax * bx + ay * by) / (a * b);
      if (spread < SHARPEST) continue;
      offsets[o] = (ay / a + by / b) / (2 * spread * scaleX);
      offsets[o + 1] = -(ax / a + bx / b) / (2 * spread * scaleY);
      // Where the shape is thinner than a pixel, both of its sides move to its middle and no further.
      const heights =
        scaleX * scaleY * Math.min((rim[i + 4] as number) / a, (rim[i + 5] as number) / b);
      offsets[o + 2] = Math.min(1, heights);
    }
    for (let v = 0; v < sides.length; v++) {
      const side = sides[v] as number;
      if (side === 0) continue;
      const o = (corners[v] as number) * 3;
      const move = side < 0 ? -(offsets[o + 2] as number) : 1;
      positions[2 * v] = (base[2 * v] as number) + (offsets[o] as number) * move;
      positions[2 * v + 1] = (base[2 * v + 1] as number) + (offsets[o + 1] as number) * move;
    }
  }
}
