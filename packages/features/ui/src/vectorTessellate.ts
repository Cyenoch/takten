import type { MeshData } from "@takten/render";

import { DEFAULT_MAX_PATH_SEGMENTS, VectorPathError, type FlattenedSubpath } from "./vectorPath";

/** Default per-chunk vertex limit fitting 16-bit index buffers cleanly. */
export const DEFAULT_VECTOR_CHUNK_VERTICES = 60000;
/** Default per-chunk index limit. */
export const DEFAULT_VECTOR_CHUNK_INDICES = 180000;

export type VectorFillRule = "nonzero" | "evenodd";

const MAX_OUTPUT_SEGMENTS = 16384;
const MAX_MESH_BYTES = 2 * 1024 * 1024;

export interface TessellateBudget {
  readonly source?: string;
  readonly maxChunkVertices?: number;
  readonly maxChunkIndices?: number;
}

interface FillRows {
  upper: Map<number, number>;
  lower: Map<number, number>;
}

class ChunkedMeshBuilder {
  private readonly chunks: MeshData[] = [];
  private readonly maxVertices: number;
  private readonly maxIndices: number;
  private pos: number[] = [];
  private idx: number[] = [];

  private bytes = 0;
  private reservedVertices = 0;
  private readonly source: string;
  constructor(budget?: TessellateBudget) {
    this.source = budget?.source ?? "Vector";
    this.maxVertices = budget?.maxChunkVertices ?? DEFAULT_VECTOR_CHUNK_VERTICES;
    this.maxIndices = budget?.maxChunkIndices ?? DEFAULT_VECTOR_CHUNK_INDICES;
    if (this.maxVertices < 3 || this.maxIndices < 3)
      throw new VectorPathError("a chunk must fit a triangle", {
        source: this.source,
        property: "chunkBudget",
        limit: 3,
      });
  }

  private flush(): void {
    if (this.idx.length === 0) return;
    const vCount = this.pos.length / 2;
    if (!this.pos.every((value) => Number.isFinite(Math.fround(value))))
      throw new VectorPathError("coordinate exceeds Float32 range", {
        source: this.source,
        property: "position",
      });
    const positions = new Float32Array(this.pos);
    const uvs = new Float32Array(vCount * 2);
    const colors = new Uint32Array(vCount);
    colors.fill(0xffffffff);
    const indices = new Uint32Array(this.idx);
    this.chunks.push({ positions, uvs, colors, indices, color: 0xffffffff });
    this.pos = [];
    this.idx = [];
    this.reservedVertices = 0;
  }

  private ensureRoom(addVertices: number, addIndices: number): void {
    this.bytes += addVertices * 20 + addIndices * 4;
    if (this.bytes > MAX_MESH_BYTES)
      throw new VectorPathError("mesh byte budget exceeded", {
        source: this.source,
        property: "bytes",
        limit: MAX_MESH_BYTES,
        actual: this.bytes,
      });
    // Reserve each primitive before sharing vertices to preserve chunk boundaries and budgets.
    if (
      this.reservedVertices > 0 &&
      (this.reservedVertices + addVertices > this.maxVertices ||
        this.idx.length + addIndices > this.maxIndices)
    ) {
      this.flush();
    }
    this.reservedVertices += addVertices;
  }

  addTriangle(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): void {
    this.ensureRoom(3, 3);
    const base = this.pos.length / 2;
    this.pos.push(ax, ay, bx, by, cx, cy);
    this.idx.push(base, base + 1, base + 2);
  }

  addQuad(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    cx: number,
    cy: number,
    dx: number,
    dy: number,
    rows?: FillRows,
  ): void {
    if (this.maxVertices < 4 || this.maxIndices < 6) {
      this.addTriangle(ax, ay, bx, by, cx, cy);
      this.addTriangle(ax, ay, cx, cy, dx, dy);
      return;
    }
    this.ensureRoom(4, 6);
    if (rows) {
      const { upper, lower } = rows;
      if (this.idx.length === 0) {
        upper.clear();
        lower.clear();
      }
      const a = this.corner(upper, ax, ay);
      const b = this.corner(upper, bx, by);
      const c = this.corner(lower, cx, cy);
      const d = this.corner(lower, dx, dy);
      this.idx.push(a, b, c, a, c, d);
      return;
    }
    const base = this.pos.length / 2;
    this.pos.push(ax, ay, bx, by, cx, cy, dx, dy);
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  private corner(row: Map<number, number>, x: number, y: number): number {
    // The final mesh stores Float32 positions, including computed intersections.
    const key = Math.fround(x);
    const found = row.get(key);
    if (found !== undefined) return found;
    const index = this.pos.length / 2;
    this.pos.push(key, y);
    row.set(key, index);
    return index;
  }

  finish(): readonly MeshData[] {
    this.flush();
    return this.chunks;
  }
}

interface Edge {
  order: number;
  atMid: number;
  x: number;
  top: number;
  bottom: number;
  rank: number;
  maxBottom: number;
  slope: number;
  winding: number;
}

function xAt(edge: Edge, y: number) {
  return edge.x + (y - edge.top) * edge.slope;
}

function compareAtMid(a: Edge, b: Edge): number {
  return a.atMid - b.atMid || a.order - b.order;
}

// A Fenwick tree over top-sorted edges. The one-based block ending at i contains
// i & -i entries and stores the greatest bottom seen so far in that block.
function addCrossings(byTop: readonly Edge[], edge: Edge, levels: Set<number>): void {
  // Exclude edges that start at or below the bottom in screen coordinates.
  let end = 0;
  let high = byTop.length;
  while (end < high) {
    const mid = (end + high) >>> 1;
    if (byTop[mid]!.top < edge.bottom) end = mid + 1;
    else high = mid;
  }
  // Visit the remaining prefix backwards, skipping blocks entirely above the edge.
  while (end > 0) {
    const other = byTop[end - 1]!;
    if (other.maxBottom <= edge.top) {
      end -= end & -end;
      continue;
    }
    end--;
    if (other.order >= edge.order || other.bottom <= edge.top || other.slope === edge.slope)
      continue;
    const lo = Math.max(edge.top, other.top);
    const hi = Math.min(edge.bottom, other.bottom);
    const cross = lo + (xAt(other, lo) - xAt(edge, lo)) / (edge.slope - other.slope);
    if (cross > lo && cross < hi) levels.add(cross);
  }
  // Publish this edge for subsequent queries in source order.
  for (let i = edge.rank; i <= byTop.length; i += i & -i) {
    const block = byTop[i - 1]!;
    block.maxBottom = Math.max(block.maxBottom, edge.bottom);
  }
}

function checkLimit(actual: number, limit: number, source: string, property: string) {
  if (!(actual <= limit))
    throw new VectorPathError("tessellation budget exceeded", { source, property, limit, actual });
}

function validatePoints(subpaths: readonly FlattenedSubpath[], source: string) {
  let segments = 0;
  for (const { points, closed } of subpaths) {
    segments += Math.max(0, points.length / 2 - (closed ? 0 : 1));
    checkLimit(segments, DEFAULT_MAX_PATH_SEGMENTS, source, "segments");
    if (points.length % 2 || !points.every(Number.isFinite))
      throw new VectorPathError("expected finite Float32 coordinate pairs", {
        source,
        property: "points",
      });
  }
}

/** Split at vertices and edge crossings. Within each band, ordered edges enclose trapezoids of constant winding. */
export function tessellateFilledPath(
  subpaths: readonly FlattenedSubpath[],
  fillRule: VectorFillRule = "nonzero",
  budget?: TessellateBudget,
): readonly MeshData[] {
  const source = budget?.source ?? "Vector";
  validatePoints(subpaths, source);
  const edges: Edge[] = [];
  for (const { points } of subpaths) {
    if (points.length < 6) continue;
    for (let i = 0, j = points.length - 2; i < points.length; j = i, i += 2) {
      const y0 = points[j + 1]!,
        y1 = points[i + 1]!;
      if (y0 === y1) continue;
      const top = Math.min(y0, y1),
        bottom = Math.max(y0, y1);
      edges.push({
        order: edges.length,
        atMid: 0,
        x: points[y0 < y1 ? j : i]!,
        top,
        bottom,
        rank: 0,
        maxBottom: -Infinity,
        slope: (points[i]! - points[j]!) / (y1 - y0),
        winding: y0 < y1 ? 1 : -1,
      });
    }
  }
  const byTop = edges.slice().sort((a, b) => a.top - b.top);
  for (let i = 0; i < byTop.length; i++) byTop[i]!.rank = i + 1;
  const parallel = edges.every((edge) => edge.slope === edges[0]!.slope);
  const levels = new Set<number>();
  // Count levels in source order so over-budget paths report the same first failing edge.
  for (const edge of edges) {
    levels.add(edge.top);
    levels.add(edge.bottom);
    if (!parallel) addCrossings(byTop, edge, levels);
    checkLimit(levels.size, MAX_OUTPUT_SEGMENTS, source, "bands");
  }
  const ys = [...levels].sort((a, b) => a - b);
  const builder = new ChunkedMeshBuilder(budget);
  const rows: FillRows = { upper: new Map(), lower: new Map() };
  const active: Edge[] = [];
  let next = 0;
  let spans = 0;
  for (let i = 1; i < ys.length; i++) {
    // Only consecutive bands can share a row of corners.
    const reuse = rows.upper;
    rows.upper = rows.lower;
    rows.lower = reuse;
    reuse.clear();
    const top = ys[i - 1]!,
      bottom = ys[i]!,
      mid = (top + bottom) / 2;
    while (next < byTop.length && byTop[next]!.top === top) active.push(byTop[next++]!);
    // Between crossings, surviving edges normally stay ordered.
    let kept = 0;
    let sorted = true;
    for (const edge of active) {
      if (edge.bottom <= top) continue;
      edge.atMid = xAt(edge, mid);
      if (kept && compareAtMid(active[kept - 1]!, edge) > 0) sorted = false;
      active[kept++] = edge;
    }
    active.length = kept;
    if (!sorted) active.sort(compareAtMid);
    let winding = 0;
    for (let j = 0; j + 1 < active.length; j++) {
      const left = active[j]!,
        right = active[j + 1]!;
      winding += left.winding;
      if ((fillRule === "evenodd" ? winding % 2 === 0 : winding === 0) || left.atMid >= right.atMid)
        continue;
      checkLimit(++spans, MAX_OUTPUT_SEGMENTS, source, "spans");
      builder.addQuad(
        xAt(left, top),
        top,
        xAt(right, top),
        top,
        xAt(right, bottom),
        bottom,
        xAt(left, bottom),
        bottom,
        rows,
      );
    }
  }
  return builder.finish();
}

function dashSubpath(
  pts: Float32Array,
  closed: boolean,
  dashLen: number,
  gapLen: number,
  dashOffset: number,
  source: string,
): number[][] {
  const period = dashLen + gapLen;

  const raw: number[] = [];
  for (let i = 0; i < pts.length; i++) raw.push(pts[i]!);
  if (closed && raw.length >= 4) {
    raw.push(raw[0]!, raw[1]!);
  }
  if (raw.length < 4) return [];

  let phase = ((dashOffset % period) + period) % period;
  const pieces: number[][] = [];
  let active: number[] | undefined;

  for (let i = 0; i + 3 < raw.length; i += 2) {
    const ax = raw[i]!;
    const ay = raw[i + 1]!;
    const bx = raw[i + 2]!;
    const by = raw[i + 3]!;
    const segLen = Math.hypot(bx - ax, by - ay);
    if (segLen <= 1e-7) continue;

    let dist = 0;
    while (dist < segLen) {
      const inDash = phase < dashLen;
      const remainInState = inDash ? dashLen - phase : period - phase;
      const step = Math.min(segLen - dist, remainInState);
      if (!(dist + step > dist))
        throw new VectorPathError("dash step below coordinate precision", {
          source,
          property: "dash",
          charIndex: i,
        });
      const t0 = dist / segLen;
      const t1 = (dist + step) / segLen;
      const x0 = ax + (bx - ax) * t0;
      const y0 = ay + (by - ay) * t0;
      const x1 = ax + (bx - ax) * t1;
      const y1 = ay + (by - ay) * t1;
      if (inDash) {
        if (!active) {
          active = [x0, y0, x1, y1];
        } else {
          active.push(x1, y1);
        }
      } else if (active) {
        pieces.push(active);
        active = undefined;
      }
      dist += step;
      phase = step === remainInState ? (inDash ? dashLen : 0) : phase + step;
      if (phase >= dashLen && active) {
        pieces.push(active);
        active = undefined;
      }
    }
  }
  if (active && active.length >= 4) pieces.push(active);
  return pieces;
}

function strokePolylineInto(
  builder: ChunkedMeshBuilder,
  pts: ArrayLike<number>,
  closed: boolean,
  halfWidth: number,
): void {
  const n = Math.floor(pts.length / 2);
  if (n < 2) return;
  const segCount = closed ? n : n - 1;
  // Fill the outside of each turn with a bevel.
  let prevNx = 0;
  let prevNy = 0;
  let hasPrev = false;
  let firstNx = 0;
  let firstNy = 0;
  let hasFirst = false;

  const addJoin = (cx: number, cy: number, nx0: number, ny0: number, nx1: number, ny1: number) => {
    const cross = nx0 * ny1 - ny0 * nx1;
    if (Math.abs(cross) <= 1e-5) return;
    if (cross < 0) {
      builder.addTriangle(
        cx,
        cy,
        cx + nx0 * halfWidth,
        cy + ny0 * halfWidth,
        cx + nx1 * halfWidth,
        cy + ny1 * halfWidth,
      );
    } else {
      builder.addTriangle(
        cx,
        cy,
        cx - nx1 * halfWidth,
        cy - ny1 * halfWidth,
        cx - nx0 * halfWidth,
        cy - ny0 * halfWidth,
      );
    }
  };

  for (let i = 0; i < segCount; i++) {
    const i0 = i * 2;
    const i1 = ((i + 1) % n) * 2;
    const ax = pts[i0]!;
    const ay = pts[i0 + 1]!;
    const bx = pts[i1]!;
    const by = pts[i1 + 1]!;
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len <= 1e-7) continue;
    const nx = -dy / len;
    const ny = dx / len;

    if (hasPrev) addJoin(ax, ay, prevNx, prevNy, nx, ny);
    else {
      firstNx = nx;
      firstNy = ny;
      hasFirst = true;
    }

    const ox = nx * halfWidth;
    const oy = ny * halfWidth;
    builder.addQuad(ax + ox, ay + oy, bx + ox, by + oy, bx - ox, by - oy, ax - ox, ay - oy);
    prevNx = nx;
    prevNy = ny;
    hasPrev = true;
  }
  if (closed && hasPrev && hasFirst) {
    addJoin(pts[0]!, pts[1]!, prevNx, prevNy, firstNx, firstNy);
  }
}

/**
 * Tessellates stroked (and optionally dashed) polylines or path contours into draw-order-preserving
 * indexed triangle chunks.
 */
export function tessellateStrokedPath(
  subpaths: readonly FlattenedSubpath[],
  strokeWidth: number,
  dash?: readonly [number, number],
  dashOffset = 0,
  budget?: TessellateBudget,
): readonly MeshData[] {
  if (!(strokeWidth > 0 && Number.isFinite(strokeWidth))) return [];
  const source = budget?.source ?? "Vector";
  validatePoints(subpaths, source);
  if (dash) {
    const period = dash[0] + dash[1];
    if (!(dash[0] > 0 && dash[1] > 0 && Number.isFinite(period) && Number.isFinite(dashOffset)))
      throw new VectorPathError("expected positive finite dash lengths and finite offset", {
        source,
        property: "dash",
      });
    // Each edge contributes at most one partial run beyond its complete periods.
    let runs = 0;
    for (const { points, closed } of subpaths) {
      for (let i = closed ? 0 : 2; i < points.length; i += 2) {
        const j = i === 0 ? points.length - 2 : i - 2;
        const length = Math.hypot(points[i]! - points[j]!, points[i + 1]! - points[j + 1]!);
        runs += Math.ceil(length / period) + 1;
      }
    }
    checkLimit(runs, MAX_OUTPUT_SEGMENTS, source, "dash");
    // A quad and at most one bevel triangle per run.
    const split = (budget?.maxChunkVertices ?? 4) < 4 || (budget?.maxChunkIndices ?? 6) < 6;
    checkLimit(runs * ((split ? 9 : 7) * 20 + 9 * 4), MAX_MESH_BYTES, source, "bytes");
  }
  const halfWidth = strokeWidth * 0.5;
  const builder = new ChunkedMeshBuilder(budget);
  for (let i = 0; i < subpaths.length; i++) {
    const sub = subpaths[i]!;
    if (dash) {
      const pieces = dashSubpath(sub.points, sub.closed, dash[0], dash[1], dashOffset, source);
      for (let p = 0; p < pieces.length; p++) {
        strokePolylineInto(builder, pieces[p]!, false, halfWidth);
      }
    } else {
      strokePolylineInto(builder, sub.points, sub.closed, halfWidth);
    }
  }
  return builder.finish();
}

export function computeMeshChunksBounds(
  chunks: readonly MeshData[],
): readonly [number, number, number, number] | undefined {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let c = 0; c < chunks.length; c++) {
    const pos = chunks[c]!.positions;
    for (let i = 0; i < pos.length; i += 2) {
      const x = pos[i]!;
      const y = pos[i + 1]!;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return Number.isFinite(minX) && maxX >= minX && maxY >= minY
    ? [minX, minY, maxX, maxY]
    : undefined;
}

export function meshChunksGeometryBytes(chunks: readonly MeshData[]): number {
  let bytes = 0;
  for (let i = 0; i < chunks.length; i++) {
    const m = chunks[i]!;
    bytes +=
      m.positions.byteLength +
      m.uvs.byteLength +
      (m.colors?.byteLength ?? 0) +
      m.indices.byteLength;
  }
  return bytes;
}
