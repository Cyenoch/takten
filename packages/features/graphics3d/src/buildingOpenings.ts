import type { ComponentSnapshot } from "@takten/ecs";
import { affine3D, type Affine3D, type Vec3 } from "@takten/math";
import { presentationTransform3D, type SceneData } from "@takten/scene/runtime";
import { interiorFaces3D, type Opening3D } from "./components";

export type OpeningRect3D = Readonly<
  Omit<ComponentSnapshot<typeof Opening3D.schema>, "from" | "to">
>;

export interface InteriorPlacement3D {
  readonly id: string;
  readonly basis: Readonly<Affine3D>;
  readonly skyVisibility: number;
}

export interface OpeningPlacement3D extends OpeningRect3D {
  readonly id: string;
  readonly from: string;
  readonly to?: string;
  /** XY spans the opening. Local +Z points out of the source interior. */
  readonly basis: Readonly<Affine3D>;
}

/** Shared by indoor lighting, portal culling and physical opening placement. */
export function openingBounds3D(
  min: Vec3,
  max: Vec3,
  index: number,
  u = 0,
  v = 0,
  width = 1,
  height = 1,
) {
  const axis = index >> 1;
  const fixed = (index & 1) - 0.5;
  const a = width * 0.5,
    b = height * 0.5;
  min.x = axis === 0 ? fixed : u - a;
  max.x = axis === 0 ? fixed : u + a;
  min.y = axis === 1 ? fixed : axis === 0 ? u - a : v - b;
  max.y = axis === 1 ? fixed : axis === 0 ? u + a : v + b;
  min.z = axis === 2 ? fixed : v - b;
  max.z = axis === 2 ? fixed : v + b;
  return axis;
}

/** Compose an Opening3D face in the same normalized XYZ order as the indoor passes. */
export function openingBasis3D(
  interior: Readonly<Affine3D>,
  rect: Omit<OpeningRect3D, "skyReach">,
) {
  const { u, v, width, height } = rect;
  const index = interiorFaces3D.indexOf(rect.face);
  const min = { x: 0, y: 0, z: 0 },
    max = { x: 0, y: 0, z: 0 };
  const axis = openingBounds3D(min, max, index, u, v, width, height);
  const side = index % 2 ? 1 : -1;
  const basis = {
    m00: axis === 0 ? 0 : width,
    m01: 0,
    m02: axis === 0 ? side : 0,
    m03: (min.x + max.x) / 2,
    m10: axis === 0 ? width : 0,
    m11: axis === 2 ? height : 0,
    m12: axis === 1 ? side : 0,
    m13: (min.y + max.y) / 2,
    m20: 0,
    m21: axis === 2 ? 0 : height,
    m22: axis === 2 ? side : 0,
    m23: (min.z + max.z) / 2,
  };
  return affine3D.multiply(basis, interior, basis);
}

/** The aperture must fit on the destination face with its local +Z pointing inside. */
export function openingFace3D(aperture: Readonly<Affine3D>, inverse: Readonly<Affine3D>) {
  const m = affine3D.multiply(affine3D.identity(), inverse, aperture);
  const axes = [
    [m.m00, m.m01, m.m02, m.m03],
    [m.m10, m.m11, m.m12, m.m13],
    [m.m20, m.m21, m.m22, m.m23],
  ] as const;
  let face: OpeningRect3D["face"] | undefined;
  for (const [axis, [u, v, direction, center]] of axes.entries()) {
    const half = 0.5 * (Math.abs(u) + Math.abs(v));
    if (Math.fround(Math.abs(center) + half) > 0.5) return;
    if (Math.fround(Math.abs(center) - half) === 0.5 && direction * center < 0)
      face = interiorFaces3D[2 * axis + Number(center > 0)];
  }
  return face;
}

/** Resolve the entire immutable presentation plan before camera selection or asset loading. */
export function buildingInteriors3D(scene: SceneData) {
  const rooms: InteriorPlacement3D[] = [];
  const openings: OpeningPlacement3D[] = [];
  const entities = scene.presentation?.entities ?? [];
  const byIndex = new Map<number, InteriorPlacement3D>();
  for (const [index, { id, components }] of entities.entries()) {
    const room = components.Interior3D;
    if (!room) continue;
    const basis = presentationTransform3D(scene, index);
    if (!affine3D.isInvertible(basis))
      throw new Error(scene.file + ": " + id + " has an invalid interior basis");
    const placement = { id, basis, skyVisibility: Number(room.skyVisibility) };
    rooms.push(placement);
    byIndex.set(index, placement);
  }
  for (const { id, components } of entities) {
    const opening = components.Opening3D;
    if (!opening) continue;
    const from = byIndex.get(opening.from as number);
    const to = byIndex.get(opening.to as number);
    if (!from || (opening.to != null && !to) || from === to)
      throw new Error(scene.file + ": " + id + " requires distinct Interior3D endpoints");
    const rect = {
      face: opening.face as OpeningRect3D["face"],
      u: Number(opening.u),
      v: Number(opening.v),
      width: Number(opening.width),
      height: Number(opening.height),
      skyReach: Number(opening.skyReach),
    };
    openings.push({
      id,
      from: from.id,
      to: to?.id,
      ...rect,
      basis: openingBasis3D(from.basis, rect),
    });
  }
  return { rooms, openings };
}
