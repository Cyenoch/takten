import type { RawShape } from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import { affine3D, detCos, type Quaternion, type Vec3 } from "@takten/math";
import type {
  CastHit3D,
  CharacterMotion3D,
  GeometryCatalog3D,
  MotorProfile3D,
  HitBuffer3D,
  OverlapBuffer3D,
  OverlapHit3D,
  PhysicsQueries3D,
  QueryFilter3D,
  QueryPose3D,
  QueryShape3D,
} from "@takten/physics3d";

import type { Collider, Tables } from "./definitions";
import type { Native } from "./native";
import { HeightfieldQueries } from "./heightfieldRay";
import {
  analyticRayNormal,
  analyticSphereOverlap,
  analyticSphereSweepBall,
  readRayHit,
  readShapeCast,
} from "./queryGeometry";
import {
  CharacterScratch,
  clearHit,
  createQueryWorkCounters,
  DEFAULT_QUERY_SCRATCH_CAPACITY,
  EMPTY_FILTER,
  finite,
  groundTolerance,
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

// Mesh acceleration structures use an exclusive upper bound. Include the
// last representable interval, then test the actual float32 limit on return.
function castRange(shape: Collider["shape"], limit: number) {
  return shape === "compound" || shape === "trimesh" || shape === "heightfield"
    ? limit + Math.max(2 ** -149, limit * 2 ** -23)
    : limit;
}

function compareHits(
  distance: number,
  initial: boolean,
  collider: EntityId,
  otherDistance: number,
  otherInitial: boolean,
  otherCollider: EntityId,
) {
  return (
    distance - otherDistance || Number(otherInitial) - Number(initial) || collider - otherCollider
  );
}

function ordered(a: CastHit3D, b: CastHit3D) {
  return compareHits(
    a.distance,
    a.initialOverlap,
    a.collider,
    b.distance,
    b.initialOverlap,
    b.collider,
  );
}

export function vector(buffer: Float32Array, index = 0): Vec3 {
  return { x: buffer[index]!, y: buffer[index + 1]!, z: buffer[index + 2]! };
}

export function matrix(pose: Vec3 & Quaternion) {
  return affine3D.fromTRS(affine3D.identity(), { ...pose, scaleX: 1, scaleY: 1, scaleZ: 1 });
}

// Snap uses the active controller's request. Support runs after all actors
// have moved, so it needs the solved motion of the actor being checked.
export type GroundProbe = "snap" | CharacterMotion3D;

function enterFace(at: number, up: number, half: number) {
  return up === 0 ? -Infinity : (at - Math.sign(up) * half) / up;
}

export class Queries implements PhysicsQueries3D {
  private readonly boxFrame = affine3D.identity();
  private readonly boxPose = {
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
  };

  readonly character: CharacterScratch;
  private readonly scratch: QueryScratch;
  private readonly rayDirection = { x: 0, y: 0, z: 0, length: 0 };
  private readonly tmpPoint: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly tmpNormal: Vec3 = { x: 0, y: 0, z: 0 };

  constructor(
    private readonly native: Native,
    private readonly definitions: Pick<Tables["colliders"], "rows">,
    private readonly catalog: GeometryCatalog3D,
    private readonly heightfields: Tables["heightfields"],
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

  private prepareCast(
    origin: Vec3,
    direction: Vec3,
    metres: number,
    filter: QueryFilter3D,
    charge: boolean,
    shape?: QueryShape3D,
    skin = 0,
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
    const extent = shape ? validateShape(shape) : 0;
    if (!shape) {
      this.scratch.setOrigin(ox, oy, oz);
      this.scratch.setDirection(ux, uy, uz);
      // Terrain needs the original ratios at corners. Inputs can alias the result.
      this.rayDirection.x = dx;
      this.rayDirection.y = dy;
      this.rayDirection.z = dz;
      this.rayDirection.length = length;
    }
    this.scratch.collectCandidates(ox, oy, oz, ux, uy, uz, metres, extent + skin, charge);
    this.tmpPoint.x = ox;
    this.tmpPoint.y = oy;
    this.tmpPoint.z = oz;
    this.tmpNormal.x = ux;
    this.tmpNormal.y = uy;
    this.tmpNormal.z = uz;
    return extent;
  }

  private terrain(data: Collider, charge: boolean) {
    if (data.shape !== "heightfield") return;
    const id = data.geometry;
    let queries = this.heightfields.get(id);
    if (!queries) {
      const field = this.catalog.shapes[id];
      if (field?.kind !== "heightfield")
        throw new Error(`[physics3d] invalid heightfield geometry ${id}`);
      queries = new HeightfieldQueries(field);
      // Two records, pose, matrix, six vectors and the isolated sample buffer.
      if (charge) this.work.jsAllocs += 11;
      this.heightfields.set(id, queries);
    }
    return queries;
  }

  private castRay(
    handle: number,
    data: Collider,
    metres: number,
    nativeNormal: boolean,
    charge = true,
  ) {
    const limit = Math.fround(metres);
    const range = castRange(data.shape, limit);
    const field = this.terrain(data, charge);
    let travel: number;
    if (field) {
      travel = field.cast(this.scratch, handle, this.tmpPoint, this.rayDirection, range);
    } else {
      const { colliders } = this.native;
      const { rayOrigin, rayDir } = this.scratch;
      travel = nativeNormal
        ? readRayHit(
            this.scratch,
            colliders.coCastRayAndGetNormal(handle, rayOrigin, rayDir, range, true),
            charge,
          )
        : colliders.coCastRay(handle, rayOrigin, rayDir, range, true);
    }
    return travel > limit ? -1 : travel;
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
    return this.rayHits(origin, direction, metres, filter);
  }

  rayFirst(
    origin: Vec3,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): boolean {
    return this.rayHits(origin, direction, metres, filter, out);
  }

  ray(
    origin: Vec3,
    direction: Vec3,
    metres: number,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): CastHit3D[] {
    const hits: CastHit3D[] = [];
    this.work.jsAllocs++;
    this.rayHits(origin, direction, metres, filter, hits);
    return hits.sort(ordered);
  }

  private rayNormal(handle: number, data: Collider, travel: number, metres: number, normal: Vec3) {
    const { tmpPoint: p, tmpNormal: v, scratch } = this;
    if (
      analyticRayNormal(
        this.native,
        handle,
        scratch.buffer,
        p.x,
        p.y,
        p.z,
        v.x,
        v.y,
        v.z,
        travel,
        normal,
      )
    )
      return;
    const nativeTravel = this.castRay(handle, data, metres, true);
    normal.x = nativeTravel < 0 ? 0 : scratch.buffer[0]!;
    normal.y = nativeTravel < 0 ? 0 : scratch.buffer[1]!;
    normal.z = nativeTravel < 0 ? 0 : scratch.buffer[2]!;
  }

  // No destination means obstruction only. In nearest mode, resolve a native
  // normal only for the winner. Terrain returns its incident face during traversal.
  private rayHits(
    origin: Vec3,
    direction: Vec3,
    metres: number,
    filter: QueryFilter3D,
    out?: HitBuffer3D | CastHit3D[],
  ): boolean {
    this.prepareCast(origin, direction, metres, filter, true);
    const all = Array.isArray(out);
    const { tmpPoint: p, tmpNormal: v, scratch, work } = this;
    const layers = filter.layers ?? 0xffff;
    const mask = filter.mask ?? 0xffff;
    const includeSensors = filter.sensors === true;
    const exclude = filter.exclude;
    const { colliders, colliderIds, owners } = this.native;
    const handles = scratch.activeHandles;
    const count = scratch.activeCount;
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
      if (bestInitialOverlap && collider > bestCollider) {
        work.earlyExits++;
        continue;
      }
      work.narrowTests++;
      const initial = colliders.coContainsPoint(handle, scratch.rayOrigin);
      if (!initial && bestInitialOverlap) {
        work.earlyExits++;
        continue;
      }
      const { data } = this.definitions.rows.get(collider)!;
      const travel = initial ? 0 : this.castRay(handle, data, bestDistance, false);
      if (travel < 0) continue;
      if (!out) {
        work.earlyExits++;
        return true;
      }
      if (all) {
        if (initial) {
          work.jsAllocs++;
          out.push({
            collider,
            body,
            sensor: sensorFlag === 1,
            surface: data.surface,
            distance: 0,
            initialOverlap: true,
          });
        } else {
          work.jsAllocs += 3;
          const normal = vector(scratch.buffer);
          if (data.shape !== "heightfield") this.rayNormal(handle, data, travel, metres, normal);
          out.push({
            collider,
            body,
            sensor: sensorFlag === 1,
            surface: data.surface,
            distance: travel,
            initialOverlap: false,
            normal,
            point: { x: p.x + v.x * travel, y: p.y + v.y * travel, z: p.z + v.z * travel },
          });
        }
        continue;
      }
      if (
        bestCollider !== NULL_ENTITY &&
        compareHits(travel, initial, collider, bestDistance, bestInitialOverlap, bestCollider) >= 0
      )
        continue;
      bestHandle = handle;
      bestCollider = collider;
      bestBody = body;
      bestSensor = sensorFlag === 1;
      bestDistance = travel;
      bestInitialOverlap = initial;
      if (!initial && data.shape === "heightfield") {
        out.normal.x = scratch.buffer[0]!;
        out.normal.y = scratch.buffer[1]!;
        out.normal.z = scratch.buffer[2]!;
      }
    }

    if (!out) return false;
    if (all) return out.length > 0;
    if (bestCollider === NULL_ENTITY || bestInitialOverlap) clearHit(out);
    if (bestCollider === NULL_ENTITY) return false;
    const { data } = this.definitions.rows.get(bestCollider)!;
    out.collider = bestCollider;
    out.body = bestBody;
    out.sensor = bestSensor;
    out.surface = data.surface;
    out.distance = bestDistance;
    out.initialOverlap = bestInitialOverlap;
    if (!bestInitialOverlap) {
      out.point.x = p.x + v.x * bestDistance;
      out.point.y = p.y + v.y * bestDistance;
      out.point.z = p.z + v.z * bestDistance;
      if (data.shape !== "heightfield")
        this.rayNormal(bestHandle, data, bestDistance, metres, out.normal);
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
    return this.overlapHits(shape, pose, filter, out);
  }

  overlap(
    shape: QueryShape3D,
    pose: QueryPose3D,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): OverlapHit3D[] {
    const hits: OverlapHit3D[] = [];
    this.work.jsAllocs++;
    this.overlapHits(shape, pose, filter, hits);
    return hits.sort((a, b) => a.collider - b.collider);
  }

  private overlapHits(
    shape: QueryShape3D,
    pose: QueryPose3D,
    filter: QueryFilter3D,
    out: OverlapBuffer3D | OverlapHit3D[],
  ): "complete" | "overflow" {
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
    const all = Array.isArray(out);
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
      const field = isSphere
        ? this.terrain(this.definitions.rows.get(collider)!.data, true)
        : undefined;
      if (field) {
        if (!field.overlaps(this.scratch, handle, pose, shapeExtent)) continue;
      } else {
        const analytic = isSphere
          ? analyticSphereOverlap(this.native, handle, buf, px, py, pz, shape.radius)
          : -1;
        if (analytic === 0) continue;
        if (analytic < 0) {
          if (!geometry) {
            this.scratch.setOrigin(px, py, pz);
            geometry = this.scratch.acquireShape(shape, true);
          }
          if (!colliders.coIntersectsShape(handle, geometry, this.scratch.rayOrigin, rotation))
            continue;
        }
      }
      if (all) {
        work.jsAllocs++;
        out.push({ collider, body, sensor: sensorFlag === 1 });
        continue;
      }
      required++;
      const { colliders: outColliders, bodies: outBodies, sensors: outSensors } = out;
      const capacity = outColliders.length;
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

    if (all) return "complete";
    out.count = written;
    out.required = required;
    return required <= out.colliders.length ? "complete" : "overflow";
  }

  sweepFirst(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter: QueryFilter3D = EMPTY_FILTER,
  ): boolean {
    return this.sweepHits(shape, pose, direction, metres, out, filter);
  }

  // Include the full skin except for the existing support tolerance at the feet.
  clearHorizontalPath(
    first: EntityId,
    handle: number,
    settings: MotorProfile3D["settings"],
    flags: number,
  ) {
    const { skin } = settings;
    const { basePose, pathX, pathY, pathZ } = this.character;
    if (basePose.qx || basePose.qz || skin <= groundTolerance) return false;
    const { colliders, bodies, bodyHandles, narrowPhase, broadPhase } = this.native;
    const hit = this.definitions.rows.get(first)!;
    if (hit.data.shape !== "box" && hit.data.shape !== "compound") return false;
    if (!bodies.rbIsFixed(bodyHandles.get(hit.a)!)) return false;
    const box = this.character.clearanceBox(skin);
    if (!box) return false;
    const groups = colliders.coCollisionGroups(handle);
    const parent = colliders.coParent(handle);
    let exclude = handle;
    // The box enclosing the path overlaps an incline at the uphill corner.
    // A separating support plane proves clearance for this convex box alone.
    if (hit.data.shape === "box") {
      const { scratchShape, delta } = this.character;
      const slope = this.native.colliderHandles.get(first)!;
      const gap = this.downhillFace(
        slope,
        hit.data,
        basePose,
        scratchShape.halfHeight,
        scratchShape.radius + skin,
        delta,
      );
      if (
        gap !== undefined &&
        Math.abs(gap) <= groundTolerance &&
        this.tmpNormal.y >= detCos(settings.maxSlope)
      )
        exclude = slope;
    }
    // Start on the destination side so a wall usually stops the first test.
    for (let corner = 0; corner < 8; corner++) {
      this.scratch.setOrigin(
        corner & 4 ? pathX.last : pathX.first,
        corner & 1 ? pathY.last : pathY.first,
        corner & 2 ? pathZ.last : pathZ.first,
      );
      if (
        broadPhase.intersectionWithShape(
          narrowPhase,
          bodies,
          colliders,
          this.scratch.rayOrigin,
          this.scratch.identityRotation,
          box,
          flags,
          groups,
          exclude,
          parent,
          // @ts-expect-error Rapier 0.21 accepts undefined here despite the generated Function type.
          undefined,
        ) !== undefined
      )
        return false;
    }
    return true;
  }

  // On a wide incline Rapier's sphere cast can miss the skin by millimetres.
  // Enter the box enlarged by the cap radius. Only a witness inside the
  // original finite face proves the hit. Edges and corners use the native cast.
  private downhillFace(
    handle: number,
    box: Collider,
    origin: Vec3,
    halfHeight: number,
    radius: number,
    movement: Vec3,
  ) {
    const { colliders } = this.native;
    const { buffer } = this.scratch;
    const pose = this.boxPose;
    colliders.coRotation(handle, buffer);
    if (!buffer[0] && !buffer[2]) return;
    pose.qx = buffer[0]!;
    pose.qy = buffer[1]!;
    pose.qz = buffer[2]!;
    pose.qw = buffer[3]!;
    const m = affine3D.fromTRS(this.boxFrame, affine3D.normalizeRotation(pose));
    colliders.coTranslation(handle, buffer);
    const x = origin.x - buffer[0]!;
    const y = origin.y - halfHeight - buffer[1]!;
    const z = origin.z - buffer[2]!;
    // Each column is a face axis. Its Y component is world up along that axis.
    const px = m.m00 * x + m.m10 * y + m.m20 * z;
    const py = m.m01 * x + m.m11 * y + m.m21 * z;
    const pz = m.m02 * x + m.m12 * y + m.m22 * z;
    const tx = enterFace(px, m.m10, box.hx + radius);
    const ty = enterFace(py, m.m11, box.hy + radius);
    const tz = enterFace(pz, m.m12, box.hz + radius);
    const time = Math.max(tx, ty, tz);
    const n = this.tmpNormal;
    n.x = time === tx ? Math.sign(m.m10) : 0;
    n.y = time === ty ? Math.sign(m.m11) : 0;
    n.z = time === tz ? Math.sign(m.m12) : 0;
    // A tie hits the rounded region between faces.
    if (
      Math.abs(n.x) + Math.abs(n.y) + Math.abs(n.z) !== 1 ||
      (!n.x && Math.abs(px - time * m.m10) > box.hx) ||
      (!n.y && Math.abs(py - time * m.m11) > box.hy) ||
      (!n.z && Math.abs(pz - time * m.m12) > box.hz)
    )
      return;
    affine3D.transformPoint(n, m, n);
    if (n.x * movement.x + n.z * movement.z <= 0) return;
    this.tmpPoint.x = origin.x - radius * n.x;
    this.tmpPoint.y = origin.y - halfHeight - time - radius * n.y;
    this.tmpPoint.z = origin.z - radius * n.z;
    return time;
  }

  // Short casts can miss a resting cap or report a sideways normal on a level box.
  // Test the cap at the lower end of the support tolerance. Both the contact
  // witness and its normal are already in world space.
  private capSupport(
    handle: number,
    data: Collider,
    cap: RawShape,
    pose: Vec3,
    radius: number,
    margin: number,
    metres: number,
  ) {
    const { colliders, vecScratch: end } = this.native;
    const { rayOrigin, identityRotation, buffer } = this.scratch;
    end.x = pose.x;
    end.y = pose.y - metres;
    end.z = pose.z;
    const contact = colliders.coContactShape(handle, cap, end, identityRotation, margin);
    if (!contact) return -1;
    try {
      contact.getComponents(buffer);
    } finally {
      contact.free();
    }
    const up = buffer[8]!;
    if (up > 0) {
      this.tmpPoint.x = buffer[1]!;
      this.tmpPoint.y = buffer[2]!;
      this.tmpPoint.z = buffer[3]!;
      this.tmpNormal.x = buffer[7]!;
      this.tmpNormal.y = up;
      this.tmpNormal.z = buffer[9]!;
      return Math.max(0, metres + (buffer[0]! - margin) / up);
    }
    if (data.shape !== "compound") return -1;

    // A closer wall can mask a level floor in a compound's single contact.
    // The axis proves support on a level face. Off-axis hits need the full cast.
    const depth = this.castRay(handle, data, radius + margin + metres, true, false);
    if (depth < 0 || buffer[0] !== 0 || buffer[2] !== 0 || !(buffer[1]! > 0)) return -2;
    this.tmpPoint.x = rayOrigin.x;
    this.tmpPoint.y = rayOrigin.y - depth;
    this.tmpPoint.z = rayOrigin.z;
    this.tmpNormal.x = 0;
    this.tmpNormal.y = 1;
    this.tmpNormal.z = 0;
    return Math.max(0, depth - radius - margin);
  }

  /** Motor probes include a skin and share the same filters and hit ordering as public sweeps. */
  sweepFirstInternal(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter: QueryFilter3D = EMPTY_FILTER,
    skin?: number,
    ground?: GroundProbe,
  ): boolean {
    return this.sweepHits(shape, pose, direction, metres, out, filter, skin, ground);
  }

  private sweepHits(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D | CastHit3D[],
    filter: QueryFilter3D,
    skin?: number,
    ground?: GroundProbe,
  ): boolean {
    const all = Array.isArray(out);
    const charge = skin === undefined || all;
    const extent = this.prepareCast(pose, direction, metres, filter, charge, shape, skin);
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
    if (!isSphere || !stopAtPenetration) {
      this.scratch.setOrigin(ox, oy, oz);
      this.scratch.setDirection(ux, uy, uz);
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
      if (bestInitialOverlap && collider > bestCollider) {
        if (charge) work.earlyExits++;
        continue;
      }
      if (charge) work.narrowTests++;
      const data = isSphere ? this.definitions.rows.get(collider)!.data : undefined;
      const field = data && this.terrain(data, charge);
      let travel = -2;
      if (field) {
        travel = field.sweep(
          this.scratch,
          handle,
          pose,
          direction,
          bestDistance,
          extent + margin,
          stopAtPenetration,
          this.tmpPoint,
          this.tmpNormal,
        );
        if (travel < 0) continue;
      } else if (ground && (data?.shape === "box" || data?.shape === "compound")) {
        const movement = ground === "snap" ? this.character.delta : ground.achieved;
        const face =
          data.shape === "box"
            ? this.downhillFace(handle, data, pose, 0, extent + margin, movement)
            : undefined;
        if (face !== undefined && face >= 0) {
          if (face > bestDistance) continue;
          travel = face;
        } else {
          const probe = ground === "snap" ? Math.min(metres, groundTolerance) : metres;
          travel = this.capSupport(handle, data, geometry!, pose, extent, margin, probe);
          if (ground === "snap" && travel < 0) travel = -2;
        }
      }
      let initial = false;
      if (stopAtPenetration) {
        // A ball cast already knows its starting separation. Avoid a second
        // translation and radius lookup for the initial overlap test.
        if (isSphere && data?.shape === "sphere") {
          travel = analyticSphereSweepBall(
            this.native,
            handle,
            buf,
            ox,
            oy,
            oz,
            ux,
            uy,
            uz,
            bestDistance,
            shape.radius,
            this.tmpPoint,
            this.tmpNormal,
          );
        }
        if (travel !== -2) {
          initial = travel === 0;
        } else {
          const analytic =
            isSphere && data?.shape !== "sphere"
              ? analyticSphereOverlap(this.native, handle, buf, ox, oy, oz, shape.radius)
              : -1;
          if (analytic < 0) {
            if (!geometry) {
              this.scratch.setOrigin(ox, oy, oz);
              this.scratch.setDirection(ux, uy, uz);
              geometry = this.scratch.acquireShape(shape, charge);
            }
            initial = colliders.coIntersectsShape(
              handle,
              geometry,
              this.scratch.rayOrigin,
              rotation,
            );
          } else {
            initial = analytic === 1;
          }
        }
        if (initial) {
          travel = 0;
        } else if (bestInitialOverlap) {
          work.earlyExits++;
          continue;
        }
      }
      if (travel === -2) {
        if (!geometry) {
          this.scratch.setOrigin(ox, oy, oz);
          this.scratch.setDirection(ux, uy, uz);
          geometry = this.scratch.acquireShape(shape, charge);
        }
        const limit = Math.fround(bestDistance);
        const range = stopAtPenetration
          ? castRange((data ?? this.definitions.rows.get(collider)!.data).shape, limit)
          : bestDistance;
        const cast = colliders.coCastShape(
          handle,
          stationary,
          geometry,
          this.scratch.rayOrigin,
          rotation,
          this.scratch.rayDir,
          margin,
          range,
          stopAtPenetration,
        );
        if (!cast) continue;
        travel = readShapeCast(
          this.native,
          buf,
          work,
          handle,
          cast,
          this.tmpPoint,
          this.tmpNormal,
          charge,
        );
        if (stopAtPenetration && travel > limit) continue;
      }
      if (travel < 0) continue;
      if (ground && !(this.tmpNormal.y > 0)) continue;
      if (all) {
        const surface = (data ?? this.definitions.rows.get(collider)!.data).surface;
        if (initial) {
          work.jsAllocs++;
          out.push({
            collider,
            body,
            sensor: sensorFlag === 1,
            surface,
            distance: 0,
            initialOverlap: true,
          });
        } else {
          work.jsAllocs += 3;
          out.push({
            collider,
            body,
            sensor: sensorFlag === 1,
            surface,
            distance: travel,
            initialOverlap: false,
            point: { ...this.tmpPoint },
            normal: { ...this.tmpNormal },
          });
        }
      } else if (
        bestCollider === NULL_ENTITY ||
        compareHits(travel, initial, collider, bestDistance, bestInitialOverlap, bestCollider) < 0
      ) {
        bestCollider = collider;
        bestBody = body;
        bestSensor = sensorFlag === 1;
        bestDistance = travel;
        bestInitialOverlap = initial;
        bestPx = this.tmpPoint.x;
        bestPy = this.tmpPoint.y;
        bestPz = this.tmpPoint.z;
        bestNx = this.tmpNormal.x;
        bestNy = this.tmpNormal.y;
        bestNz = this.tmpNormal.z;
      }
    }

    if (all) return out.length > 0;
    if (bestCollider === NULL_ENTITY || bestInitialOverlap) clearHit(out);
    if (bestCollider === NULL_ENTITY) return false;
    out.collider = bestCollider;
    out.body = bestBody;
    out.sensor = bestSensor;
    out.surface = this.definitions.rows.get(bestCollider)!.data.surface;
    out.distance = bestDistance;
    out.initialOverlap = bestInitialOverlap;
    if (!bestInitialOverlap) {
      out.point.x = bestPx;
      out.point.y = bestPy;
      out.point.z = bestPz;
      out.normal.x = bestNx;
      out.normal.y = bestNy;
      out.normal.z = bestNz;
    }
    return true;
  }

  sweep(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    distance: number,
    filter: QueryFilter3D = EMPTY_FILTER,
    skin?: number,
  ): CastHit3D[] {
    const hits: CastHit3D[] = [];
    this.work.jsAllocs++;
    this.sweepHits(shape, pose, direction, distance, hits, filter, skin);
    return hits.sort(ordered);
  }
}
