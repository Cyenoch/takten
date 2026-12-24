import type { RawShape } from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import { affine3D, type Quaternion, type Vec3 } from "@takten/math";
import type {
  CastHit3D,
  HitBuffer3D,
  OverlapBuffer3D,
  OverlapHit3D,
  PhysicsQueries3D,
  QueryFilter3D,
  QueryPose3D,
  QueryShape3D,
} from "@takten/physics3d";

import type { Tables } from "./definitions";
import type { Native } from "./native";
import {
  analyticRayNormal,
  analyticSphereOverlap,
  analyticSphereSweepBall,
  readRayNormal,
  readShapeCast,
} from "./queryGeometry";
import {
  CharacterScratch,
  clearHit,
  createQueryWorkCounters,
  DEFAULT_QUERY_SCRATCH_CAPACITY,
  EMPTY_FILTER,
  finite,
  passesColliderFilter,
  QueryScratch,
  validateFilter,
  validateOverlapBuffer,
  validateShape,
  type QueryWorkCounters,
} from "./queryScratch";

export {
  createQueryWorkCounters,
  DEFAULT_QUERY_SCRATCH_CAPACITY,
  MAX_QUERY_SCRATCH_CAPACITY,
  type QueryWorkCounters,
} from "./queryScratch";

function ordered(a: CastHit3D, b: CastHit3D) {
  return (
    a.distance - b.distance ||
    Number(b.initialOverlap) - Number(a.initialOverlap) ||
    a.collider - b.collider
  );
}

export function vector(buffer: Float32Array, index = 0): Vec3 {
  return { x: buffer[index]!, y: buffer[index + 1]!, z: buffer[index + 2]! };
}

export function matrix(pose: Vec3 & Quaternion) {
  return affine3D.fromTRS(affine3D.identity(), { ...pose, scaleX: 1, scaleY: 1, scaleZ: 1 });
}

export class Queries implements PhysicsQueries3D {
  readonly character: CharacterScratch;
  private readonly scratch: QueryScratch;
  private readonly tmpPoint: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly tmpNormal: Vec3 = { x: 0, y: 0, z: 0 };

  constructor(
    private readonly native: Native,
    private readonly definitions: Pick<Tables["colliders"], "rows">,
    readonly source: QueryScratch["source"] = "committed",
    private readonly work: QueryWorkCounters = createQueryWorkCounters(),
    scratchCapacity = DEFAULT_QUERY_SCRATCH_CAPACITY,
  ) {
    this.character = new CharacterScratch(native);
    this.scratch = new QueryScratch(native, source, work, scratchCapacity);
  }

  colliderPose(handle: number) {
    const { colliders } = this.native;
    const buffer = this.scratch.buffer;
    colliders.coTranslation(handle, buffer);
    const position = vector(buffer);
    colliders.coRotation(handle, buffer);
    return { ...position, qx: buffer[0]!, qy: buffer[1]!, qz: buffer[2]!, qw: buffer[3]! };
  }

  private prepareRay(
    origin: Vec3,
    direction: Vec3,
    metres: number,
    filter: QueryFilter3D,
    charge: boolean,
  ) {
    finite("distance", metres);
    if (metres < 0) throw new Error("[physics3d] query distance must be nonnegative");
    const ox = origin.x;
    const oy = origin.y;
    const oz = origin.z;
    finite("x", ox);
    finite("y", oy);
    finite("z", oz);
    const dx = direction.x;
    const dy = direction.y;
    const dz = direction.z;
    finite("direction.x", dx);
    finite("direction.y", dy);
    finite("direction.z", dz);
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!length) throw new Error("[physics3d] query direction must be nonzero");
    validateFilter(filter);
    const ux = dx / length;
    const uy = dy / length;
    const uz = dz / length;
    this.scratch.setOrigin(ox, oy, oz);
    this.scratch.setDirection(ux, uy, uz);
    this.scratch.collectCandidates(ox, oy, oz, ux, uy, uz, metres, 0, charge);
    // Store scalars in tmpPoint/tmpNormal to avoid returning an object while staying alias-safe.
    this.tmpPoint.x = ox;
    this.tmpPoint.y = oy;
    this.tmpPoint.z = oz;
    this.tmpNormal.x = ux;
    this.tmpNormal.y = uy;
    this.tmpNormal.z = uz;
  }

  private prepareSweep(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    metres: number,
    filter: QueryFilter3D,
    skin: number | undefined,
    charge: boolean,
  ): number {
    finite("distance", metres);
    if (metres < 0) throw new Error("[physics3d] query distance must be nonnegative");
    const ox = pose.x;
    const oy = pose.y;
    const oz = pose.z;
    finite("x", ox);
    finite("y", oy);
    finite("z", oz);
    const dx = direction.x;
    const dy = direction.y;
    const dz = direction.z;
    finite("direction.x", dx);
    finite("direction.y", dy);
    finite("direction.z", dz);
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!length) throw new Error("[physics3d] query direction must be nonzero");
    validateFilter(filter);
    const shapeExtent = validateShape(shape);
    const ux = dx / length;
    const uy = dy / length;
    const uz = dz / length;
    this.scratch.collectCandidates(
      ox,
      oy,
      oz,
      ux,
      uy,
      uz,
      metres,
      shapeExtent + (skin ?? 0),
      charge,
    );
    this.tmpPoint.x = ox;
    this.tmpPoint.y = oy;
    this.tmpPoint.z = oz;
    this.tmpNormal.x = ux;
    this.tmpNormal.y = uy;
    this.tmpNormal.z = uz;
    return shapeExtent;
  }

  /** Internal candidate iteration for character deck detection without allocating closures/arrays. */
  forEachCandidate(
    origin: Vec3,
    unit: Vec3,
    distance: number,
    extent: number,
    filter: QueryFilter3D,
    visit: (handle: number, collider: EntityId, body: EntityId, sensor: boolean) => void,
    charge = false,
  ) {
    validateFilter(filter);
    const layers = filter.layers ?? 0xffff;
    const mask = filter.mask ?? 0xffff;
    const includeSensors = filter.sensors === true;
    const exclude = filter.exclude;
    this.scratch.collectCandidates(
      origin.x,
      origin.y,
      origin.z,
      unit.x,
      unit.y,
      unit.z,
      distance,
      extent,
      charge,
    );
    const { colliderIds, owners } = this.native;
    const handles = this.scratch.activeHandles;
    const count = this.scratch.activeCount;
    for (let i = 0; i < count; i++) {
      const handle = handles[i]!;
      const collider = colliderIds.get(handle)!;
      const body = owners.get(collider)!;
      const sensorFlag = passesColliderFilter(
        this.native,
        handle,
        collider,
        body,
        layers,
        mask,
        includeSensors,
        exclude,
      );
      if (sensorFlag >= 0) visit(handle, collider, body, sensorFlag === 1);
    }
  }

  occluded(
    origin: Vec3,
    direction: Vec3,
    metres: number,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): boolean {
    this.prepareRay(origin, direction, metres, filter, true);
    const layers = filter.layers ?? 0xffff;
    const mask = filter.mask ?? 0xffff;
    const includeSensors = filter.sensors === true;
    const exclude = filter.exclude;
    const { colliders, colliderIds, owners } = this.native;
    const handles = this.scratch.activeHandles;
    const count = this.scratch.activeCount;
    const start = this.scratch.rayOrigin;
    const velocity = this.scratch.rayDir;
    const work = this.work;
    for (let i = 0; i < count; i++) {
      const handle = handles[i]!;
      const collider = colliderIds.get(handle)!;
      const body = owners.get(collider)!;
      if (
        passesColliderFilter(
          this.native,
          handle,
          collider,
          body,
          layers,
          mask,
          includeSensors,
          exclude,
        ) < 0
      )
        continue;
      work.narrowTests++;
      if (
        colliders.coContainsPoint(handle, start) ||
        colliders.coCastRay(handle, start, velocity, metres, true) >= 0
      ) {
        work.earlyExits++;
        return true;
      }
    }
    return false;
  }

  rayFirst(
    origin: Vec3,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): boolean {
    this.prepareRay(origin, direction, metres, filter, true);
    // Snapshot origin & unit direction into local scalars before any mutation of `out`
    // so callers can safely chain `rayFirst(hit.point, hit.normal, ..., hit)`.
    const ox = this.tmpPoint.x;
    const oy = this.tmpPoint.y;
    const oz = this.tmpPoint.z;
    const ux = this.tmpNormal.x;
    const uy = this.tmpNormal.y;
    const uz = this.tmpNormal.z;

    const layers = filter.layers ?? 0xffff;
    const mask = filter.mask ?? 0xffff;
    const includeSensors = filter.sensors === true;
    const exclude = filter.exclude;
    const { colliders, colliderIds, owners } = this.native;
    const handles = this.scratch.activeHandles;
    const count = this.scratch.activeCount;
    const start = this.scratch.rayOrigin;
    const velocity = this.scratch.rayDir;
    const work = this.work;

    let found = false;
    let bestHandle = 0;
    let bestCollider = NULL_ENTITY;
    let bestBody = NULL_ENTITY;
    let bestSensor = false;
    let bestDistance = metres;
    let bestInitialOverlap = false;

    for (let i = 0; i < count; i++) {
      const handle = handles[i]!;
      const collider = colliderIds.get(handle)!;
      const body = owners.get(collider)!;
      const sensorFlag = passesColliderFilter(
        this.native,
        handle,
        collider,
        body,
        layers,
        mask,
        includeSensors,
        exclude,
      );
      if (sensorFlag < 0) continue;
      if (found && bestInitialOverlap && collider > bestCollider) {
        work.earlyExits++;
        continue;
      }
      work.narrowTests++;
      if (colliders.coContainsPoint(handle, start)) {
        if (!found || bestDistance > 0 || !bestInitialOverlap || collider < bestCollider) {
          found = true;
          bestHandle = handle;
          bestCollider = collider;
          bestBody = body;
          bestSensor = sensorFlag === 1;
          bestDistance = 0;
          bestInitialOverlap = true;
        }
        continue;
      }
      if (found && bestInitialOverlap) {
        work.earlyExits++;
        continue;
      }
      const travel = colliders.coCastRay(handle, start, velocity, bestDistance, true);
      if (travel < 0) continue;
      if (!found || travel < bestDistance || (travel === bestDistance && collider < bestCollider)) {
        found = true;
        bestHandle = handle;
        bestCollider = collider;
        bestBody = body;
        bestSensor = sensorFlag === 1;
        bestDistance = travel;
        bestInitialOverlap = false;
      }
    }

    if (!found) {
      clearHit(out);
      return false;
    }
    out.collider = bestCollider;
    out.body = bestBody;
    out.sensor = bestSensor;
    out.surface = this.definitions.rows.get(bestCollider)!.data.surface;
    out.distance = bestDistance;
    out.initialOverlap = bestInitialOverlap;
    if (bestInitialOverlap) {
      out.point.x = 0;
      out.point.y = 0;
      out.point.z = 0;
      out.normal.x = 0;
      out.normal.y = 0;
      out.normal.z = 0;
      return true;
    }
    out.point.x = ox + ux * bestDistance;
    out.point.y = oy + uy * bestDistance;
    out.point.z = oz + uz * bestDistance;
    if (
      !analyticRayNormal(
        this.native,
        bestHandle,
        this.scratch.buffer,
        ox,
        oy,
        oz,
        ux,
        uy,
        uz,
        bestDistance,
        out.normal,
      )
    ) {
      readRayNormal(
        this.native,
        this.scratch.buffer,
        work,
        bestHandle,
        start,
        velocity,
        metres,
        out.normal,
      );
    }
    return true;
  }

  overlapInto(
    shape: QueryShape3D,
    pose: QueryPose3D,
    out: OverlapBuffer3D,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): "complete" | "overflow" {
    validateOverlapBuffer(out);
    validateFilter(filter);
    const px = pose.x;
    const py = pose.y;
    const pz = pose.z;
    finite("x", px);
    finite("y", py);
    finite("z", pz);
    const shapeExtent = validateShape(shape);
    const isSphere = shape.shape === "sphere";
    const rotation = this.scratch.acquireRotation(pose, isSphere, true);
    let geometry: RawShape | undefined = isSphere
      ? undefined
      : this.scratch.acquireShape(shape, true);
    if (!isSphere) this.scratch.setOrigin(px, py, pz);

    const layers = filter.layers ?? 0xffff;
    const mask = filter.mask ?? 0xffff;
    const includeSensors = filter.sensors === true;
    const exclude = filter.exclude;
    this.scratch.collectCandidates(px, py, pz, 0, 0, 0, 0, shapeExtent, true);

    const { colliders, colliderIds, owners } = this.native;
    const handles = this.scratch.activeHandles;
    const candidateCount = this.scratch.activeCount;
    const buf = this.scratch.buffer;
    const work = this.work;
    const outColliders = out.colliders;
    const outBodies = out.bodies;
    const outSensors = out.sensors;
    const capacity = outColliders.length;
    let written = 0;
    let required = 0;

    for (let i = 0; i < candidateCount; i++) {
      const handle = handles[i]!;
      const collider = colliderIds.get(handle)!;
      const body = owners.get(collider)!;
      const sensorFlag = passesColliderFilter(
        this.native,
        handle,
        collider,
        body,
        layers,
        mask,
        includeSensors,
        exclude,
      );
      if (sensorFlag < 0) continue;
      work.narrowTests++;
      let intersects: boolean;
      if (isSphere) {
        const analytic = analyticSphereOverlap(this.native, handle, buf, px, py, pz, shape.radius);
        if (analytic >= 0) {
          intersects = analytic === 1;
        } else {
          if (!geometry) {
            this.scratch.setOrigin(px, py, pz);
            geometry = this.scratch.acquireShape(shape, true);
          }
          intersects = colliders.coIntersectsShape(
            handle,
            geometry,
            this.scratch.rayOrigin,
            rotation,
          );
        }
      } else {
        intersects = colliders.coIntersectsShape(
          handle,
          geometry!,
          this.scratch.rayOrigin,
          rotation,
        );
      }
      if (!intersects) continue;
      required++;
      if (capacity === 0) continue;
      if (written === capacity && collider >= outColliders[capacity - 1]!) continue;
      let lo = 0;
      let hi = written;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (outColliders[mid]! < collider) lo = mid + 1;
        else hi = mid;
      }
      const end = written < capacity ? written++ : capacity - 1;
      for (let j = end; j > lo; j--) {
        outColliders[j] = outColliders[j - 1]!;
        outBodies[j] = outBodies[j - 1]!;
        outSensors[j] = outSensors[j - 1]!;
      }
      outColliders[lo] = collider;
      outBodies[lo] = body;
      outSensors[lo] = sensorFlag;
    }

    out.count = written;
    out.required = required;
    return required <= capacity ? "complete" : "overflow";
  }

  sweepFirst(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): boolean {
    return this.sweepFirstInternal(
      shape,
      pose,
      direction,
      metres,
      out,
      filter,
      undefined,
      -2,
      true,
    );
  }

  /** Internal reusable sweep supporting optional skin and minimum upward normal (for character queries). */
  sweepFirstInternal(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter: QueryFilter3D = EMPTY_FILTER,
    skin?: number,
    minNormalY = -2,
    charge = false,
  ): boolean {
    this.prepareSweep(shape, pose, direction, metres, filter, skin, charge);
    // Snapshot pose & unit direction into local scalars before any mutation of `out`.
    const ox = this.tmpPoint.x;
    const oy = this.tmpPoint.y;
    const oz = this.tmpPoint.z;
    const ux = this.tmpNormal.x;
    const uy = this.tmpNormal.y;
    const uz = this.tmpNormal.z;

    const isSphere = shape.shape === "sphere";
    const stopAtPenetration = skin === undefined;
    const rotation = this.scratch.acquireRotation(pose, isSphere, charge);
    const margin = skin ?? 0;

    let geometry: RawShape | undefined;
    let originSynced = false;
    if (!isSphere || !stopAtPenetration) {
      this.scratch.setOrigin(ox, oy, oz);
      this.scratch.setDirection(ux, uy, uz);
      originSynced = true;
      geometry = this.scratch.acquireShape(shape, charge);
    }

    const layers = filter.layers ?? 0xffff;
    const mask = filter.mask ?? 0xffff;
    const includeSensors = filter.sensors === true;
    const exclude = filter.exclude;
    const { colliders, colliderIds, owners } = this.native;
    const handles = this.scratch.activeHandles;
    const count = this.scratch.activeCount;
    const stationary = this.scratch.stationary;
    const buf = this.scratch.buffer;
    const work = this.work;

    let found = false;
    let bestCollider = NULL_ENTITY;
    let bestBody = NULL_ENTITY;
    let bestSensor = false;
    let bestDistance = metres;
    let bestInitialOverlap = false;
    let bestPx = 0;
    let bestPy = 0;
    let bestPz = 0;
    let bestNx = 0;
    let bestNy = 0;
    let bestNz = 0;

    for (let i = 0; i < count; i++) {
      const handle = handles[i]!;
      const collider = colliderIds.get(handle)!;
      const body = owners.get(collider)!;
      const sensorFlag = passesColliderFilter(
        this.native,
        handle,
        collider,
        body,
        layers,
        mask,
        includeSensors,
        exclude,
      );
      if (sensorFlag < 0) continue;
      if (found && bestInitialOverlap && collider > bestCollider) {
        if (charge) work.earlyExits++;
        continue;
      }
      if (charge) work.narrowTests++;
      if (stopAtPenetration) {
        let initial = false;
        if (isSphere) {
          const analytic = analyticSphereOverlap(
            this.native,
            handle,
            buf,
            ox,
            oy,
            oz,
            shape.radius,
          );
          if (analytic >= 0) {
            initial = analytic === 1;
          } else {
            if (!originSynced) {
              this.scratch.setOrigin(ox, oy, oz);
              this.scratch.setDirection(ux, uy, uz);
              originSynced = true;
            }
            geometry ??= this.scratch.acquireShape(shape, charge);
            initial = colliders.coIntersectsShape(
              handle,
              geometry,
              this.scratch.rayOrigin,
              rotation,
            );
          }
        } else {
          initial = colliders.coIntersectsShape(
            handle,
            geometry!,
            this.scratch.rayOrigin,
            rotation,
          );
        }
        if (initial) {
          if (!found || bestDistance > 0 || !bestInitialOverlap || collider < bestCollider) {
            found = true;
            bestCollider = collider;
            bestBody = body;
            bestSensor = sensorFlag === 1;
            bestDistance = 0;
            bestInitialOverlap = true;
          }
          continue;
        }
        if (found && bestInitialOverlap) {
          if (charge) work.earlyExits++;
          continue;
        }
      }

      if (isSphere && stopAtPenetration) {
        const travel = analyticSphereSweepBall(
          this.native,
          handle,
          buf,
          ox,
          oy,
          oz,
          ux,
          uy,
          uz,
          metres,
          shape.radius,
          this.tmpPoint,
          this.tmpNormal,
        );
        if (travel !== -2) {
          if (travel < 0) continue;
          if (minNormalY > -1 && !(this.tmpNormal.y > minNormalY)) continue;
          if (
            !found ||
            travel < bestDistance ||
            (travel === bestDistance && !bestInitialOverlap && collider < bestCollider)
          ) {
            found = true;
            bestCollider = collider;
            bestBody = body;
            bestSensor = sensorFlag === 1;
            bestDistance = travel;
            bestInitialOverlap = false;
            bestPx = this.tmpPoint.x;
            bestPy = this.tmpPoint.y;
            bestPz = this.tmpPoint.z;
            bestNx = this.tmpNormal.x;
            bestNy = this.tmpNormal.y;
            bestNz = this.tmpNormal.z;
          }
          continue;
        }
      }

      if (!originSynced) {
        this.scratch.setOrigin(ox, oy, oz);
        this.scratch.setDirection(ux, uy, uz);
        originSynced = true;
      }
      geometry ??= this.scratch.acquireShape(shape, charge);
      const cast = colliders.coCastShape(
        handle,
        stationary,
        geometry,
        this.scratch.rayOrigin,
        rotation,
        this.scratch.rayDir,
        margin,
        bestDistance,
        stopAtPenetration,
      );
      if (!cast) continue;
      const travel = readShapeCast(
        this.native,
        buf,
        work,
        handle,
        cast,
        this.tmpPoint,
        this.tmpNormal,
        charge,
      );
      if (minNormalY > -1 && !(this.tmpNormal.y > minNormalY)) continue;
      if (
        !found ||
        travel < bestDistance ||
        (travel === bestDistance && !bestInitialOverlap && collider < bestCollider)
      ) {
        found = true;
        bestCollider = collider;
        bestBody = body;
        bestSensor = sensorFlag === 1;
        bestDistance = travel;
        bestInitialOverlap = false;
        bestPx = this.tmpPoint.x;
        bestPy = this.tmpPoint.y;
        bestPz = this.tmpPoint.z;
        bestNx = this.tmpNormal.x;
        bestNy = this.tmpNormal.y;
        bestNz = this.tmpNormal.z;
      }
    }

    if (!found) {
      clearHit(out);
      return false;
    }
    out.collider = bestCollider;
    out.body = bestBody;
    out.sensor = bestSensor;
    out.surface = this.definitions.rows.get(bestCollider)!.data.surface;
    out.distance = bestDistance;
    out.initialOverlap = bestInitialOverlap;
    if (bestInitialOverlap) {
      out.point.x = 0;
      out.point.y = 0;
      out.point.z = 0;
      out.normal.x = 0;
      out.normal.y = 0;
      out.normal.z = 0;
    } else {
      out.point.x = bestPx;
      out.point.y = bestPy;
      out.point.z = bestPz;
      out.normal.x = bestNx;
      out.normal.y = bestNy;
      out.normal.z = bestNz;
    }
    return true;
  }

  ray(
    origin: Vec3,
    direction: Vec3,
    distance: number,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): CastHit3D[] {
    this.prepareRay(origin, direction, distance, filter, true);
    const ox = this.tmpPoint.x;
    const oy = this.tmpPoint.y;
    const oz = this.tmpPoint.z;
    const ux = this.tmpNormal.x;
    const uy = this.tmpNormal.y;
    const uz = this.tmpNormal.z;

    const layers = filter.layers ?? 0xffff;
    const mask = filter.mask ?? 0xffff;
    const includeSensors = filter.sensors === true;
    const exclude = filter.exclude;
    const { colliders, colliderIds, owners } = this.native;
    const handles = this.scratch.activeHandles;
    const count = this.scratch.activeCount;
    const start = this.scratch.rayOrigin;
    const velocity = this.scratch.rayDir;
    const work = this.work;
    const hits: CastHit3D[] = [];
    work.jsAllocs++;

    for (let i = 0; i < count; i++) {
      const handle = handles[i]!;
      const collider = colliderIds.get(handle)!;
      const body = owners.get(collider)!;
      const sensorFlag = passesColliderFilter(
        this.native,
        handle,
        collider,
        body,
        layers,
        mask,
        includeSensors,
        exclude,
      );
      if (sensorFlag < 0) continue;
      work.narrowTests++;
      if (colliders.coContainsPoint(handle, start)) {
        work.jsAllocs++;
        hits.push({
          collider,
          body,
          sensor: sensorFlag === 1,
          surface: this.definitions.rows.get(collider)!.data.surface,
          distance: 0,
          initialOverlap: true,
        });
        continue;
      }
      const cast = colliders.coCastRayAndGetNormal(handle, start, velocity, distance, true);
      if (!cast) continue;
      work.resultWrappers++;
      work.wasmAllocs++;
      work.jsAllocs += 4;
      try {
        const travel = cast.time_of_impact();
        cast.normal(this.scratch.buffer);
        hits.push({
          collider,
          body,
          sensor: sensorFlag === 1,
          surface: this.definitions.rows.get(collider)!.data.surface,
          distance: travel,
          initialOverlap: false,
          normal: vector(this.scratch.buffer),
          point: {
            x: ox + ux * travel,
            y: oy + uy * travel,
            z: oz + uz * travel,
          },
        });
      } finally {
        cast.free();
      }
    }
    return hits.sort(ordered);
  }

  overlap(
    shape: QueryShape3D,
    pose: QueryPose3D,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): OverlapHit3D[] {
    validateFilter(filter);
    const px = pose.x;
    const py = pose.y;
    const pz = pose.z;
    finite("x", px);
    finite("y", py);
    finite("z", pz);
    const shapeExtent = validateShape(shape);
    const isSphere = shape.shape === "sphere";
    const rotation = this.scratch.acquireRotation(pose, isSphere, true);
    const geometry = this.scratch.acquireShape(shape, true);
    this.scratch.setOrigin(px, py, pz);
    this.scratch.collectCandidates(px, py, pz, 0, 0, 0, 0, shapeExtent, true);

    const layers = filter.layers ?? 0xffff;
    const mask = filter.mask ?? 0xffff;
    const includeSensors = filter.sensors === true;
    const exclude = filter.exclude;
    const { colliders, colliderIds, owners } = this.native;
    const handles = this.scratch.activeHandles;
    const count = this.scratch.activeCount;
    const work = this.work;
    const hits: OverlapHit3D[] = [];
    work.jsAllocs++;

    for (let i = 0; i < count; i++) {
      const handle = handles[i]!;
      const collider = colliderIds.get(handle)!;
      const body = owners.get(collider)!;
      const sensorFlag = passesColliderFilter(
        this.native,
        handle,
        collider,
        body,
        layers,
        mask,
        includeSensors,
        exclude,
      );
      if (sensorFlag < 0) continue;
      work.narrowTests++;
      if (colliders.coIntersectsShape(handle, geometry, this.scratch.rayOrigin, rotation)) {
        work.jsAllocs++;
        hits.push({ collider, body, sensor: sensorFlag === 1 });
      }
    }
    return hits.sort((a, b) => a.collider - b.collider);
  }

  sweep(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    distance: number,
    filter: QueryFilter3D = EMPTY_FILTER,
    skin?: number,
  ): CastHit3D[] {
    this.prepareSweep(shape, pose, direction, distance, filter, skin, true);
    const isSphere = shape.shape === "sphere";
    const rotation = this.scratch.acquireRotation(pose, isSphere, true);
    const geometry = this.scratch.acquireShape(shape, true);
    this.scratch.setOrigin(this.tmpPoint.x, this.tmpPoint.y, this.tmpPoint.z);
    this.scratch.setDirection(this.tmpNormal.x, this.tmpNormal.y, this.tmpNormal.z);
    const margin = skin ?? 0;

    const layers = filter.layers ?? 0xffff;
    const mask = filter.mask ?? 0xffff;
    const includeSensors = filter.sensors === true;
    const exclude = filter.exclude;
    const { colliders, colliderIds, owners } = this.native;
    const handles = this.scratch.activeHandles;
    const count = this.scratch.activeCount;
    const work = this.work;
    const stopAtPenetration = skin === undefined;
    const hits: CastHit3D[] = [];
    work.jsAllocs++;

    for (let i = 0; i < count; i++) {
      const handle = handles[i]!;
      const collider = colliderIds.get(handle)!;
      const body = owners.get(collider)!;
      const sensorFlag = passesColliderFilter(
        this.native,
        handle,
        collider,
        body,
        layers,
        mask,
        includeSensors,
        exclude,
      );
      if (sensorFlag < 0) continue;
      work.narrowTests++;
      if (
        stopAtPenetration &&
        colliders.coIntersectsShape(handle, geometry, this.scratch.rayOrigin, rotation)
      ) {
        work.jsAllocs++;
        hits.push({
          collider,
          body,
          sensor: sensorFlag === 1,
          surface: this.definitions.rows.get(collider)!.data.surface,
          distance: 0,
          initialOverlap: true,
        });
        continue;
      }
      const cast = colliders.coCastShape(
        handle,
        this.scratch.stationary,
        geometry,
        this.scratch.rayOrigin,
        rotation,
        this.scratch.rayDir,
        margin,
        distance,
        stopAtPenetration,
      );
      if (!cast) continue;
      work.jsAllocs += 3;
      const point = { x: 0, y: 0, z: 0 };
      const normal = { x: 0, y: 0, z: 0 };
      const travel = readShapeCast(
        this.native,
        this.scratch.buffer,
        work,
        handle,
        cast,
        point,
        normal,
        true,
      );
      hits.push({
        collider,
        body,
        sensor: sensorFlag === 1,
        surface: this.definitions.rows.get(collider)!.data.surface,
        distance: travel,
        initialOverlap: false,
        point,
        normal,
      });
    }
    return hits.sort(ordered);
  }
}
