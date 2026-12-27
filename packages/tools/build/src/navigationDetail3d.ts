import { polygonArea, triangulate } from "@takten/math";
import Delaunator from "delaunator";
import { vec3 } from "mathcat";
import {
  BORDER_REG,
  DETAIL_EDGE_BOUNDARY,
  geometry,
  MESH_NULL_IDX,
  MULTIPLE_REGS,
  type CompactHeightfield,
  type NavMeshPoly,
  type PolyMesh,
  type PolyMeshDetail,
  type Vec3,
} from "navcat";

// navcat can merge a narrow border contour into a concave polygon. Both portal queries
// and detail triangulation require convex polygons. Split in quantized XZ coordinates
// before navcat calculates neighbours and samples the matching heightfield region.
export function splitConcavePolygons(mesh: PolyMesh, fail: (reason: string) => never) {
  const { polys, vertices, regions, maxVerticesPerPoly: stride } = mesh;
  const original = mesh.nPolys;
  for (let i = 0; i < original; i++) {
    const start = i * stride;
    const ids = polys.slice(start, start + stride).filter((v) => v !== MESH_NULL_IDX);
    const turnsInward = ids.some((id, j) => {
      const a = 3 * id,
        b = 3 * ids[(j + 1) % ids.length]!,
        c = 3 * ids[(j + 2) % ids.length]!;
      return (
        (vertices[b]! - vertices[a]!) * (vertices[c + 2]! - vertices[a + 2]!) >
        (vertices[b + 2]! - vertices[a + 2]!) * (vertices[c]! - vertices[a]!)
      );
    });
    if (!turnsInward) continue;
    const outline = ids.flatMap((v) => [vertices[3 * v]!, vertices[3 * v + 2]!]);
    // Takten's screen winding is the reverse of the XZ winding for a walkable surface.
    let triangles: number[];
    try {
      triangles = triangulate(outline).reverse();
    } catch (error) {
      fail("polygon " + i + ": " + (error instanceof Error ? error.message : String(error)));
    }
    if (!triangles.length) fail("polygon " + i + " has a degenerate contour");
    for (let j = 0; j < triangles.length; j += 3) {
      const target = j === 0 ? i : mesh.nPolys++;
      const offset = target * stride;
      for (let k = 0; k < stride; k++)
        polys[offset + k] = k < 3 ? ids[triangles[j + k]!]! : MESH_NULL_IDX;
      regions[target] = regions[i]!;
    }
  }
}

// Connected decks can share a watershed region in one column. Use navcat's
// connected height patch there, since the first span can belong to another floor.
export function markOverlappingRegions(mesh: PolyMesh, field: CompactHeightfield) {
  const column = new Set<number>();
  const overlaps = new Set<number>();
  for (const cell of field.cells) {
    if (cell.count < 2) continue;
    column.clear();
    for (let i = cell.index; i < cell.index + cell.count; i++) {
      const { region } = field.spans[i]!;
      if (!region || region & BORDER_REG) continue;
      if (column.has(region)) overlaps.add(region);
      column.add(region);
    }
  }
  for (let i = 0; i < mesh.nPolys; i++) {
    if (overlaps.has(mesh.regions[i]!)) mesh.regions[i] = MULTIPLE_REGS;
  }
}

function triangleArea(points: Float64Array, a: number, b: number, c: number) {
  return (
    ((points[2 * b + 1]! - points[2 * a + 1]!) * (points[2 * c]! - points[2 * a]!) -
      (points[2 * b]! - points[2 * a]!) * (points[2 * c + 1]! - points[2 * a + 1]!)) /
    2
  );
}

// navcat measures the need for interior samples against its boundary triangulation.
// Choosing a different diagonal afterwards can draw a low point across a level path.
function sampledHull(
  points: Float64Array,
  source: number[],
  start: number,
  faces: number,
  expected: number,
) {
  const count = points.length / 2;
  if (faces !== count - 2) return false;
  const boundary = new Set<number>();
  let area = 0;
  for (let i = start; i < start + faces * 4; i += 4) {
    const size = triangleArea(points, source[i]!, source[i + 1]!, source[i + 2]!);
    if (size <= 0) return false;
    area += size;
    for (let k = 0; k < 3; k++) {
      if (source[i + 3]! & (DETAIL_EDGE_BOUNDARY << (2 * k))) boundary.add(source[i + k]!);
    }
  }
  return boundary.size === count && expected > 0 && Math.abs(expected - area) < 1e-6;
}

// navcat bounds the detail mesh of one polygon to 127 vertices (including its outline).
const MAX_DETAIL_VERTICES = 127;

function refineHeights(
  samples: number[],
  boundary: number,
  region: number,
  field: CompactHeightfield,
  triangles: number[],
  start: number,
) {
  if (region === MULTIPLE_REGS) return;
  const { bounds, cellHeight, cellSize } = field;
  const centre = vec3.create();
  const added = new Set<number>();
  const vertex = (at: number) => vec3.fromBuffer(vec3.create(), samples, triangles[at]! * 3);
  for (
    let face = start;
    face < triangles.length && samples.length < 3 * MAX_DETAIL_VERTICES;
    face += 4
  ) {
    const a = vertex(face),
      b = vertex(face + 1),
      c = vertex(face + 2);
    let error = 2 * cellHeight;
    let worst: Vec3 | undefined;
    let selected = -1;
    function probe(x: number, z: number) {
      const col = Math.floor((x - bounds[0]) / cellSize);
      const row = Math.floor((z - bounds[2]) / cellSize);
      centre[0] = bounds[0] + (col + 0.5) * cellSize;
      centre[2] = bounds[2] + (row + 0.5) * cellSize;
      const height = geometry.closestHeightPointTriangle(centre, a, b, c);
      if (!Number.isFinite(height)) return;
      const index = row * field.width + col;
      const cell = field.cells[index]!;
      for (let i = cell.index; i < cell.index + cell.count; i++) {
        const span = field.spans[i]!;
        if (span.region !== region) continue;
        // buildPolyMeshDetail shifts every vertex up one cell before tile conversion.
        const y = bounds[1] + cellHeight + span.y * cellHeight;
        const delta = Math.abs(y - height);
        if (delta <= error + 1e-7) return;
        // Signed squared distance. Leave a tenth of a cell around the shared outline.
        if (geometry.distToPoly(boundary, samples, centre) >= -0.01 * cellSize * cellSize) return;
        error = delta;
        selected = index;
        worst = [centre[0], y, centre[2]];
        return;
      }
    }
    probe((a[0] + b[0] + c[0]) / 3, (a[2] + b[2] + c[2]) / 3);
    probe((a[0] + b[0]) / 2, (a[2] + b[2]) / 2);
    probe((b[0] + c[0]) / 2, (b[2] + c[2]) / 2);
    probe((c[0] + a[0]) / 2, (c[2] + a[2]) / 2);
    if (worst && !added.has(selected)) {
      added.add(selected);
      samples.push(...worst);
    }
  }
}

function planarPoints(samples: number[], cellSize: number) {
  const points = new Float64Array(2 * (samples.length / 3));
  for (let j = 0; j < samples.length / 3; j++) {
    points[2 * j] = (samples[j * 3]! - samples[0]!) / cellSize;
    points[2 * j + 1] = (samples[j * 3 + 2]! - samples[2]!) / cellSize;
  }
  return points;
}

function appendFaces(points: Float64Array, triangles: number[]) {
  const faces = new Delaunator(points);
  let area = 0;
  for (let j = 0; j < faces.triangles.length; j += 3) {
    const a = faces.triangles[j]!,
      b = faces.triangles[j + 1]!,
      c = faces.triangles[j + 2]!;
    area += triangleArea(points, a, b, c);
    let flags = 0;
    for (let k = 0; k < 3; k++) {
      if (faces.halfedges[j + k] === -1) flags |= DETAIL_EDGE_BOUNDARY << (k * 2);
    }
    triangles.push(a, b, c, flags);
  }
  return area;
}

export function triangulateSamples(
  detail: PolyMeshDetail,
  polys: NavMeshPoly[],
  regions: number[],
  field: CompactHeightfield,
  fail: (reason: string) => never,
) {
  const { meshes, triangles: source } = detail;
  const vertices: number[] = [];
  const triangles: number[] = [];
  for (const [i, poly] of polys.entries()) {
    const offset = i * 4;
    const base = meshes[offset]! * 3;
    const count = meshes[offset + 1]!;
    const samples = detail.vertices.slice(base, base + count * 3);
    const points = planarPoints(samples, field.cellSize);
    const expected = -polygonArea(points.subarray(0, poly.vertices.length * 2));
    const start = meshes[offset + 2]! * 4;
    const size = meshes[offset + 3]!;
    const first = triangles.length;
    let area = expected;
    if (sampledHull(points, source, start, size, expected)) {
      for (let j = start; j < start + size * 4; j++) triangles.push(source[j]!);
    } else {
      // The approximate facet search for interior samples can leave holes or overlaps.
      area = appendFaces(points, triangles);
    }
    // A new point on an incline can replace a diagonal over the flat landing.
    // Recheck replacement faces until the surface fits or the vertex budget is full.
    while (samples.length < 3 * MAX_DETAIL_VERTICES) {
      const before = samples.length;
      refineHeights(samples, poly.vertices.length, regions[i]!, field, triangles, first);
      if (samples.length === before) break;
      triangles.length = first;
      area = appendFaces(planarPoints(samples, field.cellSize), triangles);
    }
    if (!(expected > 0 && Math.abs(expected - area) < 1e-6))
      fail("polygon " + i + " has incomplete height samples");
    meshes[offset] = vertices.length / 3;
    meshes[offset + 1] = samples.length / 3;
    meshes[offset + 2] = first / 4;
    meshes[offset + 3] = (triangles.length - first) / 4;
    vertices.push(...samples);
  }
  detail.vertices = vertices;
  detail.nVertices = vertices.length / 3;
  detail.triangles = triangles;
  detail.nTriangles = triangles.length / 4;
}
