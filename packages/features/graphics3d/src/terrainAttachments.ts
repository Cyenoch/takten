import {
  affine3D,
  heightfieldChangeBounds,
  heightfieldWorldY,
  type Affine3D,
  type Heightfield3D,
  type Vec3,
} from "@takten/math";
import { presentationTransform3D, type SceneData } from "@takten/scene/runtime";

import {
  supportHeight3D,
  supportPlaneY,
  type SupportTerrain3D,
  type SupportPlane3D,
} from "./support";

type Sample = { x: number; z: number; y: number | undefined };
export interface AttachmentSurface3D extends Pick<
  SupportTerrain3D,
  "field" | "local" | "contains"
> {
  /** Additional physical supports for these anchors, such as a bridge over the survey. */
  readonly planes?: readonly SupportPlane3D[];
}
type Matrix = Readonly<Affine3D>;
const fields = Object.keys(affine3D.identity()) as (keyof Affine3D)[];

// A tilted edit may introduce a second intersection above a previously remote
// foot. Bound the world projection of the old AND new triangles in the patch.
function affected(
  previous: Heightfield3D,
  field: Heightfield3D,
  local: Matrix,
  bounds: { x0: number; z0: number; x1: number; z1: number },
) {
  const { width, depth, columns, rows } = field;
  const x0 = Math.max(0, bounds.x0),
    x1 = Math.min(columns, bounds.x1);
  const z0 = Math.max(0, bounds.z0),
    z1 = Math.min(rows, bounds.z1);
  // The vertical query accepts roundoff along a transformed edge. The
  // invalidation region must include those same contacts after inversion.
  const pad = 64 * Number.EPSILON;
  if (local.m01 === 0 && local.m21 === 0) {
    return ({ x, z }: Sample) => {
      const u = ((local.m00 * x + local.m02 * z + local.m03) / width + 0.5) * columns;
      const v = ((local.m20 * x + local.m22 * z + local.m23) / depth + 0.5) * rows;
      const du =
        pad *
        columns *
        (1 + (Math.abs(local.m00 * x) + Math.abs(local.m02 * z) + Math.abs(local.m03)) / width);
      const dv =
        pad *
        rows *
        (1 + (Math.abs(local.m20 * x) + Math.abs(local.m22 * z) + Math.abs(local.m23)) / depth);
      return u >= x0 - du && u <= x1 + du && v >= z0 - dv && v <= z1 + dv;
    };
  }
  const pose = affine3D.invert(affine3D.identity(), local);
  let left = Infinity,
    right = -Infinity,
    back = Infinity,
    front = -Infinity;
  for (const source of [previous, field]) {
    for (let i = x0; i <= x1; i++) {
      for (let j = z0; j <= z1; j++) {
        const x = (i / columns - 0.5) * width;
        const z = (j / rows - 0.5) * depth;
        const y = source.heights[i * (rows + 1) + j]!;
        const px = pose.m00 * x + pose.m01 * y + pose.m02 * z + pose.m03;
        const pz = pose.m20 * x + pose.m21 * y + pose.m22 * z + pose.m23;
        left = Math.min(left, px);
        right = Math.max(right, px);
        back = Math.min(back, pz);
        front = Math.max(front, pz);
      }
    }
  }
  const dx = pad * Math.max(Math.abs(left), Math.abs(right), Math.abs(pose.m03), width);
  const dz = pad * Math.max(Math.abs(back), Math.abs(front), Math.abs(pose.m23), depth);
  return ({ x, z }: Sample) =>
    x >= left - dx && x <= right + dx && z >= back - dz && z <= front + dz;
}

function supportCarrier(scene: SceneData, tile: string) {
  const plan = scene.presentation;
  let index = plan?.entities.findIndex((entity) => entity.id === tile) ?? -1;
  if (!plan || index < 0)
    throw new Error(`[graphics3D] ${scene.file}: unknown support part "${tile}"`);
  while (plan.entities[index]!.parent >= 0) index = plan.entities[index]!.parent;
  const root = plan.links[index]!;
  return root.kind === "anchor"
    ? { id: root.source, origin: presentationTransform3D(scene, index) }
    : undefined;
}

/**
 * Compile terrain-relative offsets for one occurrence of an authored scene.
 * Supply the tile's presentation ID, or omit it for a world-space survey.
 * Each foot is expressed in its own anchor's coordinates. Include additional
 * support parts when a deck shares a transformed ancestor with the props.
 */
export function terrainAttachments3D(
  scene: SceneData,
  tile?: string,
  feet?: Readonly<Record<string, Readonly<Vec3>>>,
  supportParts: readonly string[] = [],
) {
  const parts = new Map(scene.entities.map((part) => [part.id, part]));
  const carriers = new Map<string, { id: string; origin: Affine3D }>();
  const references = new Map<string, string>();
  for (const id of tile === undefined ? supportParts : [tile, ...supportParts]) {
    const carrier = supportCarrier(scene, id);
    if (!carrier) continue;
    carriers.set(id, carrier);
    // Do not attach the support to itself. A grouping node without a
    // transform inherits the plane above it.
    for (let part = parts.get(carrier.id); part; part = scene.entities[part.parent]) {
      if (part.components.Transform3D) references.set(part.id, part.id);
    }
  }
  const anchors: string[] = [];
  for (const link of scene.presentation?.links ?? []) {
    if (link.kind !== "anchor" || references.get(link.source) === link.source) continue;
    const part = parts.get(link.source);
    if (!part?.components.StaticTransform3D) continue;
    anchors.push(link.source);
    if (!carriers.size) continue;
    for (let at = scene.entities[part.parent]; at; at = scene.entities[at.parent]) {
      const reference = references.get(at.id);
      if (reference) {
        references.set(part.id, reference);
        break;
      }
    }
  }

  let previous: { field: Heightfield3D; local: Matrix } | undefined;
  let samples = new Map<string, Sample>();

  function offsets(terrain: AttachmentSurface3D, basis: (id: string) => Matrix) {
    const { field, local } = terrain;
    const prior = previous;
    if (!prior || fields.some((key) => prior.local[key] !== local[key])) {
      samples = new Map();
    } else {
      const change = heightfieldChangeBounds(prior.field, field);
      if (change === "all") samples = new Map();
      else if (change) {
        const dirty = affected(prior.field, field, local, change);
        const kept = new Map<string, Sample>();
        for (const [id, sample] of samples) if (!dirty(sample)) kept.set(id, sample);
        samples = kept;
      }
    }
    previous = { field, local: { ...local } };
    const current = samples;
    const planes = new Map<string, Matrix>();
    return (id: string, world: Matrix) => {
      const reference = references.get(id);
      if (reference === id) return 0;
      const foot = feet?.[id];
      const x =
        world.m03 + (foot ? world.m00 * foot.x + world.m01 * foot.y + world.m02 * foot.z : 0);
      const z =
        world.m23 + (foot ? world.m20 * foot.x + world.m21 * foot.y + world.m22 * foot.z : 0);
      if (terrain.contains && !terrain.contains(x, z)) return 0;
      let hit = current.get(id);
      if (!hit || hit.x !== x || hit.z !== z) {
        hit = { x, z, y: heightfieldWorldY(field, local, x, z) };
        current.set(id, hit);
      }
      let level = hit.y;
      if (terrain.planes) {
        for (const plane of terrain.planes) {
          const y = supportPlaneY(plane, x, z);
          if (y !== undefined && (level === undefined || y > level)) level = y;
        }
      }
      if (level === undefined) return 0;
      let plane = 0;
      if (reference) {
        let inverse = planes.get(reference);
        if (!inverse) {
          inverse = affine3D.invert(affine3D.identity(), basis(reference));
          planes.set(reference, inverse);
        }
        const y = supportHeight3D(inverse, 0, world.m03, world.m23);
        if (y === undefined) return 0;
        plane = y;
      }
      // Keep the authored origin's rise above its common parent. The local
      // foot may itself move vertically when its anchor rotates or scales.
      const rise = foot ? world.m10 * foot.x + world.m11 * foot.y + world.m12 * foot.z : 0;
      return level - plane - rise;
    };
  }
  return { carriers, anchors, offsets };
}
