import type {
  RawShape,
  RawRotation,
  RawVector,
} from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import type { EntityId } from "@takten/ecs";
import { affine3D, type Quaternion, type Vec3 } from "@takten/math";
import type {
  CastHit3D,
  OverlapHit3D,
  PhysicsQueries3D,
  QueryFilter3D,
  QueryPose3D,
  QueryShape3D,
} from "@takten/physics3d";

import type { Native } from "./native";

function finite(field: string, value: number) {
  if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
    throw new Error(`[physics3d] query ${field} must be a finite float32`);
  }
}

function positive(field: string, value: number) {
  finite(field, value);
  if (Math.fround(value) <= 0) throw new Error(`[physics3d] query ${field} must be positive`);
  return value;
}

function directionOf({ x, y, z }: Vec3, distance: number) {
  finite("distance", distance);
  if (distance < 0) throw new Error("[physics3d] query distance must be nonnegative");
  finite("direction.x", x);
  finite("direction.y", y);
  finite("direction.z", z);
  const length = Math.sqrt(x * x + y * y + z * z);
  if (!length) throw new Error("[physics3d] query direction must be nonzero");
  return { x: x / length, y: y / length, z: z / length };
}

function primitive({ raw: { RawShape } }: Native, shape: QueryShape3D): RawShape {
  switch (shape.shape) {
    case "sphere":
      return RawShape.ball(positive("radius", shape.radius));
    case "box":
      return RawShape.cuboid(
        positive("hx", shape.hx),
        positive("hy", shape.hy),
        positive("hz", shape.hz),
      );
    case "capsule":
      return RawShape.capsule(
        positive("halfHeight", shape.halfHeight),
        positive("radius", shape.radius),
      );
    case "cylinder":
      return RawShape.cylinder(
        positive("halfHeight", shape.halfHeight),
        positive("radius", shape.radius),
      );
    default:
      throw new Error("[physics3d] invalid query shape");
  }
}

/** Conservative radius encloses every orientation throughout the linear sweep. */
function radius(shape: QueryShape3D) {
  switch (shape.shape) {
    case "box":
      return Math.sqrt(shape.hx * shape.hx + shape.hy * shape.hy + shape.hz * shape.hz);
    case "sphere":
      return shape.radius;
    case "capsule":
      return shape.halfHeight + shape.radius;
    case "cylinder":
      return Math.sqrt(shape.radius * shape.radius + shape.halfHeight * shape.halfHeight);
  }
}

function excluded(filter: QueryFilter3D["exclude"], collider: EntityId, body: EntityId) {
  if (typeof filter === "number") return filter === collider || filter === body;
  return filter?.includes(collider) || filter?.includes(body);
}

function ordered(a: CastHit3D, b: CastHit3D) {
  return a.distance - b.distance || a.collider - b.collider;
}

export function vector(buffer: Float32Array, index = 0): Vec3 {
  return { x: buffer[index]!, y: buffer[index + 1]!, z: buffer[index + 2]! };
}

export function matrix(pose: Vec3 & Quaternion) {
  return affine3D.fromTRS(affine3D.identity(), { ...pose, scaleX: 1, scaleY: 1, scaleZ: 1 });
}

export class Queries implements PhysicsQueries3D {
  private readonly buffer = new Float32Array(13);

  constructor(
    private readonly native: Native,
    private readonly source: "committed" | "preview" = "committed",
  ) {}

  colliderPose(handle: number) {
    const { colliders } = this.native;
    const buffer = this.buffer;
    colliders.coTranslation(handle, buffer);
    const position = vector(buffer);
    colliders.coRotation(handle, buffer);
    return { ...position, qx: buffer[0]!, qy: buffer[1]!, qz: buffer[2]!, qw: buffer[3]! };
  }

  candidates(
    origin: Vec3,
    unit: Vec3,
    distance: number,
    extent: number,
    filter: QueryFilter3D,
    visit: (handle: number, hit: OverlapHit3D) => void,
  ) {
    const { colliders, colliderIds, owners } = this.native;
    const { layers = 0xffff, mask = 0xffff } = filter;
    if (
      !Number.isInteger(layers) ||
      (layers & 0xffff) !== layers ||
      !Number.isInteger(mask) ||
      (mask & 0xffff) !== mask
    ) {
      throw new Error("[physics3d] query layers and mask must be unsigned 16-bit integers");
    }
    // Rapier populates the broad phase during a solver step. Edit scenes never take one.
    const handles =
      this.source === "preview"
        ? colliderIds.keys()
        : this.broadPhaseHandles(origin, unit, distance, extent);
    for (const handle of handles) {
      const collider = colliderIds.get(handle)!;
      const body = owners.get(collider)!;
      if (excluded(filter.exclude, collider, body)) continue;
      const sensor = colliders.coIsSensor(handle);
      if (sensor && !filter.sensors) continue;
      const groups = colliders.coCollisionGroups(handle);
      if ((groups >>> 16) & layers && groups & mask) visit(handle, { collider, body, sensor });
    }
  }

  private broadPhaseHandles(origin: Vec3, unit: Vec3, distance: number, extent: number) {
    const { raw, colliders, broadPhase, narrowPhase, bodies } = this.native;
    const dx = (unit.x * distance) / 2,
      dy = (unit.y * distance) / 2,
      dz = (unit.z * distance) / 2;
    const center = new raw.RawVector(origin.x + dx, origin.y + dy, origin.z + dz);
    const half = new raw.RawVector(
      Math.abs(dx) + extent,
      Math.abs(dy) + extent,
      Math.abs(dz) + extent,
    );
    const handles: number[] = [];
    try {
      // Leave the native callback before borrowing the collider set for pairwise tests.
      broadPhase.collidersWithAabbIntersectingAabb(
        narrowPhase,
        bodies,
        colliders,
        center,
        half,
        (handle: number) => {
          handles.push(handle);
          return true;
        },
      );
    } finally {
      half.free();
      center.free();
    }
    return handles;
  }

  ray(origin: Vec3, direction: Vec3, distance: number, filter: QueryFilter3D = {}): CastHit3D[] {
    const unit = directionOf(direction, distance);
    const { raw, colliders } = this.native;
    const hits: CastHit3D[] = [];
    const start = this.position(origin);
    const velocity = new raw.RawVector(unit.x, unit.y, unit.z);
    try {
      this.candidates(origin, unit, distance, 0, filter, (handle, hit) => {
        if (colliders.coContainsPoint(handle, start)) {
          hits.push({ ...hit, distance: 0, initialOverlap: true });
          return;
        }
        const cast = colliders.coCastRayAndGetNormal(handle, start, velocity, distance, true);
        if (!cast) return;
        try {
          const travel = cast.time_of_impact();
          cast.normal(this.buffer);
          hits.push({
            ...hit,
            distance: travel,
            initialOverlap: false,
            normal: vector(this.buffer),
            point: {
              x: origin.x + unit.x * travel,
              y: origin.y + unit.y * travel,
              z: origin.z + unit.z * travel,
            },
          });
        } finally {
          cast.free();
        }
      });
    } finally {
      velocity.free();
      start.free();
    }
    return hits.sort(ordered);
  }

  private position({ x, y, z }: Vec3) {
    finite("x", x);
    finite("y", y);
    finite("z", z);
    return new this.native.raw.RawVector(x, y, z);
  }

  private withShape(
    shape: QueryShape3D,
    pose: QueryPose3D,
    unit: Vec3,
    distance: number,
    margin: number,
    filter: QueryFilter3D,
    visit: (
      handle: number,
      hit: OverlapHit3D,
      shape: RawShape,
      position: RawVector,
      rotation: RawRotation,
    ) => void,
  ) {
    const { qx = 0, qy = 0, qz = 0, qw = 1 } = pose;
    if (!(Math.abs(qx * qx + qy * qy + qz * qz + qw * qw - 1) <= 1e-5))
      throw new Error("[physics3d] query pose requires a unit quaternion");
    const start = this.position(pose);
    const rotation = new this.native.raw.RawRotation(qx, qy, qz, qw);
    let geometry: RawShape | undefined;
    try {
      geometry = primitive(this.native, shape);
      this.candidates(pose, unit, distance, radius(shape) + margin, filter, (handle, hit) =>
        visit(handle, hit, geometry!, start, rotation),
      );
    } finally {
      geometry?.free();
      rotation.free();
      start.free();
    }
  }

  overlap(shape: QueryShape3D, pose: QueryPose3D, filter: QueryFilter3D = {}): OverlapHit3D[] {
    const hits: OverlapHit3D[] = [];
    this.withShape(
      shape,
      pose,
      { x: 0, y: 0, z: 0 },
      0,
      0,
      filter,
      (handle, hit, geometry, start, rotation) => {
        if (this.native.colliders.coIntersectsShape(handle, geometry, start, rotation))
          hits.push(hit);
      },
    );
    return hits.sort((a, b) => a.collider - b.collider);
  }

  sweep(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    distance: number,
    filter: QueryFilter3D = {},
    skin?: number,
  ): CastHit3D[] {
    const unit = directionOf(direction, distance);
    const { raw, colliders } = this.native;
    const hits: CastHit3D[] = [];
    const velocity = new raw.RawVector(unit.x, unit.y, unit.z);
    const stationary = new raw.RawVector(0, 0, 0);
    try {
      this.withShape(
        shape,
        pose,
        unit,
        distance,
        skin ?? 0,
        filter,
        (handle, hit, geometry, start, rotation) => {
          if (
            skin === undefined &&
            colliders.coIntersectsShape(handle, geometry, start, rotation)
          ) {
            hits.push({ ...hit, distance: 0, initialOverlap: true });
            return;
          }
          const cast = colliders.coCastShape(
            handle,
            stationary,
            geometry,
            start,
            rotation,
            velocity,
            skin ?? 0,
            distance,
            skin === undefined,
          );
          if (!cast) return;
          try {
            cast.getComponents(this.buffer);
            const travel = this.buffer[0]!;
            const point = vector(this.buffer, 1);
            const normal = vector(this.buffer, 7);
            // Rapier pairwise casts give both witnesses in their respective local frames.
            const frame = matrix(this.colliderPose(handle));
            affine3D.transformPoint(point, frame, point);
            frame.m03 = frame.m13 = frame.m23 = 0;
            affine3D.transformPoint(normal, frame, normal);
            hits.push({ ...hit, distance: travel, initialOverlap: false, point, normal });
          } finally {
            cast.free();
          }
        },
      );
    } finally {
      stationary.free();
      velocity.free();
    }
    return hits.sort(ordered);
  }
}
