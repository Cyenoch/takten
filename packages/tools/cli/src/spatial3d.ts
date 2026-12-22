import { affine3D, type Affine3D } from "@takten/math";
import type { View3D } from "@takten/render";

interface SpatialEntity {
  readonly id: string;
  readonly pose?: Affine3D;
  readonly parent: string | null;
  readonly components: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface Bounds3D {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

export interface SpatialPose {
  readonly matrix: Affine3D;
  readonly source: "Primitive3D" | "Billboard3D" | "Model3D" | "Transform3D";
  readonly bounds: Bounds3D | null;
}

function shapeBounds({ components }: SpatialEntity, matrix: Affine3D): SpatialPose {
  const { Primitive3D, Model3D, Billboard3D } = components;
  // Model descriptors do not yet guarantee a bound covering skins, morphs and animated nodes.
  if (Model3D) return { matrix, source: "Model3D", bounds: null };
  const { m03: x, m13: y, m23: z } = matrix;
  let dx = 0,
    dy = 0,
    dz = 0;
  let source: SpatialPose["source"] = "Transform3D";
  if (Primitive3D) {
    source = "Primitive3D";
    const plane = Primitive3D.kind === "plane";
    // Half-extents of the unit local box after rotation, inherited scale and shear.
    const radius = (a: number, b: number, c: number) =>
      (Math.abs(a) + Math.abs(b) + (plane ? 0 : Math.abs(c))) / 2;
    dx = radius(matrix.m00, matrix.m01, matrix.m02);
    dy = radius(matrix.m10, matrix.m11, matrix.m12);
    dz = radius(matrix.m20, matrix.m21, matrix.m22);
  } else if (Billboard3D) {
    source = "Billboard3D";
    // A camera-facing quad can rotate between views. Its diagonal encloses every orientation.
    dx = dy = dz = Math.hypot(Number(Billboard3D.width ?? 1), Number(Billboard3D.height ?? 1)) / 2;
  }
  return {
    matrix,
    source,
    bounds: { minX: x - dx, minY: y - dy, minZ: z - dz, maxX: x + dx, maxY: y + dy, maxZ: z + dz },
  };
}

/** Both resolved prefab parts and live ChildOf chains are sampled at the current step. */
export function spatialPoses(
  entities: ReadonlyMap<string, SpatialEntity>,
): Map<string, SpatialPose> {
  const poses = new Map<string, SpatialPose>();
  const resolving = new Set<string>();
  function matrixOf(entity: SpatialEntity): Affine3D {
    const cached = poses.get(entity.id);
    if (cached) return cached.matrix;
    if (entity.pose) {
      poses.set(entity.id, shapeBounds(entity, entity.pose));
      return entity.pose;
    }
    if (resolving.has(entity.id)) throw new Error(`[query] cyclic parent at "${entity.id}"`);
    resolving.add(entity.id);
    const parent = entity.parent !== null ? entities.get(entity.parent) : undefined;
    const matrix = parent ? matrixOf(parent) : affine3D.identity();
    resolving.delete(entity.id);
    const fields = entity.components.Transform3D;
    if (!fields) return matrix;
    const local = affine3D.fromTRS(
      affine3D.identity(),
      affine3D.normalizeRotation({
        x: 0,
        y: 0,
        z: 0,
        qx: 0,
        qy: 0,
        qz: 0,
        qw: 1,
        scaleX: 1,
        scaleY: 1,
        scaleZ: 1,
        ...fields,
      }),
    );
    const world = affine3D.multiply(local, matrix, local);
    poses.set(entity.id, shapeBounds(entity, world));
    return world;
  }
  for (const entity of entities.values()) {
    if (entity.components.Transform3D) matrixOf(entity);
  }
  return poses;
}

export function unionBounds3D(boxes: readonly Bounds3D[]): Bounds3D | null {
  if (!boxes.length) return null;
  return boxes.reduce((a, b) => ({
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    minZ: Math.min(a.minZ, b.minZ),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
    maxZ: Math.max(a.maxZ, b.maxZ),
  }));
}

/** Reject only when all eight corners lie outside the same clip plane. */
export function frustumIntersects(view: View3D) {
  const inverse = affine3D.invert(affine3D.identity(), view.pose);
  const { projection, viewport } = view;
  const aspect = viewport.width / viewport.height;
  const slope = projection.kind === "perspective" ? Math.tan(projection.fovY / 2) : 0;
  return (box: Bounds3D) => {
    let planes = 0;
    for (const x of [box.minX, box.maxX]) {
      for (const y of [box.minY, box.maxY]) {
        for (const z of [box.minZ, box.maxZ]) {
          const point = affine3D.transformPoint({ x, y, z }, inverse, { x, y, z });
          const depth = -point.z;
          const halfY = projection.kind === "perspective" ? slope * depth : projection.height / 2;
          const halfX = halfY * aspect;
          if (depth >= projection.near) planes |= 1;
          if (depth <= projection.far) planes |= 2;
          if (point.x >= -halfX) planes |= 4;
          if (point.x <= halfX) planes |= 8;
          if (point.y >= -halfY) planes |= 16;
          if (point.y <= halfY) planes |= 32;
          if (planes === 63) return true;
        }
      }
    }
    return false;
  };
}
