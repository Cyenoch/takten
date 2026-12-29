import { affine3D, type Affine3D } from "@takten/math";
import { supportHeight3D, type SupportPlane3D } from "./support";

export interface BuildingPart3D {
  readonly id: string;
  readonly building: string;
  readonly floor: number;
}

export interface BuildingSlab3D extends BuildingPart3D {
  readonly kind: "floor" | "roof";
  /** Unit X/Z square centered at local Y = 0, transformed into world space. */
  readonly basis: Readonly<Affine3D>;
}

export interface BuildingRect3D {
  readonly x: number;
  readonly z: number;
  readonly w: number;
  readonly d: number;
}

/** World X/Z bounds with the inverse projected axes for an oblique parallelogram. */
export interface Footprint3D extends BuildingRect3D {
  readonly shape?: Readonly<Affine3D>;
}

/** Project the two horizontal edges of a transformed unit square. */
export function footprint3D(basis: Readonly<Affine3D>, id: string): Footprint3D {
  const { m00, m02, m20, m22, m03: x, m23: z } = basis;
  const w = Math.abs(m00) + Math.abs(m02);
  const d = Math.abs(m20) + Math.abs(m22);
  const projected = { ...affine3D.identity(), m00, m02, m20, m22 };
  const shape = affine3D.tryInvert(projected, projected);
  if (!shape || !Number.isFinite(x) || !Number.isFinite(z))
    throw new Error("[graphics3D] " + id + ": invalid X/Z footprint");
  if ((!m02 && !m20) || (!m00 && !m22)) return { x, z, w, d };
  return { x, z, w, d, shape };
}

/** Strict boundary. Add a world-space margin to include a seam or a walker radius. */
export function containsFootprint3D(box: Footprint3D, x: number, z: number, margin = 0) {
  const dx = x - box.x;
  const dz = z - box.z;
  if (Math.abs(dx) >= box.w / 2 + margin || Math.abs(dz) >= box.d / 2 + margin) return false;
  const m = box.shape;
  if (!m) return true;
  return (
    Math.abs(m.m00 * dx + m.m02 * dz) < 0.5 + margin * Math.sqrt(m.m00 ** 2 + m.m02 ** 2) &&
    Math.abs(m.m20 * dx + m.m22 * dz) < 0.5 + margin * Math.sqrt(m.m20 ** 2 + m.m22 ** 2)
  );
}

/** Test the two box axes and the segment normal. Touching a jamb counts as a crossing. */
export function crossesFootprint3D(
  box: Footprint3D,
  startX: number,
  startZ: number,
  endX: number,
  endZ: number,
  margin = 0,
) {
  const a = startX - box.x;
  const b = startZ - box.z;
  const u = endX - startX;
  const v = endZ - startZ;
  if (
    Math.abs(2 * a + u) > box.w + 2 * margin + Math.abs(u) + 2e-12 ||
    Math.abs(2 * b + v) > box.d + 2 * margin + Math.abs(v) + 2e-12
  )
    return false;
  const m = box.shape;
  const x = m ? m.m00 * a + m.m02 * b : a;
  const z = m ? m.m20 * a + m.m22 * b : b;
  const dx = m ? m.m00 * u + m.m02 * v : u;
  const dz = m ? m.m20 * u + m.m22 * v : v;
  const halfX =
    1e-12 + (m ? 0.5 + margin * Math.sqrt(m.m00 ** 2 + m.m02 ** 2) : box.w / 2 + margin);
  const halfZ =
    1e-12 + (m ? 0.5 + margin * Math.sqrt(m.m20 ** 2 + m.m22 ** 2) : box.d / 2 + margin);
  return (
    Math.abs(2 * x + dx) <= 2 * halfX + Math.abs(dx) &&
    Math.abs(2 * z + dz) <= 2 * halfZ + Math.abs(dz) &&
    Math.abs(x * dz - z * dx) <= halfX * Math.abs(dz) + halfZ * Math.abs(dx)
  );
}

/** Place a local rectangle on a building floor, preserving shear and parent tilt. */
export function slabBasis3D(parent: Readonly<Affine3D>, rect: BuildingRect3D, height: number) {
  const basis = {
    ...affine3D.identity(),
    m00: rect.w,
    m22: rect.d,
    m03: rect.x,
    m13: height,
    m23: rect.z,
  };
  return affine3D.multiply(basis, parent, basis);
}

function subtract(panel: BuildingRect3D, hole: BuildingRect3D, pieces: BuildingRect3D[]) {
  const west = panel.x - panel.w / 2,
    east = panel.x + panel.w / 2;
  const north = panel.z - panel.d / 2,
    south = panel.z + panel.d / 2;
  const left = Math.max(west, hole.x - hole.w / 2),
    right = Math.min(east, hole.x + hole.w / 2);
  const back = Math.max(north, hole.z - hole.d / 2),
    front = Math.min(south, hole.z + hole.d / 2);
  if (left >= right || back >= front) {
    pieces.push(panel);
    return;
  }
  if (west < left) pieces.push({ ...panel, x: (west + left) / 2, w: left - west });
  if (east > right) pieces.push({ ...panel, x: (right + east) / 2, w: east - right });
  const x = (left + right) / 2,
    w = right - left;
  if (north < back) pieces.push({ x, w, z: (north + back) / 2, d: back - north });
  if (south > front) pieces.push({ x, w, z: (front + south) / 2, d: south - front });
}

function validRect(rect: BuildingRect3D) {
  return (
    rect.w > 0 &&
    rect.d > 0 &&
    Number.isFinite(rect.w) &&
    Number.isFinite(rect.d) &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.z)
  );
}

/** One bounded support with physical panels split around local rectangular openings. */
export function buildingPlane3D(
  part: BuildingPart3D & { readonly material: string; readonly kind: SupportPlane3D["kind"] },
  parent: Readonly<Affine3D>,
  rect: BuildingRect3D,
  height: number,
  holes: readonly BuildingRect3D[] = [],
) {
  const { id, building, floor } = part;
  const local = affine3D.tryInvert(affine3D.identity(), parent);
  if (
    !local ||
    !Number.isFinite(supportHeight3D(local, height, rect.x, rect.z)) ||
    !validRect(rect)
  )
    throw new Error("[graphics3D] " + id + ": invalid support plane");
  let panels = [rect];
  for (const hole of holes) {
    if (!validRect(hole)) throw new Error("[graphics3D] " + id + ": invalid floor opening");
    const pieces: BuildingRect3D[] = [];
    for (const panel of panels) subtract(panel, hole, pieces);
    panels = pieces;
  }
  const basis = slabBasis3D(parent, rect, height);
  const bounds = footprint3D(basis, id);
  const slabs: BuildingSlab3D[] = panels.map((panel, index) => ({
    id: panel === rect ? id : id + "/" + index,
    building,
    floor,
    kind: "floor",
    basis: panel === rect ? basis : slabBasis3D(parent, panel, height),
  }));
  const patches = holes.length ? slabs.map((slab) => footprint3D(slab.basis, slab.id)) : [bounds];
  function contains(x: number, z: number) {
    for (const patch of patches) if (containsFootprint3D(patch, x, z, 1e-10)) return true;
    return false;
  }
  return { ...part, ...bounds, local, height, slabs, contains };
}
