import { defineComponent, f32, f64, Read, With, u32, type EntityId, type World } from "@takten/ecs";
import type { App, FrameInfo, WorldRef, WorldTag } from "@takten/core";
import { affine3D, detCos, detSin, mat2d } from "@takten/math";
import { Render, worldOfCamera, type View, type View3D, type ViewRef } from "@takten/render";
import {
  ChildOf,
  DrawnTransforms,
  GlobalTransform2D,
  GlobalTransform3D,
  PrevGlobalTransform2D,
  sampleTransform3D,
  Transform3D,
} from "@takten/transform";

import { Visibility } from "./layer";

export { Visibility };

/**
 * Reports when the entity enters or leaves the picture, through `Visibility`.
 *
 * This is presentation: what is visible depends on the size of the window and on interpolation, which differ
 * between machines. Use it for sounds, effects and loading. A system must not depend on it; for gameplay such as
 * "asleep when far away", compare positions in the simulation.
 */
export const VisibilityNotifier = defineComponent(
  "VisibilityNotifier",
  {
    /** The area watched, in local units: its centre and size. */
    x: f64(0),
    y: f64(0),
    width: f64(32),
    height: f64(32),
  },
  { storage: "sparse", capacity: 1024 },
);

/**
 * Reports geometric frustum entry and exit for a 3D local box on each published spatial view.
 * Presentation only; independent of occlusion and gameplay sight.
 */
export const VisibilityNotifier3D = defineComponent(
  "VisibilityNotifier3D",
  {
    /** Local box centre in metres. */
    x: f32(),
    y: f32(),
    z: f32(),
    /** Local box half-extents in metres. */
    hx: f32(0.5),
    hy: f32(0.5),
    hz: f32(0.5),
    /** Layer bitmask matched against `Camera3D.layerMask`. */
    mask: u32(0xffffffff),
  },
  { storage: "sparse", capacity: 1024 },
);

export interface VisibilityChange {
  readonly entity: EntityId;
  /** False as well when the entity was destroyed while visible. */
  readonly visible: boolean;
}

export interface VisibilityChange3D {
  readonly subject: WorldRef;
  readonly view: ViewRef;
  readonly visible: boolean;
}

export interface VisibilityApi {
  /** Whether any camera showed it last frame. */
  isVisible(e: EntityId): boolean;
  /** Called while a frame is prepared, once per change. Returns a function that stops it. */
  onChange(listener: (change: VisibilityChange) => void): () => void;
  /**
   * Whether `subject` is geometrically visible in `view`, or in any published canvas view when `view` is omitted.
   * Explicitly addressed texture destinations follow their published samples.
   */
  visible3D(subject: WorldRef, view?: ViewRef): boolean;
  /** Called on successful publication for each 3D visibility edge and on removal of a visible subject. */
  onChange3D(listener: (event: VisibilityChange3D) => void): () => void;
}

function viewRefKey(ref: ViewRef): string {
  return `${ref.world}:${ref.entity}:${ref.seat}:${ref.destination ?? "c"}`;
}

interface ViewRecord3D {
  readonly ref: ViewRef;
  game: Set<EntityId>;
  presentation: Set<EntityId>;
  spareGame: Set<EntityId>;
  sparePresentation: Set<EntityId>;
}

export class VisibilityTracker implements VisibilityApi {
  private visible = new Set<EntityId>();
  private readonly listeners = new Set<(change: VisibilityChange) => void>();
  private readonly views3D = new Map<string, ViewRecord3D>();
  private readonly listeners3D = new Set<(event: VisibilityChange3D) => void>();

  isVisible(e: EntityId): boolean {
    return this.visible.has(e);
  }

  onChange(listener: (change: VisibilityChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  visible3D(subject: WorldRef, view?: ViewRef): boolean {
    if (view !== undefined) {
      const record = this.views3D.get(viewRefKey(view));
      if (!record) return false;
      return subject.world === "game"
        ? record.game.has(subject.entity)
        : record.presentation.has(subject.entity);
    }
    for (const record of this.views3D.values()) {
      if (record.ref.destination !== undefined) continue;
      if (
        subject.world === "game"
          ? record.game.has(subject.entity)
          : record.presentation.has(subject.entity)
      ) {
        return true;
      }
    }
    return false;
  }

  onChange3D(listener: (event: VisibilityChange3D) => void): () => void {
    this.listeners3D.add(listener);
    return () => {
      this.listeners3D.delete(listener);
    };
  }

  update(now: Set<EntityId>): Set<EntityId> {
    const before = this.visible;
    this.visible = now;
    for (const entity of before) if (!now.has(entity)) this.send({ entity, visible: false });
    for (const entity of now) if (!before.has(entity)) this.send({ entity, visible: true });
    return before;
  }

  /** @internal */
  acquireRecord3D(key: string, ref: ViewRef): ViewRecord3D {
    let record = this.views3D.get(key);
    if (record) return record;
    record = {
      ref,
      game: new Set(),
      presentation: new Set(),
      spareGame: new Set(),
      sparePresentation: new Set(),
    };
    return record;
  }

  /** @internal */
  commitView3D(
    key: string,
    record: ViewRecord3D,
    nextGame: Set<EntityId>,
    nextPresentation: Set<EntityId>,
    silent: boolean,
  ): void {
    const prevGame = record.game;
    const prevPres = record.presentation;
    const hadRecord = this.views3D.has(key);
    if (!hadRecord) this.views3D.set(key, record);
    record.game = nextGame;
    record.presentation = nextPresentation;
    record.spareGame = prevGame;
    record.sparePresentation = prevPres;

    if (!silent && this.listeners3D.size > 0) {
      if (hadRecord) {
        for (const entity of prevGame) {
          if (!nextGame.has(entity)) {
            this.send3D({ subject: { world: "game", entity }, view: record.ref, visible: false });
          }
        }
        for (const entity of prevPres) {
          if (!nextPresentation.has(entity)) {
            this.send3D({
              subject: { world: "presentation", entity },
              view: record.ref,
              visible: false,
            });
          }
        }
      }
      for (const entity of nextGame) {
        if (!hadRecord || !prevGame.has(entity)) {
          this.send3D({ subject: { world: "game", entity }, view: record.ref, visible: true });
        }
      }
      for (const entity of nextPresentation) {
        if (!hadRecord || !prevPres.has(entity)) {
          this.send3D({
            subject: { world: "presentation", entity },
            view: record.ref,
            visible: true,
          });
        }
      }
    }
    prevGame.clear();
    prevPres.clear();
  }

  /** @internal */
  pruneViews3D(
    activeCanvasKeys: ReadonlySet<string>,
    activeTargetKeys: ReadonlySet<string>,
    silent: boolean,
  ): void {
    for (const [key, record] of this.views3D) {
      const keep =
        record.ref.destination === undefined
          ? activeCanvasKeys.has(key)
          : activeTargetKeys.has(key);
      if (keep) continue;
      this.views3D.delete(key);
      if (!silent && this.listeners3D.size > 0) {
        for (const entity of record.game) {
          this.send3D({ subject: { world: "game", entity }, view: record.ref, visible: false });
        }
        for (const entity of record.presentation) {
          this.send3D({
            subject: { world: "presentation", entity },
            view: record.ref,
            visible: false,
          });
        }
      }
      record.game.clear();
      record.presentation.clear();
    }
  }

  /** @internal */
  removeSubject3D(worldTag: WorldTag, entity: EntityId, silent: boolean): void {
    for (const record of this.views3D.values()) {
      const set = worldTag === "game" ? record.game : record.presentation;
      if (!set.delete(entity)) continue;
      if (!silent && this.listeners3D.size > 0) {
        this.send3D({ subject: { world: worldTag, entity }, view: record.ref, visible: false });
      }
    }
  }

  /** @internal */
  resetSilent3D(): void {
    this.views3D.clear();
  }

  /** @internal */
  dispose(): void {
    this.listeners.clear();
    this.listeners3D.clear();
    this.visible.clear();
    this.views3D.clear();
  }

  private send(change: VisibilityChange): void {
    for (const listener of Array.from(this.listeners)) {
      if (this.listeners.has(listener)) listener(change);
    }
  }

  private send3D(event: VisibilityChange3D): void {
    for (const listener of Array.from(this.listeners3D)) {
      if (this.listeners3D.has(listener)) listener(event);
    }
  }
}

/** Reusable precomputed view-space frustum geometry (zero per-frame heap allocations). */
interface FrustumScratch {
  near: number;
  far: number;
  /** At depth z, half width and height are offset + z * slope. */
  slopeX: number;
  slopeY: number;
  offsetX: number;
  offsetY: number;
  /** 8 frustum vertices in view space: [x, y, z] * 8 */
  readonly corners: Float64Array;
  /** Up to 6 unique frustum edge directions in view space: [x, y, z] * 6 */
  readonly edges: Float64Array;
  edgeCount: number;
}

function createFrustumScratch(): FrustumScratch {
  return {
    near: 0,
    far: 0,
    slopeX: 0,
    slopeY: 0,
    offsetX: 0,
    offsetY: 0,
    corners: new Float64Array(24),
    edges: new Float64Array(18),
    edgeCount: 0,
  };
}

function fillFrustum(scratch: FrustumScratch, view: View3D): void {
  const { projection, viewport } = view;
  const aspect = viewport.width / viewport.height;
  const near = projection.near;
  const far = projection.far;
  const c = scratch.corners;
  const e = scratch.edges;
  scratch.near = near;
  scratch.far = far;

  let nw: number, nh: number, fw: number, fh: number;
  if (projection.kind === "orthographic") {
    nh = projection.height / 2;
    nw = nh * aspect;
    fh = nh;
    fw = nw;
    scratch.slopeX = 0;
    scratch.slopeY = 0;
    scratch.offsetX = nw;
    scratch.offsetY = nh;

    e[0] = 1;
    e[1] = 0;
    e[2] = 0;
    e[3] = 0;
    e[4] = 1;
    e[5] = 0;
    e[6] = 0;
    e[7] = 0;
    e[8] = 1;
    scratch.edgeCount = 3;
  } else {
    const half = projection.fovY / 2;
    const tanY = detSin(half) / detCos(half);
    const tanX = tanY * aspect;
    nh = near * tanY;
    nw = near * tanX;
    fh = far * tanY;
    fw = far * tanX;
    scratch.slopeX = tanX;
    scratch.slopeY = tanY;
    scratch.offsetX = 0;
    scratch.offsetY = 0;

    e[0] = 1;
    e[1] = 0;
    e[2] = 0;
    e[3] = 0;
    e[4] = 1;
    e[5] = 0;
    e[6] = -tanX;
    e[7] = -tanY;
    e[8] = -1;
    e[9] = tanX;
    e[10] = -tanY;
    e[11] = -1;
    e[12] = -tanX;
    e[13] = tanY;
    e[14] = -1;
    e[15] = tanX;
    e[16] = tanY;
    e[17] = -1;
    scratch.edgeCount = 6;
  }

  // 4 near corners, 4 far corners
  c[0] = -nw;
  c[1] = -nh;
  c[2] = -near;
  c[3] = nw;
  c[4] = -nh;
  c[5] = -near;
  c[6] = -nw;
  c[7] = nh;
  c[8] = -near;
  c[9] = nw;
  c[10] = nh;
  c[11] = -near;
  c[12] = -fw;
  c[13] = -fh;
  c[14] = -far;
  c[15] = fw;
  c[16] = -fh;
  c[17] = -far;
  c[18] = -fw;
  c[19] = fh;
  c[20] = -far;
  c[21] = fw;
  c[22] = fh;
  c[23] = -far;
}

function separatedOnAxis(
  ax: number,
  ay: number,
  az: number,
  cx: number,
  cy: number,
  cz: number,
  a0x: number,
  a0y: number,
  a0z: number,
  a1x: number,
  a1y: number,
  a1z: number,
  a2x: number,
  a2y: number,
  a2z: number,
  corners: Float64Array,
): boolean {
  if (ax * ax + ay * ay + az * az < 1e-20) return false;
  const cProj = ax * cx + ay * cy + az * cz;
  const r =
    Math.abs(ax * a0x + ay * a0y + az * a0z) +
    Math.abs(ax * a1x + ay * a1y + az * a1z) +
    Math.abs(ax * a2x + ay * a2y + az * a2z);
  let fMin = Infinity;
  let fMax = -Infinity;
  for (let i = 0; i < 24; i += 3) {
    const proj = ax * corners[i]! + ay * corners[i + 1]! + az * corners[i + 2]!;
    if (proj < fMin) fMin = proj;
    if (proj > fMax) fMax = proj;
  }
  return cProj + r < fMin || cProj - r > fMax;
}

/** Exact SAT frustum-vs-parallelepiped intersection in camera view space. */
function obbIntersectsFrustum(
  scratch: FrustumScratch,
  cx: number,
  cy: number,
  cz: number,
  a0x: number,
  a0y: number,
  a0z: number,
  a1x: number,
  a1y: number,
  a1z: number,
  a2x: number,
  a2y: number,
  a2z: number,
): boolean {
  const { near, far, slopeX, slopeY, offsetX, offsetY } = scratch;
  const depth = -cz;
  const halfWidth = offsetX + depth * slopeX;
  const halfHeight = offsetY + depth * slopeY;
  if (depth >= near && depth <= far && Math.abs(cx) <= halfWidth && Math.abs(cy) <= halfHeight)
    return true;

  const rz = Math.abs(a0z) + Math.abs(a1z) + Math.abs(a2z);
  const front = depth - near;
  const back = far - depth;
  if (front + rz < 0 || back + rz < 0) return false;
  let crossings = Number(front < rz) + Number(back < rz);

  const left = halfWidth + cx;
  const right = halfWidth - cx;
  const rLeft =
    Math.abs(a0x - a0z * slopeX) + Math.abs(a1x - a1z * slopeX) + Math.abs(a2x - a2z * slopeX);
  if (left + rLeft < 0) return false;
  const rRight =
    Math.abs(a0x + a0z * slopeX) + Math.abs(a1x + a1z * slopeX) + Math.abs(a2x + a2z * slopeX);
  if (right + rRight < 0) return false;
  crossings += Number(left < rLeft) + Number(right < rRight);

  const bottom = halfHeight + cy;
  const top = halfHeight - cy;
  const rBottom =
    Math.abs(a0y - a0z * slopeY) + Math.abs(a1y - a1z * slopeY) + Math.abs(a2y - a2z * slopeY);
  if (bottom + rBottom < 0) return false;
  const rTop =
    Math.abs(a0y + a0z * slopeY) + Math.abs(a1y + a1z * slopeY) + Math.abs(a2y + a2z * slopeY);
  if (top + rTop < 0) return false;
  crossings += Number(bottom < rBottom) + Number(top < rTop);
  // If just one plane cuts the box, its inward support point satisfies the other five too.
  if (crossings <= 1) return true;

  const corners = scratch.corners;
  // 3 OBB face normals: cross(A1, A2), cross(A2, A0), cross(A0, A1)
  if (
    separatedOnAxis(
      a1y * a2z - a1z * a2y,
      a1z * a2x - a1x * a2z,
      a1x * a2y - a1y * a2x,
      cx,
      cy,
      cz,
      a0x,
      a0y,
      a0z,
      a1x,
      a1y,
      a1z,
      a2x,
      a2y,
      a2z,
      corners,
    ) ||
    separatedOnAxis(
      a2y * a0z - a2z * a0y,
      a2z * a0x - a2x * a0z,
      a2x * a0y - a2y * a0x,
      cx,
      cy,
      cz,
      a0x,
      a0y,
      a0z,
      a1x,
      a1y,
      a1z,
      a2x,
      a2y,
      a2z,
      corners,
    ) ||
    separatedOnAxis(
      a0y * a1z - a0z * a1y,
      a0z * a1x - a0x * a1z,
      a0x * a1y - a0y * a1x,
      cx,
      cy,
      cz,
      a0x,
      a0y,
      a0z,
      a1x,
      a1y,
      a1z,
      a2x,
      a2y,
      a2z,
      corners,
    )
  ) {
    return false;
  }

  // Edge-edge cross products
  const edges = scratch.edges;
  const edgeLen = scratch.edgeCount * 3;
  for (let i = 0; i < edgeLen; i += 3) {
    const ex = edges[i]!,
      ey = edges[i + 1]!,
      ez = edges[i + 2]!;
    if (
      separatedOnAxis(
        a0y * ez - a0z * ey,
        a0z * ex - a0x * ez,
        a0x * ey - a0y * ex,
        cx,
        cy,
        cz,
        a0x,
        a0y,
        a0z,
        a1x,
        a1y,
        a1z,
        a2x,
        a2y,
        a2z,
        corners,
      ) ||
      separatedOnAxis(
        a1y * ez - a1z * ey,
        a1z * ex - a1x * ez,
        a1x * ey - a1y * ex,
        cx,
        cy,
        cz,
        a0x,
        a0y,
        a0z,
        a1x,
        a1y,
        a1z,
        a2x,
        a2y,
        a2z,
        corners,
      ) ||
      separatedOnAxis(
        a2y * ez - a2z * ey,
        a2z * ex - a2x * ez,
        a2x * ey - a2y * ex,
        cx,
        cy,
        cz,
        a0x,
        a0y,
        a0z,
        a1x,
        a1y,
        a1z,
        a2x,
        a2y,
        a2z,
        corners,
      )
    ) {
      return false;
    }
  }
  return true;
}

function createSpatialNotifiers(app: App, world: World, tag: WorldTag, tracker: VisibilityTracker) {
  const defs = tag === "game" ? app.components : app.presentationComponents;
  if (
    !defs.has(VisibilityNotifier3D.name) ||
    !defs.has(Transform3D.name) ||
    !defs.has(GlobalTransform3D.name)
  ) {
    return undefined;
  }
  const watch = [VisibilityNotifier3D, Transform3D, GlobalTransform3D] as const;
  const query = world.query(...watch.map((def) => With(def)));
  const columns = world.readColumns(VisibilityNotifier3D);
  // Cache the sparse row mapping only. Local bounds and sampled transforms can change
  // between any two view publications, including inside a visibility callback.
  const rows = new Uint16Array(VisibilityNotifier3D.capacity);
  const members: EntityId[] = [];
  let revision = -1;
  function refreshMembers() {
    const next = world.hierarchyRevision(ChildOf, watch);
    if (next !== revision) {
      members.length = query.count();
      for (let i = 0; i < members.length; i++) {
        const entity = query.seek(i);
        members[i] = entity;
        rows[i] = world.indexOf(entity, VisibilityNotifier3D);
      }
      revision = next;
    }
    return members.length;
  }
  world.onRemove(VisibilityNotifier3D, (_, entity) => {
    tracker.removeSubject3D(tag, entity, app.executionPhase === "scrub_resim");
  });
  return {
    world,
    columns,
    refreshMembers,
    members,
    rows,
    matrix: affine3D.identity(),
  };
}

type SpatialWorldNotifiers = NonNullable<ReturnType<typeof createSpatialNotifiers>>;

function evaluateWorldNotifiers(
  source: SpatialWorldNotifiers,
  view: View3D,
  frustum: FrustumScratch,
  alpha: number,
  out: Set<EntityId>,
): void {
  const { world, columns, members, rows, matrix } = source;
  const count = source.refreshMembers();
  if (count === 0) return;
  const layerMask = view.layerMask;
  const vm = view.pose;
  const vm00 = vm.m00,
    vm10 = vm.m10,
    vm20 = vm.m20;
  const vm01 = vm.m01,
    vm11 = vm.m11,
    vm21 = vm.m21;
  const vm02 = vm.m02,
    vm12 = vm.m12,
    vm22 = vm.m22;
  const ex = vm.m03,
    ey = vm.m13,
    ez = vm.m23;
  for (let i = 0; i < count; i++) {
    const entity = members[i]!;
    const row = rows[i]!;
    if ((layerMask & columns.mask[row]!) >>> 0 === 0) continue;
    const ox = columns.x[row]!,
      oy = columns.y[row]!,
      oz = columns.z[row]!;
    const hx = columns.hx[row]!,
      hy = columns.hy[row]!,
      hz = columns.hz[row]!;
    if (
      !Number.isFinite(ox) ||
      !Number.isFinite(oy) ||
      !Number.isFinite(oz) ||
      !(hx >= 0 && Number.isFinite(hx)) ||
      !(hy >= 0 && Number.isFinite(hy)) ||
      !(hz >= 0 && Number.isFinite(hz))
    ) {
      continue;
    }
    const { m00, m10, m20, m01, m11, m21, m02, m12, m22, m03, m13, m23 } = sampleTransform3D(
      world,
      entity,
      alpha,
      matrix,
    );
    const dx = m00 * ox + m01 * oy + m02 * oz + m03 - ex;
    const dy = m10 * ox + m11 * oy + m12 * oz + m13 - ey;
    const dz = m20 * ox + m21 * oy + m22 * oz + m23 - ez;
    const cx = vm00 * dx + vm10 * dy + vm20 * dz;
    const cy = vm01 * dx + vm11 * dy + vm21 * dz;
    const cz = vm02 * dx + vm12 * dy + vm22 * dz;

    const a0x = (vm00 * m00 + vm10 * m10 + vm20 * m20) * hx;
    const a0y = (vm01 * m00 + vm11 * m10 + vm21 * m20) * hx;
    const a0z = (vm02 * m00 + vm12 * m10 + vm22 * m20) * hx;
    const a1x = (vm00 * m01 + vm10 * m11 + vm20 * m21) * hy;
    const a1y = (vm01 * m01 + vm11 * m11 + vm21 * m21) * hy;
    const a1z = (vm02 * m01 + vm12 * m11 + vm22 * m21) * hy;
    const a2x = (vm00 * m02 + vm10 * m12 + vm20 * m22) * hz;
    const a2y = (vm01 * m02 + vm11 * m12 + vm21 * m22) * hz;
    const a2z = (vm02 * m02 + vm12 * m12 + vm22 * m22) * hz;

    if (obbIntersectsFrustum(frustum, cx, cy, cz, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z)) {
      out.add(entity);
    }
  }
}

export function visibilityFrame(app: App) {
  const tracker = app.get(Visibility) as VisibilityTracker;
  app.onDispose(() => tracker.dispose());
  const render = app.tryGet(Render);
  if (!render) return () => {};
  const { world } = app;
  const q = world.query(
    Read(VisibilityNotifier),
    Read(GlobalTransform2D),
    Read(PrevGlobalTransform2D),
  );
  const [area, global, prev] = q.cursors;
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);
  const toScreen = mat2d.identity();
  const p = { x: 0, y: 0 };

  const gameSpatial = createSpatialNotifiers(app, app.world, "game", tracker);
  const presSpatial = app.hasPresentation
    ? createSpatialNotifiers(app, app.presentation, "presentation", tracker)
    : undefined;
  const frustum = createFrustumScratch();

  let lastEpoch = app.timelineEpoch;
  let lastGameRestore = app.world.restoreCount;
  let lastPresRestore = app.hasPresentation ? app.presentation.restoreCount : 0;

  const refFor = (view: View3D, destination?: number): ViewRef => ({
    world: worldOfCamera(view, app.world) === app.world ? "game" : "presentation",
    entity: view.camera,
    seat: view.seat ?? 0,
    ...(destination !== undefined && { destination }),
  });

  /** Compares the area's bounds on screen, so a turned one may count slightly too early. */
  const shows = (view: View): boolean => {
    if (view.kind !== "2d") return false;
    const { matrix, viewport } = view;
    mat2d.multiply(toScreen, matrix, m);
    mat2d.transformPoint(p, toScreen, area.x, area.y);
    const halfW = (Math.abs(toScreen.a) * area.width + Math.abs(toScreen.c) * area.height) / 2;
    const halfH = (Math.abs(toScreen.b) * area.width + Math.abs(toScreen.d) * area.height) / 2;
    return (
      p.x + halfW > viewport.x &&
      p.x - halfW < viewport.x + viewport.width &&
      p.y + halfH > viewport.y &&
      p.y - halfH < viewport.y + viewport.height
    );
  };

  let now = new Set<EntityId>();
  const activeCanvasKeys = new Set<string>();
  const activeTargetKeys = new Set<string>();
  const pendingBaseline = new Set<string>();
  let awaitingPublication = false;

  return ({ alpha }: FrameInfo) => {
    // 2D visibility (unchanged)
    now.clear();
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      drawn.between(m, e, prev, global, alpha);
      if (render.views.some(shows)) now.add(e);
    }
    now = tracker.update(now);

    if (!gameSpatial && !presSpatial) return;

    // Detect timeline restore / epoch jump so visibility rebuilds silently without synthetic edges.
    const curEpoch = app.timelineEpoch;
    const curGameRestore = app.world.restoreCount;
    const curPresRestore = app.hasPresentation ? app.presentation.restoreCount : 0;
    const restored =
      curEpoch !== lastEpoch ||
      curGameRestore !== lastGameRestore ||
      curPresRestore !== lastPresRestore;
    if (restored) {
      lastEpoch = curEpoch;
      lastGameRestore = curGameRestore;
      lastPresRestore = curPresRestore;
      tracker.resetSilent3D();
      pendingBaseline.clear();
      awaitingPublication = true;
    }

    if (render.size.width === 0 || render.size.height === 0) return;
    activeCanvasKeys.clear();
    activeTargetKeys.clear();

    const scheduleView3D = (view: View3D, destination?: number) => {
      const ref = refFor(view, destination);
      const key = viewRefKey(ref);
      if (destination === undefined) activeCanvasKeys.add(key);
      else activeTargetKeys.add(key);

      if (awaitingPublication) pendingBaseline.add(key);
      // Defer evaluation until the view is actually published (held targets and aborted draws do not run).
      render.onPresented(view, () => {
        const record = tracker.acquireRecord3D(key, ref);
        const nextGame = record.spareGame;
        const nextPres = record.sparePresentation;
        nextGame.clear();
        nextPres.clear();
        fillFrustum(frustum, view);
        if (gameSpatial) evaluateWorldNotifiers(gameSpatial, view, frustum, alpha, nextGame);
        if (presSpatial) evaluateWorldNotifiers(presSpatial, view, frustum, alpha, nextPres);
        tracker.commitView3D(key, record, nextGame, nextPres, pendingBaseline.delete(key));
      });
    };

    for (const view of render.views) {
      if (view.kind === "3d") scheduleView3D(view);
    }
    for (const target of render.targetViews) {
      if (target.view.kind === "3d") scheduleView3D(target.view, target.texture);
    }

    // Also keep keys of any still-displayed held targets so canvas presentation doesn't prune them.
    const lastCanvasView = render.views[render.views.length - 1];
    if (lastCanvasView) {
      render.onPresented(lastCanvasView, () => {
        awaitingPublication = false;
        for (const target of render.targetViews) {
          const displayed = render.displayedTarget(target.texture);
          if (displayed?.kind === "3d") {
            activeTargetKeys.add(viewRefKey(refFor(displayed, target.texture)));
          }
        }
        for (const key of pendingBaseline)
          if (!activeCanvasKeys.has(key) && !activeTargetKeys.has(key)) pendingBaseline.delete(key);
        tracker.pruneViews3D(activeCanvasKeys, activeTargetKeys, restored);
      });
    }
  };
}
