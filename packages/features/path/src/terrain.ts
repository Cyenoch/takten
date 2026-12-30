import type { DataReader } from "@takten/assets";
import { cubicBezier, detHypot, polygonArea, segmentsCross, type Curve2d } from "@takten/math";
import { AREA_BLOCKED, AREA_GROUND, MAX_AREAS, type NavMeshSource } from "@takten/navigation";
import { chain, type Shape2D } from "@takten/physics2d";
import type { MeshData } from "@takten/render";
import {
  LineCap,
  LineJoint,
  lineMesh,
  polygonMesh,
  strokeOutline,
  type MeshDef,
} from "@takten/shapes";

const joints = { miter: LineJoint.Miter, round: LineJoint.Round, bevel: LineJoint.Bevel };
const caps = { butt: LineCap.Butt, round: LineCap.Round, square: LineCap.Square };

export type TerrainProfile = {
  /** Width of the surface strip in world units. */
  readonly width: number;
  readonly repeat?: number;
  readonly joint?: keyof typeof joints;
  /** Area zero cuts a hole in other ground. */
  readonly area?: number;
  readonly solid?: boolean;
} & (
  | { readonly kind: "hill"; readonly baseY: number; readonly cap?: keyof typeof caps }
  | { readonly kind: "road"; readonly endWidth?: number; readonly cap?: keyof typeof caps }
  | { readonly kind: "bank" }
);

export interface BakedTerrain {
  readonly contour: readonly number[];
  readonly closed: boolean;
  readonly fill: MeshDef;
  readonly edge?: MeshDef;
  readonly navigation: NavMeshSource;
  readonly colliders: readonly Shape2D[];
}

/** Linear interpolation error is bounded by max |B''| / (8 n²). A cubic's second
 * derivative is linear, so its largest norm occurs at an endpoint. */
function flatten(curve: Curve2d, reader: DataReader): number[] {
  const p = curve.segments;
  if (p.length / 8 !== curve.points.length - (curve.closed ? 0 : 1)) {
    const at = curve.points.findIndex((d, i) => d === (curve.points[i + 1] ?? curve.length));
    reader.fail(`segment ${at} has zero length`);
  }
  const bend = (i: number) =>
    detHypot(p[i]! - 2 * p[i + 2]! + p[i + 4]!, p[i + 1]! - 2 * p[i + 3]! + p[i + 5]!);
  // Reserve the remaining error for conversion to the renderer's float32 coordinates.
  const tolerance = 0.2;
  const points: number[] = [];
  for (let i = 0; i < p.length; i += 8) {
    const curvature = 6 * Math.max(bend(i), bend(i + 2));
    const steps = Math.max(1, Math.ceil(Math.sqrt(curvature / (8 * tolerance))));
    if (!Number.isFinite(steps) || points.length / 2 + steps > 4096) {
      reader.fail(`segment ${i / 8} exceeds the 4096-edge terrain limit`);
    }
    for (let step = 0; step < steps; step++) {
      const t = step / steps;
      points.push(
        cubicBezier(p[i]!, p[i + 2]!, p[i + 4]!, p[i + 6]!, t),
        cubicBezier(p[i + 1]!, p[i + 3]!, p[i + 5]!, p[i + 7]!, t),
      );
    }
  }
  if (!curve.closed) points.push(p[p.length - 2]!, p[p.length - 1]!);
  for (let i = 0; i < points.length; i += 2) {
    const x = Math.fround(points[i]!);
    const y = Math.fround(points[i + 1]!);
    if (detHypot(points[i]! - x, points[i + 1]! - y) > 0.25 - tolerance)
      reader.fail("move the path closer to its local origin to preserve quarter-unit precision");
    points[i] = x;
    points[i + 1] = y;
  }
  return points;
}

/** Test open triangle interiors so adjacent triangles can share a complete edge. */
function checkStrip({ positions, indices }: MeshDef, reader: DataReader): void {
  const x = (i: number) => positions[2 * indices[i]!]!;
  const y = (i: number) => positions[2 * indices[i]! + 1]!;
  const triangles = [];
  for (let i = 0; i < indices.length; i += 3) {
    triangles.push({
      i,
      left: Math.min(x(i), x(i + 1), x(i + 2)),
      right: Math.max(x(i), x(i + 1), x(i + 2)),
      top: Math.min(y(i), y(i + 1), y(i + 2)),
      bottom: Math.max(y(i), y(i + 1), y(i + 2)),
    });
  }
  const separates = (a: number, b: number) => {
    for (let i = 0; i < 3; i++) {
      const first = a + i;
      const next = a + ((i + 1) % 3);
      const dx = x(next) - x(first);
      const dy = y(next) - y(first);
      const side = (v: number) => dx * (y(v) - y(first)) - dy * (x(v) - x(first));
      const sign = Math.sign(side(a + ((i + 2) % 3)));
      if (side(b) * sign <= 0 && side(b + 1) * sign <= 0 && side(b + 2) * sign <= 0) return true;
    }
    return false;
  };
  triangles.sort((a, b) => a.left - b.left);
  for (const [index, a] of triangles.entries()) {
    for (let j = index + 1; j < triangles.length; j++) {
      const b = triangles[j]!;
      if (b.left >= a.right) break;
      if (b.top >= a.bottom || b.bottom <= a.top) continue;
      if (!separates(a.i, b.i) && !separates(b.i, a.i)) {
        reader.fail(
          "strip overlap near (" +
            Number(x(a.i).toFixed(2)) +
            ", " +
            Number(y(a.i).toFixed(2)) +
            ") between triangles " +
            a.i / 3 +
            " and " +
            b.i / 3,
        );
      }
    }
  }
}

function checkOutline(points: number[], reader: DataReader): void {
  const position = (i: number) =>
    [points[i]!, points[i + 1]!].map((v) => Number(v.toFixed(2))).join(", ");
  const count = points.length;
  if (count > 2 * 16384) reader.fail("terrain outline exceeds 16384 edges");
  if (count < 6) reader.fail("a closed contour needs at least three vertices");
  for (let i = 0; i < count; i += 2) {
    const next = (i + 2) % count;
    const x = points[i]!,
      y = points[i + 1]!;
    const dx = points[next]! - x,
      dy = points[next + 1]! - y;
    if (!Number.isFinite(dx + dy) || (dx === 0 && dy === 0))
      reader.fail(`invalid segment ${i / 2}`);
    for (let j = 0; j < count; j += 2) {
      if (j === i || j === next) continue;
      const other = (j + 2) % count;
      const px = points[j]!,
        py = points[j + 1]!;
      if (
        Math.min(px, points[other]!) > Math.max(x, points[next]!) ||
        Math.max(px, points[other]!) < Math.min(x, points[next]!) ||
        Math.min(py, points[other + 1]!) > Math.max(y, points[next + 1]!) ||
        Math.max(py, points[other + 1]!) < Math.min(y, points[next + 1]!)
      )
        continue;
      const along = (px - x) * dx + (py - y) * dy;
      const touches = (px - x) * dy === (py - y) * dx && along >= 0 && along <= dx * dx + dy * dy;
      if (
        touches ||
        (j > i &&
          segmentsCross(
            x,
            y,
            points[next]!,
            points[next + 1]!,
            px,
            py,
            points[other]!,
            points[other + 1]!,
          ))
      ) {
        reader.fail(
          `segment ${i / 2} from (${position(i)}) intersects segment ${j / 2} from (${position(j)})`,
        );
      }
    }
  }
  if (polygonArea(points) === 0) reader.fail("terrain has no enclosed area");
}

const meshDef = ({ positions, indices, uvs }: MeshData): MeshDef => ({
  positions: Array.from(positions),
  indices: Array.from(indices),
  uvs: Array.from(uvs),
});

export function readTerrain(r: DataReader, curve: Curve2d): BakedTerrain {
  const kind = r.at("kind").oneOf(["hill", "bank", "road"]);
  const extra = kind === "bank" ? [] : ["cap", kind === "hill" ? "baseY" : "endWidth"];
  r.only("kind", "width", "repeat", "joint", "area", "solid", ...extra);
  if (curve.closed !== (kind === "bank"))
    r.fail(kind === "bank" ? "a bank needs a closed path" : "a hill or road needs an open path");
  const positive = (v: DataReader) => {
    const value = v.number(Number.MIN_VALUE);
    if (!Number.isFinite(Math.fround(value)) || !Math.fround(value))
      v.fail("expected a positive float32 value");
    return value;
  };
  const width = positive(r.at("width"));
  const endWidth = r.optional("endWidth", positive, width);
  const repeat = r.optional("repeat", positive, 32);
  const cap = r.optional("cap", (c) => caps[c.oneOf(["butt", "round", "square"])], LineCap.Butt);
  const joint = r.optional(
    "joint",
    (j) => joints[j.oneOf(["miter", "round", "bevel"])],
    LineJoint.Miter,
  );
  const area = r.optional(
    "area",
    (a) => a.integer(0, MAX_AREAS - 1),
    kind === "road" ? AREA_GROUND : AREA_BLOCKED,
  );
  const solid = r.optional("solid", (s) => s.boolean(), area === AREA_BLOCKED);
  // Use the precision of the published mesh for every downstream consumer.
  const points = flatten(curve, r);
  // The sagitta of a round join is bounded by radius * angle² / 8.
  const radius = Math.max(width, endWidth) / 2;
  const roundPieces = Math.max(2, Math.ceil(Math.PI * Math.sqrt(radius / (8 * 0.2))));
  const arcs =
    (cap === LineCap.Round ? 2 : 0) + (joint === LineJoint.Round ? points.length / 2 : 0);
  if (arcs * roundPieces > 16384) r.fail("round terrain exceeds the 16384-edge limit");
  const line = {
    points,
    closed: curve.closed,
    width,
    joint,
    beginCap: cap,
    endCap: cap,
    miterLimit: 4,
    roundPieces,
    continuousUV: true,
    widthAt: (t: number) => 1 + (endWidth / width - 1) * t,
    tileLength: repeat,
  };
  let contour = points;
  let fill: MeshDef;
  let edge: MeshDef | undefined;
  if (kind === "road") {
    const road = strokeOutline(line);
    contour = road.points;
    checkOutline(contour, r);
    fill = meshDef(road.mesh);
  } else {
    const polygon = points.slice();
    if (kind === "hill") {
      const base = Math.fround(r.at("baseY").number());
      if (points[0]! >= points[points.length - 2]!) r.fail("a hill must run from left to right");
      if (points.some((v, i) => i % 2 === 1 && v >= base))
        r.at("baseY").fail("the base must be below the whole hill");
      polygon.push(points[points.length - 2]!, base, points[0]!, base);
    }
    checkOutline(polygon, r);
    if (kind === "bank" && polygonArea(points) < 0) {
      contour = [];
      for (let i = points.length - 2; i >= 0; i -= 2) contour.push(points[i]!, points[i + 1]!);
    }
    fill = meshDef(polygonMesh({ points: polygon, uvs: polygon.map((v) => v / repeat) }));
    edge = meshDef(lineMesh(line));
  }
  for (const mesh of [fill, edge]) {
    if (
      mesh &&
      (!mesh.indices.length ||
        !mesh.positions.every(Number.isFinite) ||
        !mesh.uvs?.every(Number.isFinite))
    ) {
      r.fail("terrain produced an empty or non-finite mesh");
    }
  }
  checkStrip(edge ?? fill, r);
  const closed = kind !== "hill";
  const region = closed ? contour : fill.positions;
  const navigation =
    area === AREA_BLOCKED
      ? { polygons: [], holes: [region] }
      : { polygons: [{ points: region, area }] };
  return {
    contour,
    closed,
    fill,
    edge,
    navigation,
    colliders: solid ? chain(contour, { closed }) : [],
  };
}
