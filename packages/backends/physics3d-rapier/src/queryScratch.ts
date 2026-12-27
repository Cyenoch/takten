import type {
  RawRotation,
  RawShape,
  RawVector,
} from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import type {
  HitBuffer3D,
  OverlapBuffer3D,
  QueryFilter3D,
  QueryPose3D,
  QueryShape3D,
} from "@takten/physics3d";

import { createHitBuffer3D } from "@takten/physics3d";
import { Native } from "./native";

export interface QueryWorkCounters {
  candidates: number;
  narrowTests: number;
  earlyExits: number;
  resultWrappers: number;
  jsAllocs: number;
  wasmAllocs: number;
  scratchFallbacks: number;
}

export function createQueryWorkCounters(): QueryWorkCounters {
  return {
    candidates: 0,
    narrowTests: 0,
    earlyExits: 0,
    resultWrappers: 0,
    jsAllocs: 0,
    wasmAllocs: 0,
    scratchFallbacks: 0,
  };
}

export const EMPTY_FILTER: QueryFilter3D = Object.freeze({});
export const DEFAULT_QUERY_SCRATCH_CAPACITY = 256;
export const MAX_QUERY_SCRATCH_CAPACITY = 65536;

const MAX_CACHED_ROTATIONS = 16;
const MAX_CACHED_SHAPES = 32;

// Deck, snap, support and overhead clearance in a sixteen-step correction.
const STATIC_PROBES = 4 * 16;
const PROBE_HANDLES = 16;

/** Keep only the broad-phase list. Every replay still performs the actual shape casts. */
class StaticProbe {
  cx = 0;
  cy = 0;
  cz = 0;
  hx = 0;
  hy = 0;
  hz = 0;
  count = -1;
  readonly handles = new Float64Array(PROBE_HANDLES);
}

const SHAPE_SPHERE = 0;
const SHAPE_BOX = 1;
const SHAPE_CAPSULE = 2;
const SHAPE_CYLINDER = 3;

export function finite(field: string, value: number) {
  if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
    throw new Error(`[physics3d] query ${field} must be a finite float32`);
  }
}

export function positive(field: string, value: number) {
  finite(field, value);
  if (Math.fround(value) <= 0) throw new Error(`[physics3d] query ${field} must be positive`);
  return value;
}

export function validateFilter(filter: QueryFilter3D) {
  const layers = filter.layers ?? 0xffff;
  const mask = filter.mask ?? 0xffff;
  if (
    !Number.isInteger(layers) ||
    (layers & 0xffff) !== layers ||
    !Number.isInteger(mask) ||
    (mask & 0xffff) !== mask
  ) {
    throw new Error("[physics3d] query layers and mask must be unsigned 16-bit integers");
  }
}

export function validateOverlapBuffer(out: OverlapBuffer3D) {
  if (
    !out ||
    !(out.colliders instanceof Uint32Array) ||
    !(out.bodies instanceof Uint32Array) ||
    !(out.sensors instanceof Uint8Array) ||
    out.colliders.length !== out.bodies.length ||
    out.colliders.length !== out.sensors.length
  ) {
    throw new Error("[physics3d] overlap buffer columns must be equal-length typed arrays");
  }
}

export function validateShape(shape: QueryShape3D): number {
  switch (shape.shape) {
    case "sphere":
      return positive("radius", shape.radius);
    case "box": {
      const hx = positive("hx", shape.hx);
      const hy = positive("hy", shape.hy);
      const hz = positive("hz", shape.hz);
      return Math.sqrt(hx * hx + hy * hy + hz * hz);
    }
    case "capsule": {
      const hh = positive("halfHeight", shape.halfHeight);
      const r = positive("radius", shape.radius);
      return hh + r;
    }
    case "cylinder": {
      const hh = positive("halfHeight", shape.halfHeight);
      const r = positive("radius", shape.radius);
      return Math.sqrt(r * r + hh * hh);
    }
    default:
      throw new Error("[physics3d] invalid query shape");
  }
}

export function validateQuaternion(qx: number, qy: number, qz: number, qw: number) {
  if (!(Math.abs(qx * qx + qy * qy + qz * qz + qw * qw - 1) <= 1e-5)) {
    throw new Error("[physics3d] query pose requires a unit quaternion");
  }
}

export function excluded(
  exclude: QueryFilter3D["exclude"],
  collider: EntityId,
  body: EntityId,
): boolean {
  if (exclude === undefined) return false;
  if (typeof exclude === "number") return exclude === collider || exclude === body;
  for (let i = 0; i < exclude.length; i++) {
    const id = exclude[i];
    if (id === collider || id === body) return true;
  }
  return false;
}

export function clearHit(out: HitBuffer3D) {
  out.collider = NULL_ENTITY;
  out.body = NULL_ENTITY;
  out.sensor = false;
  out.surface = 0;
  out.distance = 0;
  out.initialOverlap = false;
  out.point.x = 0;
  out.point.y = 0;
  out.point.z = 0;
  out.normal.x = 0;
  out.normal.y = 0;
  out.normal.z = 0;
}

/**
 * Reusable native & JS scratch owned by a single Queries instance.
 * Preallocates candidate buffers before acquiring native objects so construction failures cannot leak.
 */
export class QueryScratch {
  readonly buffer = new Float32Array(13);
  readonly aabbCenter: RawVector;
  readonly aabbHalf: RawVector;
  readonly rayOrigin: RawVector;
  readonly rayDir: RawVector;
  readonly stationary: RawVector;
  readonly identityRotation: RawRotation;

  private readonly rotQx = new Float32Array(MAX_CACHED_ROTATIONS);
  private readonly rotQy = new Float32Array(MAX_CACHED_ROTATIONS);
  private readonly rotQz = new Float32Array(MAX_CACHED_ROTATIONS);
  private readonly rotQw = new Float32Array(MAX_CACHED_ROTATIONS);
  private readonly rotEntries: (RawRotation | undefined)[] = Array.from({
    length: MAX_CACHED_ROTATIONS,
  });
  private rotCount = 0;
  private rotCursor = 0;

  private readonly shapeKind = new Uint8Array(MAX_CACHED_SHAPES);
  private readonly shapeA = new Float32Array(MAX_CACHED_SHAPES);
  private readonly shapeB = new Float32Array(MAX_CACHED_SHAPES);
  private readonly shapeC = new Float32Array(MAX_CACHED_SHAPES);
  private readonly shapeEntries: (RawShape | undefined)[] = Array.from({
    length: MAX_CACHED_SHAPES,
  });
  private shapeCount = 0;
  private shapeCursor = 0;

  private readonly candidateHandles: Float64Array;
  private readonly probes: StaticProbe[] | undefined;
  private probeCursor = 0;
  private candidateCount = 0;
  private candidateOverflowed = false;
  private fallbackHandles = new Float64Array(0);
  private fallbackCount = 0;
  activeHandles: Float64Array;
  activeCount = 0;

  private origX = 0;
  private origY = 0;
  private origZ = 0;
  private dirX = 0;
  private dirY = 0;
  private dirZ = 0;
  private centerX = 0;
  private centerY = 0;
  private centerZ = 0;
  private halfX = 0;
  private halfY = 0;
  private halfZ = 0;

  private readonly pushCandidate = (handle: number): boolean => {
    if (this.candidateCount < this.candidateHandles.length) {
      this.candidateHandles[this.candidateCount++] = handle;
      return true;
    }
    this.candidateOverflowed = true;
    return false;
  };

  private readonly pushFallback = (_id: EntityId, handle: number): void => {
    this.fallbackHandles[this.fallbackCount++] = handle;
  };

  constructor(
    readonly native: Native,
    readonly source: "committed" | "preview" | "static",
    readonly work: QueryWorkCounters,
    scratchCapacity = DEFAULT_QUERY_SCRATCH_CAPACITY,
  ) {
    // Allocate JS typed array first so out-of-range capacities fail before acquiring native handles.
    this.candidateHandles = new Float64Array(scratchCapacity);
    if (source === "static")
      this.probes = Array.from({ length: STATIC_PROBES }, () => new StaticProbe());
    this.activeHandles = this.candidateHandles;
    const { raw } = native;
    this.aabbCenter = native.own(new raw.RawVector(0, 0, 0));
    this.aabbHalf = native.own(new raw.RawVector(0, 0, 0));
    this.rayOrigin = native.own(new raw.RawVector(0, 0, 0));
    this.rayDir = native.own(new raw.RawVector(0, 0, 0));
    this.stationary = native.own(new raw.RawVector(0, 0, 0));
    this.identityRotation = native.own(new raw.RawRotation(0, 0, 0, 1));
    native.onFree(() => this.disposeCaches());
  }

  private disposeCaches() {
    for (let i = 0; i < this.rotCount; i++) {
      const entry = this.rotEntries[i];
      if (entry) {
        this.rotEntries[i] = undefined;
        this.native.releaseResource(entry);
      }
    }
    this.rotCount = 0;
    this.rotCursor = 0;
    for (let i = 0; i < this.shapeCount; i++) {
      const entry = this.shapeEntries[i];
      if (entry) {
        this.shapeEntries[i] = undefined;
        this.native.releaseResource(entry);
      }
    }
    this.shapeCount = 0;
    this.shapeCursor = 0;
  }

  setOrigin(x: number, y: number, z: number) {
    if (x !== this.origX) {
      this.origX = x;
      this.rayOrigin.x = x;
    }
    if (y !== this.origY) {
      this.origY = y;
      this.rayOrigin.y = y;
    }
    if (z !== this.origZ) {
      this.origZ = z;
      this.rayOrigin.z = z;
    }
  }

  setDirection(ux: number, uy: number, uz: number) {
    if (ux !== this.dirX) {
      this.dirX = ux;
      this.rayDir.x = ux;
    }
    if (uy !== this.dirY) {
      this.dirY = uy;
      this.rayDir.y = uy;
    }
    if (uz !== this.dirZ) {
      this.dirZ = uz;
      this.rayDir.z = uz;
    }
  }

  acquireRotation(pose: QueryPose3D, ignoreRotation: boolean, charge: boolean): RawRotation {
    const qx = pose.qx ?? 0;
    const qy = pose.qy ?? 0;
    const qz = pose.qz ?? 0;
    const qw = pose.qw ?? 1;
    validateQuaternion(qx, qy, qz, qw);
    if (ignoreRotation || (qx === 0 && qy === 0 && qz === 0 && qw === 1)) {
      return this.identityRotation;
    }
    const fx = Math.fround(qx);
    const fy = Math.fround(qy);
    const fz = Math.fround(qz);
    const fw = Math.fround(qw);
    for (let i = 0; i < this.rotCount; i++) {
      if (
        this.rotQx[i] === fx &&
        this.rotQy[i] === fy &&
        this.rotQz[i] === fz &&
        this.rotQw[i] === fw
      ) {
        return this.rotEntries[i]!;
      }
    }
    const created = new this.native.raw.RawRotation(qx, qy, qz, qw);
    Native.liveResources++;
    if (charge) {
      this.work.wasmAllocs++;
      this.work.jsAllocs++;
    }
    const slot = this.rotCount < MAX_CACHED_ROTATIONS ? this.rotCount++ : this.rotCursor;
    const evicted = this.rotEntries[slot];
    if (evicted) this.native.releaseResource(evicted);
    this.rotQx[slot] = fx;
    this.rotQy[slot] = fy;
    this.rotQz[slot] = fz;
    this.rotQw[slot] = fw;
    this.rotEntries[slot] = created;
    this.rotCursor = (slot + 1) % MAX_CACHED_ROTATIONS;
    return created;
  }

  acquireShape(shape: QueryShape3D, charge: boolean): RawShape {
    let kind: number;
    let a = 0;
    let b = 0;
    let c = 0;
    switch (shape.shape) {
      case "sphere":
        kind = SHAPE_SPHERE;
        a = shape.radius;
        break;
      case "box":
        kind = SHAPE_BOX;
        a = shape.hx;
        b = shape.hy;
        c = shape.hz;
        break;
      case "capsule":
        kind = SHAPE_CAPSULE;
        a = shape.halfHeight;
        b = shape.radius;
        break;
      case "cylinder":
        kind = SHAPE_CYLINDER;
        a = shape.halfHeight;
        b = shape.radius;
        break;
    }
    const fa = Math.fround(a);
    const fb = Math.fround(b);
    const fc = Math.fround(c);
    for (let i = 0; i < this.shapeCount; i++) {
      if (
        this.shapeKind[i] === kind &&
        this.shapeA[i] === fa &&
        this.shapeB[i] === fb &&
        this.shapeC[i] === fc
      ) {
        return this.shapeEntries[i]!;
      }
    }
    const { RawShape } = this.native.raw;
    const created =
      kind === SHAPE_SPHERE
        ? RawShape.ball(a)
        : kind === SHAPE_BOX
          ? RawShape.cuboid(a, b, c)
          : kind === SHAPE_CAPSULE
            ? RawShape.capsule(a, b)
            : RawShape.cylinder(a, b);
    Native.liveResources++;
    if (charge) {
      this.work.wasmAllocs++;
      this.work.jsAllocs++;
    }
    const slot = this.shapeCount < MAX_CACHED_SHAPES ? this.shapeCount++ : this.shapeCursor;
    const evicted = this.shapeEntries[slot];
    if (evicted) this.native.releaseResource(evicted);
    this.shapeKind[slot] = kind;
    this.shapeA[slot] = fa;
    this.shapeB[slot] = fb;
    this.shapeC[slot] = fc;
    this.shapeEntries[slot] = created;
    this.shapeCursor = (slot + 1) % MAX_CACHED_SHAPES;
    return created;
  }

  private fillAllColliders(charge: boolean) {
    const total = this.native.colliderIds.size;
    if (this.fallbackHandles.length < total) {
      this.fallbackHandles = new Float64Array(total);
      if (charge) this.work.jsAllocs++;
    }
    this.fallbackCount = 0;
    this.native.colliderIds.forEach(this.pushFallback);
    this.activeHandles = this.fallbackHandles;
    this.activeCount = this.fallbackCount;
  }

  collectCandidates(
    ox: number,
    oy: number,
    oz: number,
    ux: number,
    uy: number,
    uz: number,
    distance: number,
    extent: number,
    charge: boolean,
  ) {
    // Rapier populates the broad phase during a solver step. Edit scenes never take one.
    if (this.source === "preview") {
      this.fillAllColliders(charge);
      if (charge) this.work.candidates += this.activeCount;
      return;
    }
    const { colliders, broadPhase, narrowPhase, bodies } = this.native;
    const dx = (ux * distance) / 2;
    const dy = (uy * distance) / 2;
    const dz = (uz * distance) / 2;
    const cx = ox + dx;
    const cy = oy + dy;
    const cz = oz + dz;
    const hx = Math.abs(dx) + extent;
    const hy = Math.abs(dy) + extent;
    const hz = Math.abs(dz) + extent;
    // StaticIndex never refits its tree. Exact bounds preserve deck selection and traversal order,
    // and a hit skips wasm-bindgen's per-candidate callback allocations.
    const probes = this.probes;
    if (probes) {
      for (let i = 0; i < probes.length; i++) {
        const probe = probes[i]!;
        if (probe.count < 0) break;
        if (
          probe.cx !== cx ||
          probe.cy !== cy ||
          probe.cz !== cz ||
          probe.hx !== hx ||
          probe.hy !== hy ||
          probe.hz !== hz
        )
          continue;
        this.activeHandles = probe.handles;
        this.activeCount = probe.count;
        if (charge) this.work.candidates += this.activeCount;
        return;
      }
    }
    if (cx !== this.centerX) {
      this.centerX = cx;
      this.aabbCenter.x = cx;
    }
    if (cy !== this.centerY) {
      this.centerY = cy;
      this.aabbCenter.y = cy;
    }
    if (cz !== this.centerZ) {
      this.centerZ = cz;
      this.aabbCenter.z = cz;
    }
    if (hx !== this.halfX) {
      this.halfX = hx;
      this.aabbHalf.x = hx;
    }
    if (hy !== this.halfY) {
      this.halfY = hy;
      this.aabbHalf.y = hy;
    }
    if (hz !== this.halfZ) {
      this.halfZ = hz;
      this.aabbHalf.z = hz;
    }
    this.candidateCount = 0;
    this.candidateOverflowed = false;
    // Exit the native callback before borrowing the collider set for pairwise tests.
    broadPhase.collidersWithAabbIntersectingAabb(
      narrowPhase,
      bodies,
      colliders,
      this.aabbCenter,
      this.aabbHalf,
      this.pushCandidate,
    );
    if (!this.candidateOverflowed) {
      this.activeHandles = this.candidateHandles;
      this.activeCount = this.candidateCount;
      if (probes && this.activeCount <= PROBE_HANDLES) {
        const probe = probes[this.probeCursor]!;
        this.probeCursor = (this.probeCursor + 1) % probes.length;
        probe.cx = cx;
        probe.cy = cy;
        probe.cz = cz;
        probe.hx = hx;
        probe.hy = hy;
        probe.hz = hz;
        probe.count = this.activeCount;
        for (let i = 0; i < probe.count; i++) probe.handles[i] = this.activeHandles[i]!;
      }
    } else {
      if (charge) this.work.scratchFallbacks++;
      this.fillAllColliders(charge);
    }
    if (charge) this.work.candidates += this.activeCount;
  }
}

/** Shared candidate filter across all reusable and full-list queries (-1 rejected, 0 solid, 1 sensor). */
export function passesColliderFilter(
  native: Native,
  handle: number,
  collider: EntityId,
  body: EntityId,
  layers: number,
  mask: number,
  includeSensors: boolean,
  exclude: QueryFilter3D["exclude"],
): -1 | 0 | 1 {
  if (excluded(exclude, collider, body)) return -1;
  const { colliders } = native;
  const sensor = colliders.coIsSensor(handle);
  if (sensor && !includeSensors) return -1;
  const groups = colliders.coCollisionGroups(handle);
  if (!((groups >>> 16) & layers) || !(groups & mask)) return -1;
  return sensor ? 1 : 0;
}

// Rapier's 0.1 mm normal nudge plus float32 cast error at the skin.
export const groundTolerance = 0.001;

// Two overlapping intervals of the same size cover a corridor axis. Keep
// enough room at both the outer face and the seam for a float32 centre.
class ClearanceAxis {
  half = 0;
  first = 0;
  last = 0;

  fit(position: number, extent: number, negative: boolean) {
    const center = Math.fround(position);
    const half = Math.fround(extent);
    const rounding = (Math.abs(center) + half) * 2 ** -23;
    // The pair spans four half sizes. Leave space for both centres to round outwards.
    const span = half + 2 * rounding;
    if (!Number.isFinite(Math.fround(Math.abs(center) + span))) return -1;
    let level = 0;
    let size = Math.fround(groundTolerance * 0.5);
    while (size * 2 <= span) {
      size *= 2;
      level++;
    }
    this.half = size;
    const offset = Math.max(0, half - size);
    let low = center - offset;
    let high = center + offset;
    if (Math.fround(low) > low) low -= rounding;
    if (Math.fround(high) < high) high += rounding;
    this.first = negative ? low : high;
    this.last = negative ? high : low;
    return level;
  }
}

/** Per-scene capsule probes and controller callbacks. */
export class CharacterScratch {
  readonly delta = { x: 0, y: 0, z: 0 };
  readonly relative = { x: 0, y: 0, z: 0 };
  readonly scratchHit = createHitBuffer3D();
  readonly cap = { shape: "sphere" as const, radius: 0 };
  readonly scratchShape = { shape: "capsule" as const, radius: 0, halfHeight: 0 };
  readonly scratchPose = { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 };
  readonly scratchDir = { x: 0, y: 0, z: 0 };
  readonly scratchFilterSingle = { layers: 0xffff, mask: 0xffff, exclude: NULL_ENTITY as EntityId };
  readonly scratchExcludePair: [EntityId, EntityId] = [NULL_ENTITY, NULL_ENTITY];
  readonly scratchFilterPair = { layers: 0xffff, mask: 0xffff, exclude: this.scratchExcludePair };

  readonly pathX = new ClearanceAxis();
  readonly pathY = new ClearanceAxis();
  readonly pathZ = new ClearanceAxis();
  private readonly clearanceBoxes = new Map<number, RawShape>();

  clearanceBox(skin: number) {
    const { basePose, scratchShape, delta, pathX, pathY, pathZ } = this;
    const padded = scratchShape.radius + skin;
    const lift = groundTolerance * 0.5;
    const x = pathX.fit(basePose.x + delta.x * 0.5, padded + Math.abs(delta.x) * 0.5, delta.x < 0);
    const y = pathY.fit(basePose.y + lift, padded + scratchShape.halfHeight - lift, true);
    const z = pathZ.fit(basePose.z + delta.z * 0.5, padded + Math.abs(delta.z) * 0.5, delta.z < 0);
    if (x < 0 || y < 0 || z < 0) return undefined;
    // One byte per scale, independent of the exact velocity.
    const key = (x * 256 + y) * 256 + z;
    let box = this.clearanceBoxes.get(key);
    if (!box) {
      box = this.native.own(this.native.raw.RawShape.cuboid(pathX.half, pathY.half, pathZ.half));
      this.clearanceBoxes.set(key, box);
    }
    return box;
  }

  private deckHandles = new Float64Array(16);
  deckCount = 0;
  deckSkin = 0;

  readonly basePose = { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 };

  constructor(private readonly native: Native) {}
  readonly collectDeck = (handle: number, _collider: EntityId, body: EntityId) => {
    const { colliders, bodies, bodyHandles, scratch } = this.native;
    if (!colliders.coHalfExtents(handle, scratch) || bodies.rbIsDynamic(bodyHandles.get(body)!))
      return;
    const height = scratch[1]!;
    colliders.coRotation(handle, scratch);
    if (scratch[0] !== 0 || scratch[2] !== 0) return;
    colliders.coTranslation(handle, scratch);
    const gap = this.scratchPose.y - scratch[1]! - height - this.deckSkin;
    if (gap < -groundTolerance || gap > groundTolerance) return;
    if (this.deckCount === this.deckHandles.length) {
      const grown = new Float64Array(this.deckHandles.length * 2);
      grown.set(this.deckHandles);
      this.deckHandles = grown;
    }
    this.deckHandles[this.deckCount++] = handle;
  };

  readonly movementFilter = (other: number): boolean => {
    for (let i = 0; i < this.deckCount; i++) {
      if (this.deckHandles[i] === other) return false;
    }
    return (
      this.native.owners.get(this.native.colliderIds.get(other)!) !==
      this.scratchFilterSingle.exclude
    );
  };
}
