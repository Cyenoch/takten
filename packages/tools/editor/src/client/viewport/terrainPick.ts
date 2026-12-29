import type { TerrainStroke } from "@takten/graphics3d/authoring";
import { v2, type Heightfield3D, type Vec2 } from "@takten/math";
import { screenRay3D, type View3D } from "@takten/render";
import { BackSide, Box3, FrontSide, Ray, Vector3, type BufferAttribute, type Mesh } from "three";

interface Tile {
  readonly field: Heightfield3D;
  readonly bounds: NonNullable<TerrainStroke["bounds"]>;
  readonly stride: number;
}

// Height edits preserve X/Z and indices. Packed levels share an index buffer but use separate windows.
const levels = new WeakMap<BufferAttribute["array"], Map<string, number[][]>>();

/** A reduced level retains a fine rim and fans at its seams. Index the actual triangles
 * once in blocks of the source grid. Never cache their heights or morph weights. */
function reducedCells(
  mesh: Mesh,
  { field, bounds }: Tile,
  step: number,
  rows: number,
  end: number,
) {
  const { index, drawRange } = mesh.geometry;
  const indices = index!.array;
  let windows = levels.get(indices);
  if (!windows) levels.set(indices, (windows = new Map()));
  const key = [
    drawRange.start,
    end,
    field.columns,
    field.rows,
    field.width,
    field.depth,
    bounds.x,
    bounds.z,
    step,
    rows,
  ].join(",");
  const found = windows.get(key);
  if (found) return found;
  const cells: number[][] = [];
  const positions = mesh.geometry.getAttribute("position");
  const column = (i: number) =>
    Math.round((positions.getX(i) / field.width + 0.5) * field.columns) - bounds.x;
  const row = (i: number) =>
    Math.round((positions.getZ(i) / field.depth + 0.5) * field.rows) - bounds.z;
  for (let i = drawRange.start; i < end; i += 3) {
    const a = indices[i]!,
      b = indices[i + 1]!,
      c = indices[i + 2]!;
    const ax = column(a),
      bx = column(b),
      cx = column(c);
    const az = row(a),
      bz = row(b),
      cz = row(c);
    const x0 = Math.floor(Math.min(ax, bx, cx) / step);
    const z0 = Math.floor(Math.min(az, bz, cz) / step);
    const x1 = Math.ceil(Math.max(ax, bx, cx) / step);
    const z1 = Math.ceil(Math.max(az, bz, cz) / step);
    for (let x = x0; x < x1; x++)
      for (let z = z0; z < z1; z++) (cells[x * rows + z] ??= []).push(i);
  }
  windows.set(key, cells);
  return cells;
}

/** Walk only the parts of the displayed tile crossed by the ray, in terrain-local metres. */
export function terrainHit(mesh: Mesh, camera: View3D, pixel: Vec2, tile: Tile) {
  const screen = screenRay3D(camera, pixel.x, pixel.y);
  const { geometry, material, matrixWorld } = mesh;
  const { index, drawRange, boundingBox } = geometry;
  if (
    !screen ||
    !index ||
    !matrixWorld.determinant() ||
    Array.isArray(material) ||
    !material.visible
  )
    return;
  const { near, far } = screen;
  const end = Math.min(index.count, drawRange.start + drawRange.count);
  const count = end - drawRange.start;
  if (count <= 0) return;
  const { field, bounds } = tile;
  const width = bounds.endX - bounds.x;
  const depth = bounds.endZ - bounds.z;
  const regular = tile.stride === 1 && count === 6 * width * depth;
  const step = regular ? 1 : Math.ceil(Math.sqrt((6 * width * depth) / count)) * 2;
  const rows = Math.ceil(depth / step);
  const cells = regular ? undefined : reducedCells(mesh, tile, step, rows, end);
  const xAt = (i: number) =>
    (Math.min(bounds.x + i * step, bounds.endX) / field.columns - 0.5) * field.width;
  const zAt = (i: number) =>
    (Math.min(bounds.z + i * step, bounds.endZ) / field.rows - 0.5) * field.depth;
  const origin = new Vector3().copy(screen.origin);
  const ray = new Ray(origin.clone(), new Vector3().copy(screen.direction)).applyMatrix4(
    matrixWorld.clone().invert(),
  );
  const box = new Box3();
  box.min.y = boundingBox?.min.y ?? -Infinity;
  box.max.y = boundingBox?.max.y ?? Infinity;
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3(),
    at = new Vector3();
  const indices = index.array;
  const side = material.side;
  let closest = Infinity;
  let hit: { x: number; z: number } | undefined;

  function face(i: number) {
    mesh.getVertexPosition(indices[i]!, a);
    mesh.getVertexPosition(indices[i + 1]!, b);
    mesh.getVertexPosition(indices[i + 2]!, c);
    const point =
      side === BackSide
        ? ray.intersectTriangle(c, b, a, true, at)
        : ray.intersectTriangle(a, b, c, side === FrontSide, at);
    if (!point) return;
    const distance = a.copy(point).applyMatrix4(matrixWorld).distanceTo(origin);
    if (distance < near || distance > far || distance >= closest) return;
    closest = distance;
    hit = { x: point.x, z: point.z };
  }

  function visit(x: number, z: number, endX: number, endZ: number) {
    box.min.x = Math.fround(xAt(x));
    box.min.z = Math.fround(zAt(z));
    box.max.x = Math.fround(xAt(endX));
    box.max.z = Math.fround(zAt(endZ));
    if (!ray.intersectsBox(box)) return;
    if (endX - x > 1 && endX - x >= endZ - z) {
      const mid = Math.floor((x + endX) / 2);
      visit(x, z, mid, endZ);
      visit(mid, z, endX, endZ);
    } else if (endZ - z > 1) {
      const mid = Math.floor((z + endZ) / 2);
      visit(x, z, endX, mid);
      visit(x, mid, endX, endZ);
    } else {
      const cell = x * rows + z;
      if (cells) {
        for (const i of cells[cell] ?? []) face(i);
      } else {
        // heightfieldMesh emits the two faces of each full-resolution cell in X-major order.
        const first = drawRange.start + cell * 6;
        face(first);
        face(first + 3);
      }
    }
  }
  const columns = Math.ceil(width / step);
  visit(0, 0, columns, rows);
  if (!hit) return;
  // The drawn float32 perimeter can extend slightly beyond the authored rectangle.
  return { x: v2.clamp(hit.x, xAt(0), xAt(columns)), z: v2.clamp(hit.z, zAt(0), zAt(rows)) };
}
