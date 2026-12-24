import type { MeshData } from "@takten/render";
import { onCleanup, read, watch, type Reactive } from "@takten/signals";

import { bindBox, type BoxProps } from "./box";
import { createNode } from "./create";
import { drawnHeight, drawnWidth, screenRect, screenScale, writeLocalAffine } from "./geometry";
import { writeNodeRadii } from "./inspect";
import { markPaint, type UiNode } from "./node";
import {
  DEFAULT_ICON_CHORD_ERROR,
  parseAndFlattenSvgPath,
  flattenVectorCommands,
  VectorPathError,
  type CompiledVectorPath,
  type FlattenedSubpath,
} from "./vectorPath";
import {
  computeMeshChunksBounds,
  meshChunksGeometryBytes,
  tessellateFilledPath,
  tessellateStrokedPath,
  type TessellateBudget,
  type VectorFillRule,
} from "./vectorTessellate";

export type HudPath =
  | {
      readonly kind: "arc" | "sector";
      readonly cx: number;
      readonly cy: number;
      readonly outer: number;
      readonly inner: number;
      readonly start: number;
      readonly sweep: Reactive<number>;
    }
  | { readonly kind: "path"; readonly d: PathData; readonly fillRule?: VectorFillRule }
  | { readonly kind: "polyline"; readonly xy: Float32Array; readonly closed: boolean };

type PathData = string | Pick<CompiledVectorPath, "commands" | "subpaths">;
export type VectorProps = Omit<BoxProps, "color"> &
  (
    | { readonly shape: Reactive<HudPath>; readonly d?: never; readonly fillRule?: never }
    | { readonly shape?: never; readonly d: PathData; readonly fillRule?: VectorFillRule }
  ) & {
    /** RGB (`0xRRGGBB`) or ARGB (`0xAARRGGBB` when high byte is nonzero) color value. */
    readonly color: Reactive<number>;
    /** Stroke width in UI units. Optional for filled paths and annular sectors. */
    readonly strokeWidth?: Reactive<number>;
    /** `[dashLength, gapLength]` in UI units. */
    readonly dash?: readonly [number, number];
    /** Dash phase offset in UI units. */
    readonly dashOffset?: Reactive<number>;
    /** Optional diagnostic source label reported in located path/parameter errors. */
    readonly source?: string;
    /** @internal Optional chunk budget override for buffer-split tests. */
    readonly chunkBudget?: TessellateBudget;
  };

export interface VectorContent {
  kind: HudPath["kind"];
  /** Analytic arc/sector parameters (updated in instance storage with zero vertex rebuilds). */
  cx: number;
  cy: number;
  outer: number;
  inner: number;
  start: number;
  sweep: number;
  /** Packed RGB (`0xRRGGBB`) and alpha (`0..1`). */
  rgb: number;
  alpha: number;
  strokeWidth: number;
  dash: readonly [number, number] | undefined;
  dashOffset: number;
  /** Retained tessellated chunks for `"path"` and `"polyline"` shapes. */
  chunks: readonly MeshData[];
  /** Local ink extent shared with clipping, bucketing, and inspection. */
  bounds: readonly [minX: number, minY: number, maxX: number, maxY: number] | undefined;
  /** Incremented only when topology/tessellation rebuilds. */
  geometryRevision: number;
  /** Incremented on any dynamic paint/sweep/dashOffset update. */
  paintRevision: number;
  /** Retained CPU geometry byte count for tessellated chunks. */
  geometryBytes: number;
}

function validateNumber(
  value: number,
  property: string,
  source: string,
  opts?: { min?: number; minExclusive?: number; max?: number },
): number {
  if (typeof value !== "number" || !Number.isFinite(Math.fround(value))) {
    throw new VectorPathError(`${property} must be a finite number`, { source, property });
  }
  if (opts?.min !== undefined && value < opts.min) {
    throw new VectorPathError(`${property} must be >= ${opts.min}`, {
      source,
      property,
      limit: opts.min,
      actual: value,
    });
  }
  if (opts?.minExclusive !== undefined && value <= opts.minExclusive) {
    throw new VectorPathError(`${property} must be > ${opts.minExclusive}`, {
      source,
      property,
      limit: opts.minExclusive,
      actual: value,
    });
  }
  if (opts?.max !== undefined && value > opts.max) {
    throw new VectorPathError(`${property} must be <= ${opts.max}`, {
      source,
      property,
      limit: opts.max,
      actual: value,
    });
  }
  return value;
}

function validateDash(
  dash: readonly [number, number] | undefined,
  source: string,
): readonly [number, number] | undefined {
  if (dash === undefined) return undefined;
  if (!Array.isArray(dash) || dash.length !== 2) {
    throw new VectorPathError("dash must be a [dashLength, gapLength] pair", {
      source,
      property: "dash",
      limit: 2,
    });
  }
  const d0 = validateNumber(dash[0], "dash[0]", source, { minExclusive: 0 });
  const d1 = validateNumber(dash[1], "dash[1]", source, { minExclusive: 0 });
  return [d0, d1];
}

function unpackVectorColor(
  value: number,
  source: string,
): { readonly rgb: number; readonly alpha: number } {
  const u = validateNumber(value, "color", source) >>> 0;
  const hi = (u >>> 24) & 0xff;
  return {
    rgb: u & 0xffffff,
    alpha: hi > 0 ? hi / 255 : 1,
  };
}

function scaleErrorBucket(node: UiNode): number {
  const uiScale = node.ui.viewport.peek().scale * (node.ui.services.pixelRatio?.() ?? 1);
  const effective = Math.max(0.25, uiScale * screenScale(node));
  return 2 ** Math.ceil(Math.log2(effective));
}

function computeArcBounds(
  cx: number,
  cy: number,
  inner: number,
  outer: number,
  strokeWidth: number,
): readonly [number, number, number, number] {
  const mid = (inner + outer) * 0.5;
  const effOuter = strokeWidth > 0 ? mid + strokeWidth * 0.5 : outer;
  return [cx - effOuter, cy - effOuter, cx + effOuter, cy + effOuter];
}

/**
 * Retained HUD vector primitive supporting analytic arcs, sectors, radial fills, dashed strokes,
 * filled SVG paths (`nonzero` / `evenodd`), and polylines. Dynamic `sweep`, `color`, `strokeWidth`,
 * and `dashOffset` updates refresh paint/instance data without rebuilding stable topology or laying
 * out unrelated nodes.
 */
export function Vector(props: VectorProps): UiNode {
  const {
    shape: shapeProp,
    d,
    fillRule = "nonzero",
    color: colorProp,
    strokeWidth: strokeWidthProp,
    dash: dashProp,
    dashOffset: dashOffsetProp,
    source = "Vector",
    chunkBudget,
    ...box
  } = props;

  const node = createNode("Vector");
  bindBox(node, { hit: "ignoreAll", ...box });

  const validatedDash = validateDash(dashProp, source);

  const budget = { ...chunkBudget, source };
  const input: Reactive<HudPath> = shapeProp ?? { kind: "path", d, fillRule };
  let previous: HudPath | undefined;
  let bucket = 0;
  let subpaths: readonly FlattenedSubpath[] = [];
  let geometryRevision = 0;
  const update = () => {
    const shape = read(input);
    const { rgb, alpha } = unpackVectorColor(read(colorProp), source);
    const strokeWidth = validateNumber(read(strokeWidthProp ?? 0), "strokeWidth", source, {
      min: 0,
    });
    const dashOffset = validateNumber(read(dashOffsetProp ?? 0), "dashOffset", source);
    const old = node.vector;
    const paint = {
      rgb,
      alpha,
      strokeWidth,
      dash: validatedDash,
      dashOffset,
      paintRevision: (old?.paintRevision ?? 0) + 1,
    };
    if (shape.kind === "arc" || shape.kind === "sector") {
      const cx = validateNumber(shape.cx, "cx", source);
      const cy = validateNumber(shape.cy, "cy", source);
      const outer = validateNumber(shape.outer, "outer", source, { minExclusive: 0 });
      const inner = validateNumber(shape.inner, "inner", source, { min: 0, max: outer });
      const start = validateNumber(shape.start, "start", source);
      const sweep = validateNumber(read(shape.sweep), "sweep", source);
      const bounds = computeArcBounds(cx, cy, inner, outer, strokeWidth);
      if (!bounds.every((v) => Number.isFinite(Math.fround(v))))
        throw new VectorPathError("bounds exceed Float32 range", { source, property: "outer" });
      if (old && old.kind === shape.kind) {
        Object.assign(old, paint, { cx, cy, inner, outer, start, sweep, bounds });
      } else {
        node.vector = {
          ...paint,
          kind: shape.kind,
          cx,
          cy,
          inner,
          outer,
          start,
          sweep,
          bounds,
          chunks: [],
          geometryRevision: ++geometryRevision,
          geometryBytes: 0,
        };
      }
      subpaths = [];
    } else if (shape.kind === "path" || shape.kind === "polyline") {
      const nextBucket = shape.kind === "path" ? scaleErrorBucket(node) : 1;
      const sameSource =
        shape.kind === "path"
          ? previous?.kind === "path" &&
            shape.d === previous.d &&
            shape.fillRule === previous.fillRule &&
            bucket === nextBucket
          : previous?.kind === "polyline" &&
            shape.xy === previous.xy &&
            shape.closed === previous.closed;
      if (
        old &&
        sameSource &&
        old.strokeWidth === strokeWidth &&
        (!validatedDash || old.dashOffset === dashOffset)
      ) {
        Object.assign(old, paint);
      } else {
        let paths = subpaths;
        const rule = shape.kind === "path" ? (shape.fillRule ?? "nonzero") : "nonzero";
        if (rule !== "nonzero" && rule !== "evenodd")
          throw new VectorPathError("invalid winding rule", { source, property: "fillRule" });
        if (!sameSource) {
          if (shape.kind === "path") {
            const chordError = DEFAULT_ICON_CHORD_ERROR / nextBucket;
            paths =
              typeof shape.d === "string"
                ? parseAndFlattenSvgPath(shape.d, { source, chordError }).subpaths
                : nextBucket <= 1
                  ? shape.d.subpaths
                  : flattenVectorCommands(shape.d.commands, { source, chordError }).subpaths;
          } else {
            if (!(shape.xy instanceof Float32Array))
              throw new VectorPathError("expected Float32Array", { source, property: "xy" });
            paths = [{ points: shape.xy, closed: shape.closed }];
          }
        }
        const chunks =
          shape.kind === "polyline" || strokeWidth > 0 || validatedDash
            ? tessellateStrokedPath(paths, strokeWidth || 1, validatedDash, dashOffset, budget)
            : tessellateFilledPath(paths, rule, budget);
        const geometryBytes = meshChunksGeometryBytes(chunks);
        node.vector = {
          ...paint,
          kind: shape.kind,
          cx: 0,
          cy: 0,
          inner: 0,
          outer: 0,
          start: 0,
          sweep: 0,
          chunks,
          bounds: computeMeshChunksBounds(chunks),
          geometryRevision: ++geometryRevision,
          geometryBytes,
        };
        node.ui.recordVectorRebuild(geometryBytes);
        subpaths = paths;
        bucket = nextBucket;
      }
    } else throw new VectorPathError("unknown shape", { source, property: "shape" });
    previous = shape;
    markPaint(node);
  };
  watch(update);
  const refresh = () => {
    if (previous?.kind === "path" && scaleErrorBucket(node) !== bucket) update();
  };
  if (typeof input === "function" || input.kind === "path") {
    node.ui.pathRefreshers.add(refresh);
    onCleanup(() => {
      node.ui.pathRefreshers.delete(refresh);
    });
  }
  return node;
}

export interface InspectedVectorClip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly polygon: readonly [number, number][];
  readonly rTL: number;
  readonly rTR: number;
  readonly rBR: number;
  readonly rBL: number;
}

export interface InspectedVectorTriangle {
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
  readonly cx: number;
  readonly cy: number;
}

export interface InspectedVectorGeometry {
  readonly kind: HudPath["kind"];
  readonly geometryRevision: number;
  readonly paintRevision: number;
  readonly geometryBytes: number;
  readonly chunkCount: number;
  /** Unclipped screen-space AABB in UI units. */
  readonly bounds: readonly [minX: number, minY: number, maxX: number, maxY: number] | undefined;
  /** Clipped screen-space AABB in UI units after applying all ancestor rounded clips. */
  readonly clippedBounds:
    readonly [minX: number, minY: number, maxX: number, maxY: number] | undefined;
  /** Final ancestor rounded clip boxes in screen UI units. */
  readonly clips: readonly InspectedVectorClip[];
  /** Screen-space triangles clipped to ancestor contours for paths and polylines. */
  readonly triangles: readonly InspectedVectorTriangle[];
  /** Screen-space containment using the same clipped contours as the inspected triangles. */
  containsPoint(screenX: number, screenY: number): boolean;
}

function concatAffine(parent: Float64Array, local: Float64Array): Float64Array {
  const out = new Float64Array(6);
  out[0] = parent[0]! * local[0]! + parent[2]! * local[1]!;
  out[1] = parent[1]! * local[0]! + parent[3]! * local[1]!;
  out[2] = parent[0]! * local[2]! + parent[2]! * local[3]!;
  out[3] = parent[1]! * local[2]! + parent[3]! * local[3]!;
  out[4] = parent[0]! * local[4]! + parent[2]! * local[5]! + parent[4]!;
  out[5] = parent[1]! * local[4]! + parent[3]! * local[5]! + parent[5]!;
  return out;
}

function nodeToScreenAffine(node: UiNode): Float64Array {
  const chain: UiNode[] = [];
  for (let n: UiNode | null = node; n; n = n.parent) chain.push(n);
  let acc: Float64Array = new Float64Array([1, 0, 0, 1, 0, 0]);
  const local = new Float64Array(6);
  for (let i = chain.length - 1; i >= 0; i--) {
    writeLocalAffine(chain[i]!, local);
    acc = concatAffine(acc, local);
  }
  return acc;
}

/** Inscribed contour, with at most 1/32 screen unit sagitta per corner. */
function roundedContour(
  mat: Float64Array,
  w: number,
  h: number,
  radii: readonly number[],
): [number, number][] {
  const a = mat[0]!,
    b = mat[1]!,
    c = mat[2]!,
    d = mat[3]!,
    tx = mat[4]!,
    ty = mat[5]!;
  const scale = Math.hypot(a, b, c, d);
  const points: [number, number][] = [];
  for (let corner = 0; corner < 4; corner++) {
    const radius = radii[corner]!;
    const cx = corner === 0 || corner === 3 ? radius : w - radius;
    const cy = corner < 2 ? radius : h - radius;
    const steps =
      radius > 0
        ? Math.min(
            512,
            Math.max(
              1,
              Math.ceil(Math.PI / 4 / Math.acos(1 - Math.min(1, 0.03125 / (scale * radius)))),
            ),
          )
        : 0;
    for (let i = 0; i <= steps; i++) {
      const angle = Math.PI * (1 + (corner + i / (steps || 1)) / 2);
      const x = cx + radius * Math.cos(angle),
        y = cy + radius * Math.sin(angle);
      points.push([a * x + c * y + tx, b * x + d * y + ty]);
    }
  }
  if (a * d - b * c < 0) points.reverse();
  return points;
}

function side(a: readonly number[], b: readonly number[], x: number, y: number): number {
  return (b[0]! - a[0]!) * (y - a[1]!) - (b[1]! - a[1]!) * (x - a[0]!);
}

function pointInTriangle(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < -1e-6 || d2 < -1e-6 || d3 < -1e-6;
  const hasPos = d1 > 1e-6 || d2 > 1e-6 || d3 > 1e-6;
  return !(hasNeg && hasPos);
}

/** Sutherland-Hodgman polygon clip against a half-plane. */
function clipPolygonHalfPlane(
  poly: readonly [number, number][],
  inside: (p: readonly [number, number]) => boolean,
  intersect: (a: readonly [number, number], b: readonly [number, number]) => [number, number],
): [number, number][] {
  if (poly.length === 0) return [];
  const out: [number, number][] = [];
  let prev = poly[poly.length - 1]!;
  let prevIn = inside(prev);
  for (let i = 0; i < poly.length; i++) {
    const cur = poly[i]!;
    const curIn = inside(cur);
    if (curIn) {
      if (!prevIn) out.push(intersect(prev, cur));
      out.push([cur[0], cur[1]]);
    } else if (prevIn) {
      out.push(intersect(prev, cur));
    }
    prev = cur;
    prevIn = curIn;
  }
  return out;
}

function clipTriangle(
  tri: InspectedVectorTriangle,
  clips: readonly InspectedVectorClip[],
): InspectedVectorTriangle[] {
  let poly: [number, number][] = [
    [tri.ax, tri.ay],
    [tri.bx, tri.by],
    [tri.cx, tri.cy],
  ];
  for (const { polygon } of clips) {
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const a = polygon[j]!,
        b = polygon[i]!;
      poly = clipPolygonHalfPlane(
        poly,
        (p) => side(a, b, p[0], p[1]) >= 0,
        (p, q) => {
          const dp = side(a, b, p[0], p[1]),
            dq = side(a, b, q[0], q[1]);
          const t = dp / (dp - dq);
          return [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
        },
      );
      if (poly.length < 3) return [];
    }
  }
  const out: InspectedVectorTriangle[] = [];
  const p0 = poly[0]!;
  for (let i = 1; i + 1 < poly.length; i++) {
    const p1 = poly[i]!;
    const p2 = poly[i + 1]!;
    if (side(p0, p1, p2[0], p2[1]) === 0) continue;
    out.push({ ax: p0[0], ay: p0[1], bx: p1[0], by: p1[1], cx: p2[0], cy: p2[1] });
  }
  return out;
}

/** Exact CPU evaluation of analytic arc/sector SDF matching `UiSdfShader` for headless inspection. */
export function evaluateArcSdf(
  localX: number,
  localY: number,
  cx: number,
  cy: number,
  inner: number,
  outer: number,
  start: number,
  sweep: number,
  strokeWidth: number,
  dash?: readonly [number, number],
  dashOffset = 0,
): number {
  const absSweep = Math.abs(sweep);
  if (absSweep <= 1e-6) return 1e6;
  const mid = (inner + outer) * 0.5;
  const rOut = strokeWidth > 0 ? mid + strokeWidth * 0.5 : outer;
  const rIn = strokeWidth > 0 ? Math.max(0, mid - strokeWidth * 0.5) : inner;
  const px = localX - cx;
  const py = localY - cy;
  const r = Math.hypot(px, py);
  const dRadial = rIn <= 0 ? r - rOut : Math.max(rIn - r, r - rOut);

  const TAU = Math.PI * 2;
  const fullTurn = absSweep >= TAU - 1e-5;
  const aStart = sweep >= 0 ? start : start + sweep;
  let dShape = dRadial;
  if (!fullTurn) {
    const halfSweep = Math.min(absSweep, TAU) * 0.5;
    const midAngle = aStart + halfSweep;
    const ca = Math.cos(midAngle);
    const sa = Math.sin(midAngle);
    const qx = ca * px + sa * py;
    const qy = Math.abs(-sa * px + ca * py);
    const scx = Math.cos(halfSweep);
    const scy = Math.sin(halfSweep);
    const t = qx * scx + qy * scy;
    const perp = qy * scx - qx * scy;
    const tc = Math.max(rIn, Math.min(rOut, t));
    const dCap = Math.hypot(qx - scx * tc, qy - scy * tc);
    dShape = perp > 0 ? dCap : Math.max(dRadial, -dCap);
  }

  if (dash && dash[0] > 0 && dash[1] > 0) {
    const dashR = Math.max(0.5 * (rIn + rOut), 1e-4);
    const ca0 = Math.cos(aStart);
    const sa0 = Math.sin(aStart);
    const psx = ca0 * px + sa0 * py;
    const psy = -sa0 * px + ca0 * py;
    let ang = Math.atan2(psy, psx);
    if (ang < 0) ang += TAU;
    const s = ang * dashR;
    const period = dash[0] + dash[1];
    const phase = (((s + dashOffset) % period) + period) % period;
    let delta = phase - 0.5 * dash[0];
    if (delta > 0.5 * period) delta -= period;
    if (delta < -0.5 * period) delta += period;
    const dDash = (Math.abs(delta) - 0.5 * dash[0]) * (Math.max(r, 1e-4) / dashR);
    dShape = Math.max(dShape, dDash);
  }
  return dShape;
}

/**
 * Inspects a `Vector` node's transformed geometry against all ancestor transforms and rounded clips.
 * Returns `undefined` when `node` has no active `VectorContent`.
 */
export function inspectVectorGeometry(node: UiNode): InspectedVectorGeometry | undefined {
  const vec = node.vector;
  if (!vec) return undefined;

  const mat = nodeToScreenAffine(node);
  const a = mat[0]!;
  const b = mat[1]!;
  const c = mat[2]!;
  const d = mat[3]!;
  const tx = mat[4]!;
  const ty = mat[5]!;

  // Collect all ancestor rounded clips in screen UI coordinates.
  const clips: InspectedVectorClip[] = [];
  const radii: [number, number, number, number] = [0, 0, 0, 0];
  for (let anc = node.parent; anc; anc = anc.parent) {
    if (!anc.clip) continue;
    const am = nodeToScreenAffine(anc);
    const w = drawnWidth(anc);
    const h = drawnHeight(anc);
    writeNodeRadii(anc, w, h, radii);
    const sR = Math.min(Math.hypot(am[0]!, am[1]!), Math.hypot(am[2]!, am[3]!));
    clips.push({
      ...screenRect(anc),
      polygon: roundedContour(am, w, h, radii),
      rTL: radii[0] * sR,
      rTR: radii[1] * sR,
      rBR: radii[2] * sR,
      rBL: radii[3] * sR,
    });
  }

  let unclippedBounds: readonly [number, number, number, number] | undefined;
  if (vec.bounds) {
    const [bx0, by0, bx1, by1] = vec.bounds;
    const xs = [
      a * bx0 + c * by0 + tx,
      a * bx1 + c * by0 + tx,
      a * bx1 + c * by1 + tx,
      a * bx0 + c * by1 + tx,
    ];
    const ys = [
      b * bx0 + d * by0 + ty,
      b * bx1 + d * by0 + ty,
      b * bx1 + d * by1 + ty,
      b * bx0 + d * by1 + ty,
    ];
    unclippedBounds = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }

  const triangles: InspectedVectorTriangle[] = [];
  if (vec.kind === "path" || vec.kind === "polyline") {
    for (let ch = 0; ch < vec.chunks.length; ch++) {
      const mesh = vec.chunks[ch]!;
      const pos = mesh.positions;
      const idx = mesh.indices;
      for (let i = 0; i < idx.length; i += 3) {
        const ia = idx[i]! * 2;
        const ib = idx[i + 1]! * 2;
        const ic = idx[i + 2]! * 2;
        const ax = a * pos[ia]! + c * pos[ia + 1]! + tx;
        const ay = b * pos[ia]! + d * pos[ia + 1]! + ty;
        const bx = a * pos[ib]! + c * pos[ib + 1]! + tx;
        const by = b * pos[ib]! + d * pos[ib + 1]! + ty;
        const cx = a * pos[ic]! + c * pos[ic + 1]! + tx;
        const cy = b * pos[ic]! + d * pos[ic + 1]! + ty;
        for (const tri of clipTriangle({ ax, ay, bx, by, cx, cy }, clips)) triangles.push(tri);
      }
    }
  }

  let clippedBounds = unclippedBounds;
  if (vec.kind === "path" || vec.kind === "polyline") {
    if (triangles.length === 0) {
      clippedBounds = undefined;
    } else {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const t of triangles) {
        minX = Math.min(minX, t.ax, t.bx, t.cx);
        minY = Math.min(minY, t.ay, t.by, t.cy);
        maxX = Math.max(maxX, t.ax, t.bx, t.cx);
        maxY = Math.max(maxY, t.ay, t.by, t.cy);
      }
      clippedBounds = [minX, minY, maxX, maxY];
    }
  } else if (clippedBounds) {
    let [x0, y0, x1, y1] = clippedBounds;
    for (const clip of clips) {
      x0 = Math.max(x0, clip.x);
      y0 = Math.max(y0, clip.y);
      x1 = Math.min(x1, clip.x + clip.width);
      y1 = Math.min(y1, clip.y + clip.height);
    }
    clippedBounds = x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : undefined;
  }

  const det = a * d - b * c;

  return {
    kind: vec.kind,
    geometryRevision: vec.geometryRevision,
    paintRevision: vec.paintRevision,
    geometryBytes: vec.geometryBytes,
    chunkCount: vec.kind === "arc" || vec.kind === "sector" ? 1 : vec.chunks.length,
    bounds: unclippedBounds,
    clippedBounds,
    clips,
    triangles,
    containsPoint(screenX: number, screenY: number): boolean {
      for (let k = 0; k < clips.length; k++) {
        const { polygon } = clips[k]!;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++)
          if (side(polygon[j]!, polygon[i]!, screenX, screenY) < -1e-8) return false;
      }
      if (vec.kind === "arc" || vec.kind === "sector") {
        if (Math.abs(det) < 1e-8) return false;
        const ux = screenX - tx;
        const uy = screenY - ty;
        const lx = (d * ux - c * uy) / det;
        const ly = (-b * ux + a * uy) / det;
        return (
          evaluateArcSdf(
            lx,
            ly,
            vec.cx,
            vec.cy,
            vec.inner,
            vec.outer,
            vec.start,
            vec.sweep,
            vec.strokeWidth,
            vec.dash,
            vec.dashOffset,
          ) <= 0
        );
      }
      for (let i = 0; i < triangles.length; i++) {
        const t = triangles[i]!;
        if (pointInTriangle(screenX, screenY, t.ax, t.ay, t.bx, t.by, t.cx, t.cy)) return true;
      }
      return false;
    },
  };
}
