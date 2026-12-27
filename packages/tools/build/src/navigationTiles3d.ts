import { affine3D, heightfieldMesh, xxHash32Words } from "@takten/math";
import type { GeometryShape3D } from "@takten/physics3d";
import { box3 } from "mathcat";
import { MAX_GROUND_POLYGONS, type MapRecipe3D } from "@takten/navigation/spatial/map";
import {
  addTile,
  BORDER_VERTEX,
  BuildContext,
  BuildContextLogType,
  buildCompactHeightfield,
  buildContours,
  buildDistanceField,
  buildPolyMesh,
  buildPolyMeshDetail,
  buildRegions,
  buildTile,
  calculateGridSize,
  calculateMeshBounds,
  ContourBuildFlags,
  createHeightfield,
  createNavMesh,
  erodeWalkableArea,
  filterLedgeSpans,
  filterLowHangingWalkableObstacles,
  filterWalkableLowHeightSpans,
  markWalkableTriangles,
  polyMeshDetailToTileDetailMesh,
  polyMeshToTilePolys,
  rasterizeTriangles,
  NULL_AREA,
  WALKABLE_AREA,
  type Box3,
  type Heightfield,
  type HeightfieldSpan,
} from "navcat";
import { chunkyTriMesh } from "navcat/blocks";
import {
  markOverlappingRegions,
  splitConcavePolygons,
  triangulateSamples,
} from "./navigationDetail3d";

const TILE_CELLS = 128;
// navcat 0.4.1 clamps raw raster spans to 13 bits before compacting them.
const MAX_SPAN_HEIGHT = 0x1fff;

const PATCH_CELLS = 16;

export interface SampledTerrain3D {
  geometry: Extract<GeometryShape3D, { kind: "heightfield" }>;
  world: affine3D.Affine3D;
  limited: boolean;
}

interface Patch {
  source: SampledTerrain3D;
  cells: [number, number, number, number];
  bounds: Box3;
}

export function terrainSourceBytes({ heights, columns, rows }: SampledTerrain3D["geometry"]) {
  const patches = Math.ceil(columns / PATCH_CELLS) * Math.ceil(rows / PATCH_CELLS);
  // The field holds a 3x4 transform and four dimensions. Each patch stores a range and world box.
  return heights.byteLength + 16 * 8 + patches * (4 + 6) * 8;
}

function patchMesh({ source: { geometry, world }, cells }: Patch) {
  const { positions, indices } = heightfieldMesh(geometry, ...cells);
  const vertices = new Float64Array(positions.length);
  const point = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < positions.length; i += 3) {
    point.x = positions[i]!;
    point.y = positions[i + 1]!;
    point.z = positions[i + 2]!;
    const { x, y, z } = affine3D.transformPoint(point, world, point);
    vertices[i] = x;
    vertices[i + 1] = y;
    vertices[i + 2] = z;
  }
  return { vertices, indices };
}

function coveredCells(a: number, b: number, c: number, min: number, max: number, size: number) {
  const lo = Math.max(min, Math.min(a, b, c));
  const hi = Math.min(max, Math.max(a, b, c));
  return lo > hi ? 0 : Math.ceil((hi - lo) / size) + 1;
}

// Charge each triangle's clipped footprint, including overlapping decks and neighbouring borders.
function rasterWork(vertices: Float64Array, indices: number[], bounds: Box3, size: number) {
  let cells = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]! * 3,
      b = indices[i + 1]! * 3,
      c = indices[i + 2]! * 3;
    const width = coveredCells(
      vertices[a]!,
      vertices[b]!,
      vertices[c]!,
      bounds[0],
      bounds[3],
      size,
    );
    const depth = coveredCells(
      vertices[a + 2]!,
      vertices[b + 2]!,
      vertices[c + 2]!,
      bounds[2],
      bounds[5],
      size,
    );
    cells += width * depth;
  }
  return cells;
}

// navcat keeps the larger area id when merging coincident walkable spans.
// These temporary ids last only until the ledge tests finish.
const LEDGE = WALKABLE_AREA + 1;
const ADJACENT = LEDGE + 1;

function filterLocalLedges(field: Heightfield, clearance: number, step: number, limit: number) {
  const { spans, width, height } = field;
  const offsets = [-1, 1, -width, width];
  const reserved: HeightfieldSpan[] = [];
  // Mark neighbours before the ordinary ledge pass clears the high side of a drop.
  for (let z = 1; z < height - 1; z++) {
    for (let x = 1; x < width - 1; x++) {
      const i = z * width + x;
      for (let span = spans[i]; span; span = span.next) {
        if (span.area !== LEDGE) continue;
        for (const offset of offsets) {
          for (let other = spans[i + offset]; other; other = other.next) {
            if (other.area === NULL_AREA) continue;
            const drop = span.max - other.max;
            if (drop > step && span.min - other.max < clearance) {
              // A roof can block the top while the side still obstructs the lower approach.
              reserved.push(other);
            } else if (other.area === WALKABLE_AREA && Math.abs(drop) <= step) {
              const ceiling = Math.min(span.next?.min ?? Infinity, other.next?.min ?? Infinity);
              if (ceiling - Math.max(span.max, other.max) >= clearance) other.area = ADJACENT;
            }
          }
        }
      }
    }
  }
  // A lower platform can itself be a ledge for the next cell in the scan.
  for (const span of reserved) span.area = NULL_AREA;
  filterLedgeSpans(field, clearance, step);
  // navcat skips null sources but still reads their heights as neighbours.
  const ordinary: HeightfieldSpan[] = [];
  for (const head of spans) {
    for (let span = head; span; span = span.next) {
      if (span.area === WALKABLE_AREA) {
        ordinary.push(span);
        span.area = NULL_AREA;
      } else if (span.area !== NULL_AREA) span.area = WALKABLE_AREA;
    }
  }
  filterLedgeSpans(field, clearance, limit);
  for (const span of ordinary) span.area = WALKABLE_AREA;
}

export function buildNavigationTiles(
  { profile, bounds: clip, ledge }: MapRecipe3D,
  positions: Float64Array,
  indices: Uint32Array,
  terrain: SampledTerrain3D[],
  ledgeVertices: Uint8Array | undefined,
  fail: (reason: string) => never,
) {
  const { cellSize, cellHeight, slope, height, radius, climb } = profile;
  const bounds = calculateMeshBounds([0, 0, 0, 0, 0, 0], positions, indices);
  const patches: Patch[] = [];
  let terrainHash = 0;
  for (const source of terrain) {
    const { columns, rows } = source.geometry;
    for (let x = 0; x < columns; x += PATCH_CELLS) {
      for (let z = 0; z < rows; z += PATCH_CELLS) {
        const patch: Patch = {
          source,
          cells: [x, z, Math.min(x + PATCH_CELLS, columns), Math.min(z + PATCH_CELLS, rows)],
          bounds: box3.create(),
        };
        const { vertices, indices } = patchMesh(patch);
        calculateMeshBounds(patch.bounds, vertices, indices);
        box3.union(bounds, bounds, patch.bounds);
        terrainHash = xxHash32Words(
          new Uint32Array(indices),
          xxHash32Words(new Uint32Array(vertices.buffer), terrainHash),
        );
        patches.push(patch);
      }
    }
  }
  let [width, depth] = calculateGridSize([0, 0], bounds, cellSize);
  if (clip) {
    const { min, max } = clip;
    if (![min?.[0], min?.[1], max?.[0], max?.[1]].every(Number.isFinite))
      fail("invalid playable bounds");
    width = Math.floor((max[0] - min[0]) / cellSize);
    depth = Math.floor((max[1] - min[1]) / cellSize);
    if (width < 1 || depth < 1) fail("empty playable bounds");
    bounds[0] = min[0];
    bounds[2] = min[1];
    bounds[3] = min[0] + width * cellSize;
    bounds[5] = min[1] + depth * cellSize;
  }
  const levels = Math.ceil((bounds[4] - bounds[1]) / cellHeight);
  const clearance = Math.ceil(height / cellHeight);
  const erosion = Math.ceil(radius / cellSize + 0.5);
  const step = Math.floor(climb / cellHeight + 1e-9);
  const limit = ledge ? Math.floor(ledge.climb / cellHeight + 1e-9) : step;
  const columns = Math.ceil(width / TILE_CELLS);
  const rows = Math.ceil(depth / TILE_CELLS);
  const border = clip || columns * rows > 1 ? erosion + 3 : 0;
  const tileWidth = Math.min(width, TILE_CELLS);
  const tileDepth = Math.min(depth, TILE_CELLS);
  const paddedWidth = tileWidth + border * 2,
    paddedDepth = tileDepth + border * 2;
  if (!(
    width > 0 &&
    depth > 0 &&
    columns * rows <= 4096 &&
    columns * rows * paddedWidth * paddedDepth <= 64 * 1024 * 1024 &&
    levels < MAX_SPAN_HEIGHT &&
    clearance <= 255 &&
    erosion <= 127
  ))
    fail("raster capacity exceeded");

  const mesh = createNavMesh();
  mesh.origin = [bounds[0], bounds[1], bounds[2]];
  mesh.tileWidth = tileWidth * cellSize;
  mesh.tileHeight = tileDepth * cellSize;
  const chunks = indices.length ? chunkyTriMesh.create(positions, indices) : undefined;
  let remainingWork = 256 * 1024 * 1024;
  // A fresh context and raster per tile let the previous intermediates go out of scope.
  function bakeTile(tileX: number, tileY: number) {
    const label = `tile (${tileX}, ${tileY}): `;
    const pad = border * cellSize;
    const cellsX = Math.min(tileWidth, width - tileX * tileWidth);
    const cellsZ = Math.min(tileDepth, depth - tileY * tileDepth);
    const region: Box3 = [
      bounds[0] + tileX * mesh.tileWidth - pad,
      bounds[1],
      bounds[2] + tileY * mesh.tileHeight - pad,
      bounds[0] + (tileX * tileWidth + cellsX) * cellSize + pad,
      bounds[4],
      bounds[2] + (tileY * tileDepth + cellsZ) * cellSize + pad,
    ];
    let candidates = 0;
    function chargeTriangles(count: number) {
      candidates += count;
      if (candidates > 100000) fail(label + "triangle budget exceeded");
    }
    const triangles: number[] = [];
    if (chunks) {
      const overlaps = chunkyTriMesh.getChunksOverlappingRect(
        chunks,
        [region[0], region[2]],
        [region[3], region[5]],
      );
      for (const id of overlaps) {
        const { index, count } = chunks.nodes[id]!;
        chargeTriangles(count);
        for (let i = 3 * index; i < 3 * (index + count); i++) triangles.push(chunks.triangles[i]!);
      }
    }
    const local: Patch[] = [];
    for (const patch of patches) {
      if (!box3.intersectsBox3(region, patch.bounds)) continue;
      const [x0, z0, x1, z1] = patch.cells;
      chargeTriangles(2 * (x1 - x0) * (z1 - z0));
      local.push(patch);
    }
    if (!candidates) return;
    const ctx = BuildContext.create();
    const field = createHeightfield(
      cellsX + 2 * border,
      cellsZ + 2 * border,
      region,
      cellSize,
      cellHeight,
    );
    let tileWork = 0;
    let hasLedges = false;
    function rasterize(
      vertices: Float64Array,
      indices: number[],
      limited: boolean | Uint8Array | undefined,
    ) {
      const work = rasterWork(vertices, indices, region, cellSize);
      if (!work) return;
      remainingWork -= work;
      tileWork += work;
      if (tileWork > 1024 * 1024 || remainingWork < 0) fail(label + "raster span budget exceeded");
      const areas = new Uint8Array(indices.length / 3);
      markWalkableTriangles(vertices, indices, areas, slope);
      if (limited && limit < step) {
        for (let i = 0; i < areas.length; i++) {
          if (areas[i] === WALKABLE_AREA && (limited === true || limited[indices[3 * i]!])) {
            areas[i] = LEDGE;
            hasLedges = true;
          }
        }
      }
      if (!rasterizeTriangles(ctx, field, vertices, indices, areas, step))
        fail(label + "triangle rasterization failed");
    }
    rasterize(positions, triangles, ledgeVertices);
    for (const patch of local) {
      const { vertices, indices } = patchMesh(patch);
      rasterize(vertices, indices, patch.source.limited);
    }
    if (!tileWork) return;
    filterLowHangingWalkableObstacles(field, step);
    if (hasLedges) filterLocalLedges(field, clearance, step, limit);
    else filterLedgeSpans(field, clearance, step);
    filterWalkableLowHeightSpans(field, clearance);
    const compact = buildCompactHeightfield(ctx, clearance, step, field);
    erodeWalkableArea(erosion, compact);
    buildDistanceField(compact);
    if (!buildRegions(ctx, compact, border, 8, 20)) fail(label + "region generation failed");
    const contours = buildContours(
      ctx,
      compact,
      0.85,
      12,
      ContourBuildFlags.CONTOUR_TESS_WALL_EDGES,
    );
    // Keep the border points sampled on the shared grid. The flag marks vertices for removal.
    for (const contour of contours.contours) {
      for (let i = 3; i < contour.vertices.length; i += 4)
        contour.vertices[i] = contour.vertices[i]! & ~BORDER_VERTEX;
    }
    const polygons = buildPolyMesh(ctx, contours, 6);
    const failTile = (reason: string) => fail(label + reason);
    splitConcavePolygons(polygons, failTile);
    for (let i = 0; i < polygons.nPolys; i++) {
      polygons.areas[i] = 0;
      polygons.flags[i] = 1;
    }
    if (polygons.nPolys >= 32768 || mesh.nodes.length + polygons.nPolys > MAX_GROUND_POLYGONS)
      fail(label + "polygon capacity exceeded");
    markOverlappingRegions(polygons, compact);
    // Sample the outline through a change of grade. Interior probes cannot split a shared edge.
    const detail = buildPolyMeshDetail(ctx, polygons, compact, 4 * cellSize, 1.25 * cellHeight);
    // Only the temporary faces are replaced. Surface all other sampling and raster issues.
    for (const log of ctx.logs) {
      if (log.type === BuildContextLogType.INFO) continue;
      if (
        log.type === BuildContextLogType.WARNING &&
        log.message.startsWith("delaunayHull: Removing dangling face ")
      )
        continue;
      fail(label + log.message);
    }
    if (!polygons.nPolys) return;
    const base = polyMeshToTilePolys(polygons);
    triangulateSamples(detail, base.polys, polygons.regions, compact, failTile);
    const samples = polyMeshDetailToTileDetailMesh(base.polys, detail);
    // navcat offsets detail samples by an extra cell, but reuses the unshifted
    // contour for the tile. Keep both in the same heightfield frame.
    for (let i = 1; i < samples.detailVertices.length; i += 3)
      samples.detailVertices[i] = samples.detailVertices[i]! - cellHeight;
    addTile(
      mesh,
      buildTile({
        ...base,
        ...samples,
        bounds: polygons.bounds,
        tileX,
        tileY,
        tileLayer: 0,
        cellSize,
        cellHeight,
        walkableHeight: height,
        walkableRadius: radius,
        walkableClimb: climb,
      }),
    );
  }
  for (let x = 0; x < columns; x++) for (let z = 0; z < rows; z++) bakeTile(x, z);
  if (!mesh.nodes.length) fail("no walkable ground for profile");
  return { mesh, bounds, terrainHash };
}
