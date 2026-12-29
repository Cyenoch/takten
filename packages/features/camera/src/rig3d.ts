import type { App, FrameInfo } from "@takten/core";
import {
  bool,
  u16,
  defineComponent,
  eid,
  enumField,
  f64,
  type ComponentSnapshot,
  type EntityId,
  type World,
} from "@takten/ecs";
import { affine3D, v2, type Affine3D, type Vec3 } from "@takten/math";
import type { DisplayMetrics } from "@takten/platform";
import {
  createHitBuffer3D,
  createOverlapBuffer3D,
  Physics3D,
  type QueryFilter3D,
} from "@takten/physics3d";
import {
  projectionSpan3D,
  view3D,
  worldOfCamera,
  type RenderApi,
  type View3D,
  type Projection3D,
} from "@takten/render";
import { CameraShake } from "./components";
import { renderedView, valueNoise } from "./view";
import { MAX_VIEW_SHIFT, RADIANS_PER_DEGREE, viewingDistancePx } from "./views";
import { sampleTransform3D, transform3DRevision, Transform3D } from "@takten/transform";
import {
  KICK_STIFFNESS,
  smoothstep,
  type CameraLocalState,
  type LocalChoice,
  type OrbitInput,
  type Pending,
  type Subject3D,
} from "./local";

/** Attach to Camera3D. Angles are radians. Positive pitch raises the eye above the pivot. */
export const CameraRig3D = defineComponent(
  "CameraRig3D",
  {
    subject: eid(),
    mode: enumField(["follow", "orbit"]),
    /** Coordinate frame of the pivot and eye offsets. */
    frame: enumField(["world", "subject"]),
    pivotX: f64(0),
    pivotY: f64(0),
    pivotZ: f64(0),
    offsetX: f64(0),
    offsetY: f64(0),
    offsetZ: f64(5),
    yaw: f64(0),
    pitch: f64(0),
    distance: f64(5),
    minPitch: f64(-Math.PI / 2),
    maxPitch: f64(Math.PI / 2),
    minDistance: f64(0.1),
    maxDistance: f64(1000),
    /** Pivot lag in seconds. */
    smoothing: f64(0),
    clock: enumField(["scaled", "real"]),
    /** Sweep a box enclosing the eye and near plane through the committed Physics3D scene. */
    protect: bool(false),
    margin: f64(0.03),
    /** Seconds to ease back out after an obstruction clears. */
    recovery: f64(0.2),
    layers: u16(0xffff),
    mask: u16(0xffff),
    /** Optional additional rigid body or collider in the simulation World. */
    exclude: eid(),
  },
  { storage: "sparse", capacity: 16 },
);

type Rig = ComponentSnapshot<typeof CameraRig3D.schema>;
type ShakeConfig = ComponentSnapshot<typeof CameraShake.schema>;
export interface SpatialFrame {
  readonly app: App;
  readonly render: RenderApi;
  readonly frame: FrameInfo;
  readonly display?: DisplayMetrics;
  readonly devicePixelRatio: number;
}

export interface CameraShot3D {
  readonly pivot: Readonly<Vec3>;
  readonly desired: Readonly<Vec3>;
  readonly eye: Readonly<Vec3>;
  readonly distance: number;
  readonly status:
    "disabled" | "uncommitted" | "clear" | "constrained" | "recovering" | "blocked-origin";
  readonly collider?: EntityId;
  readonly step?: number;
  readonly nearWidth: number;
  readonly nearHeight: number;
  readonly margin: number;
}

interface Binding {
  readonly world: World;
  readonly subject: EntityId;
  readonly revision: number;
  readonly mode: Rig["mode"];
  readonly frame: Rig["frame"];
}
interface Motion extends Binding {
  readonly yaw: number;
  readonly pitch: number;
  readonly radius: number;
}
interface Tracking extends Motion {
  readonly shot: CameraShot3D;
  readonly baseShot: CameraShot3D;
}
interface ShakeChannel3D {
  trauma: number;
  seconds: number;
  kickX: number;
  vx: number;
  kickY: number;
  vy: number;
  kickZ: number;
  vz: number;
  roll: number;
  vRoll: number;
  angX: number;
  vAngX: number;
  angY: number;
  vAngY: number;
}
interface ShakeState3D {
  readonly revision: number;
  readonly scaled: ShakeChannel3D;
  readonly real: ShakeChannel3D;
}
interface Timeline {
  readonly epoch: number;
  readonly gameRestore: number;
  readonly cameraRestore: number;
  readonly cameraRevision: number;
}
interface History extends Timeline {
  readonly tracking?: Tracking;
  readonly shake?: ShakeState3D;
}
interface OrbitOwner extends Timeline {
  readonly target: Binding | undefined;
  readonly destination: number | "canvas";
}
export interface PendingOrbit {
  readonly owner: OrbitOwner;
  yaw: number;
  pitch: number;
  distance: number;
}

function timeline(app: App, world: World, camera: EntityId): Timeline {
  return {
    epoch: app.timelineEpoch,
    gameRestore: app.world.restoreCount,
    cameraRestore: world.restoreCount,
    cameraRevision: transform3DRevision(world, camera),
  };
}

function sameTimeline(a: Timeline, b: Timeline) {
  return (
    a.epoch === b.epoch && a.gameRestore === b.gameRestore && a.cameraRestore === b.cameraRestore
  );
}

function binding(
  app: App,
  world: World,
  camera: EntityId,
  rig: Rig,
  override?: Subject3D,
): Binding | undefined {
  const owner = override?.world ?? world;
  const subject = override?.entity ?? rig.subject;
  if (owner !== world && owner !== app.world)
    throw new Error(`[camera] entity ${camera} subject belongs to a different app`);
  if (!owner.isAlive(subject) || !owner.has(subject, Transform3D)) return undefined;
  return {
    world: owner,
    subject,
    revision: transform3DRevision(owner, subject),
    mode: rig.mode,
    frame: rig.frame,
  };
}

function sameBinding(a: Binding, b: Binding) {
  return (
    a.world === b.world &&
    a.subject === b.subject &&
    a.revision === b.revision &&
    a.mode === b.mode &&
    a.frame === b.frame
  );
}

function matches(
  owner: OrbitOwner,
  time: Timeline,
  target: Binding | undefined,
  destination: OrbitOwner["destination"],
) {
  return (
    owner.destination === destination &&
    sameTimeline(owner, time) &&
    owner.cameraRevision === time.cameraRevision &&
    (owner.target && target ? sameBinding(owner.target, target) : owner.target === target)
  );
}

export function queueOrbit(
  app: App,
  world: World,
  camera: EntityId,
  state: CameraLocalState,
  input: OrbitInput,
  destination: OrbitOwner["destination"],
) {
  if (!world.has(camera, CameraRig3D)) return;
  const rig = world.get(camera, CameraRig3D);
  if (rig.mode !== "orbit") return;
  const target = binding(app, world, camera, rig, state.subject);
  if (!target) return;
  const time = timeline(app, world, camera);
  const prior =
    state.orbit && matches(state.orbit.owner, time, target, destination) ? state.orbit : undefined;
  const yaw = (prior?.yaw ?? 0) + (input.yaw ?? 0);
  const pitch = (prior?.pitch ?? 0) + (input.pitch ?? 0);
  const distance = (prior?.distance ?? 0) + (input.distance ?? 0);
  if (![yaw, pitch, distance].every(Number.isFinite))
    throw new Error(`[camera] entity ${camera}: orbit needs finite deltas`);
  const owner = prior?.owner ?? { ...time, target, destination };
  state.orbit = { owner, yaw, pitch, distance };
}

// The renderer retains exactly the sample that was written, including on a held target.
const histories = new WeakMap<View3D, History>();
export function cameraShot3D(view: View3D): CameraShot3D | undefined {
  return histories.get(view)?.tracking?.shot;
}

function validate(camera: EntityId, rig: Rig) {
  const fail = (field: string, expected: string): never => {
    throw new Error(`[camera] entity ${camera} CameraRig3D.${field} must be ${expected}`);
  };
  for (const [key, value] of Object.entries(rig))
    if (typeof value === "number" && !Number.isFinite(value)) fail(key, "finite");
  if (rig.minDistance <= 0 || rig.minDistance > rig.maxDistance)
    fail("minDistance", "positive and <= maxDistance");
  if (rig.minPitch < -Math.PI / 2 || rig.maxPitch > Math.PI / 2 || rig.minPitch > rig.maxPitch)
    fail("minPitch", "<= maxPitch and both within ±π/2");
  if (rig.margin < 0) fail("margin", "nonnegative");
  if (rig.recovery < 0) fail("recovery", "nonnegative");
  if (rig.smoothing < 0) fail("smoothing", "nonnegative");
  if (rig.mode === "follow" && Math.hypot(rig.offsetX, rig.offsetY, rig.offsetZ) === 0)
    fail("offset", "nonzero");
}

export function lookAt(pivot: Vec3, offset: Vec3, prior?: View3D): Affine3D {
  const length = Math.hypot(offset.x, offset.y, offset.z);
  const x = offset.x / length,
    y = offset.y / length,
    z = offset.z / length;
  const horizontal = Math.hypot(x, z);
  // At an exact pole the previous right axis fixes roll. The initial reference is +X.
  const rx = horizontal > 1e-10 ? z / horizontal : (prior?.pose.m00 ?? 1);
  const rz = horizontal > 1e-10 ? -x / horizontal : (prior?.pose.m20 ?? 0);
  const norm = Math.hypot(rx, rz);
  const a = norm > 1e-10 ? rx / norm : 1;
  const b = norm > 1e-10 ? rz / norm : 0;
  return {
    m00: a,
    m10: 0,
    m20: b,
    m01: y * b,
    m11: z * a - x * b,
    m21: -y * a,
    m02: x,
    m12: y,
    m22: z,
    m03: pivot.x + offset.x,
    m13: pivot.y + offset.y,
    m23: pivot.z + offset.z,
  };
}

function track(
  rig: Rig,
  subjectPose: Readonly<Affine3D>,
  dt: number,
  input?: OrbitInput,
  previous?: Tracking,
  prior?: View3D,
) {
  const yaw = (previous?.yaw ?? 0) + (input?.yaw ?? 0);
  const pitch = v2.clamp(
    rig.pitch + (previous?.pitch ?? 0) + (input?.pitch ?? 0),
    rig.minPitch,
    rig.maxPitch,
  );
  const radius = v2.clamp(
    rig.distance + (previous?.radius ?? 0) + (input?.distance ?? 0),
    rig.minDistance,
    rig.maxDistance,
  );
  const offset =
    rig.mode === "follow"
      ? { x: rig.offsetX, y: rig.offsetY, z: rig.offsetZ }
      : {
          x: radius * Math.sin(rig.yaw + yaw) * Math.cos(pitch),
          y: radius * Math.sin(pitch),
          z: radius * Math.cos(rig.yaw + yaw) * Math.cos(pitch),
        };
  const pivot = { x: rig.pivotX, y: rig.pivotY, z: rig.pivotZ };
  if (rig.frame === "subject") {
    const rotation = { ...subjectPose, m03: 0, m13: 0, m23: 0 };
    affine3D.transformPoint(offset, rotation, offset);
    affine3D.transformPoint(pivot, rotation, pivot);
  }
  pivot.x += subjectPose.m03;
  pivot.y += subjectPose.m13;
  pivot.z += subjectPose.m23;
  if (previous && rig.smoothing > 0) {
    const k = 1 - Math.exp(-dt / rig.smoothing);
    for (const axis of ["x", "y", "z"] as const)
      pivot[axis] = v2.lerpScalar(previous.shot.pivot[axis], pivot[axis], k);
  }
  return {
    pivot,
    yaw,
    pitch: pitch - rig.pitch,
    radius: radius - rig.distance,
    pose: lookAt(pivot, offset, prior),
  };
}

function blendLens(a: Projection3D, b: Projection3D, t: number): Projection3D {
  const near = v2.lerpScalar(a.near, b.near, t);
  const far = v2.lerpScalar(a.far, b.far, t);
  if (a.kind === "perspective" && b.kind === "perspective")
    return { kind: b.kind, near, far, fovY: v2.lerpScalar(a.fovY, b.fovY, t) };
  if (a.kind === "orthographic" && b.kind === "orthographic")
    return { kind: b.kind, near, far, height: v2.lerpScalar(a.height, b.height, t) };
  return b;
}

function blendRange(source: View3D, target: View3D, t: number): View3D["range"] {
  if (!source.range && !target.range) return undefined;
  const endpoint = (view: View3D) =>
    view.range ?? {
      horizonStart: view.projection.far,
      horizonEnd: view.projection.far,
      shadowFadeStart: view.projection.far,
      shadowDistance: view.projection.far,
      shadowStrength: 1,
    };
  const a = endpoint(source);
  const b = endpoint(target);
  return {
    horizonStart: v2.lerpScalar(a.horizonStart, b.horizonStart, t),
    horizonEnd: v2.lerpScalar(a.horizonEnd, b.horizonEnd, t),
    shadowFadeStart: v2.lerpScalar(a.shadowFadeStart, b.shadowFadeStart, t),
    shadowDistance: v2.lerpScalar(a.shadowDistance, b.shadowDistance, t),
    shadowStrength: v2.lerpScalar(a.shadowStrength, b.shadowStrength, t),
  };
}

function interpolate(source: View3D, target: View3D, t: number): View3D {
  if (t === 0)
    return { ...target, pose: source.pose, projection: source.projection, range: source.range };
  if (t === 1) return target;
  const start = affine3D.decompose(source.pose);
  const end = affine3D.decompose(target.pose);
  const pose = affine3D.fromTRS(
    affine3D.identity(),
    affine3D.interpolate({ ...start }, start, end, t),
  );
  return view3D({
    ...target,
    pose,
    range: blendRange(source, target, t),
    projection: blendLens(source.projection, target.projection, t),
  });
}

const DEFAULT_SHAKE_3D: ShakeConfig = {
  decay: 1.5,
  maxOffset: 16,
  maxRotation: 0.04,
  frequency: 8,
  insideBounds: false,
  depthMetres: 10,
  maxDolly: 0,
  maxYaw: 0,
  maxPitch: 0,
};

function emptyChannel3D(): ShakeChannel3D {
  return {
    trauma: 0,
    seconds: 0,
    kickX: 0,
    vx: 0,
    kickY: 0,
    vy: 0,
    kickZ: 0,
    vz: 0,
    roll: 0,
    vRoll: 0,
    angX: 0,
    vAngX: 0,
    angY: 0,
    vAngY: 0,
  };
}

function cloneChannel3D(ch?: ShakeChannel3D): ShakeChannel3D {
  return ch ? { ...ch } : emptyChannel3D();
}

function spring1D(p: number, v: number, dt: number): [number, number] {
  if (dt === 0) return [p, v];
  const w = KICK_STIFFNESS;
  const decay = Math.exp(-w * dt);
  const c = v + w * p;
  const nextP = (p + c * dt) * decay;
  const nextV = (v - w * c * dt) * decay;
  return Math.abs(nextP) < 1e-12 && Math.abs(nextV) < 1e-12 ? [0, 0] : [nextP, nextV];
}

function applyLocalShakePose(
  m: Readonly<Affine3D>,
  lx: number,
  ly: number,
  lz: number,
  yaw: number,
  pitch: number,
  roll: number,
): Affine3D {
  const cy = Math.cos(yaw),
    sy = Math.sin(yaw);
  const cp = Math.cos(pitch),
    sp = Math.sin(pitch);
  const cr = Math.cos(roll),
    sr = Math.sin(roll);
  const l00 = cy * cr + sy * sp * sr;
  const l01 = -cy * sr + sy * sp * cr;
  const l02 = sy * cp;
  const l10 = cp * sr;
  const l11 = cp * cr;
  const l12 = -sp;
  const l20 = -sy * cr + cy * sp * sr;
  const l21 = sy * sr + cy * sp * cr;
  const l22 = cy * cp;
  return {
    m00: m.m00 * l00 + m.m01 * l10 + m.m02 * l20,
    m10: m.m10 * l00 + m.m11 * l10 + m.m12 * l20,
    m20: m.m20 * l00 + m.m21 * l10 + m.m22 * l20,
    m01: m.m00 * l01 + m.m01 * l11 + m.m02 * l21,
    m11: m.m10 * l01 + m.m11 * l11 + m.m12 * l21,
    m21: m.m20 * l01 + m.m21 * l11 + m.m22 * l21,
    m02: m.m00 * l02 + m.m01 * l12 + m.m02 * l22,
    m12: m.m10 * l02 + m.m11 * l12 + m.m12 * l22,
    m22: m.m20 * l02 + m.m21 * l12 + m.m22 * l22,
    m03: m.m03 + lx * m.m00 + ly * m.m01 + lz * m.m02,
    m13: m.m13 + lx * m.m10 + ly * m.m11 + lz * m.m12,
    m23: m.m23 + lx * m.m20 + ly * m.m21 + lz * m.m22,
  };
}

function channelIsActive(ch: ShakeChannel3D): boolean {
  return (
    ch.trauma > 0 ||
    ch.kickX !== 0 ||
    ch.vx !== 0 ||
    ch.kickY !== 0 ||
    ch.vy !== 0 ||
    ch.kickZ !== 0 ||
    ch.vz !== 0 ||
    ch.roll !== 0 ||
    ch.vRoll !== 0 ||
    ch.angX !== 0 ||
    ch.vAngX !== 0 ||
    ch.angY !== 0 ||
    ch.vAngY !== 0
  );
}

interface Kick3D extends Pending {
  z: number;
  roll: number;
}

export interface PendingShake3D {
  readonly owner: OrbitOwner;
  readonly scaled: Kick3D;
  readonly real: Kick3D;
  readonly legacy: Kick3D;
}

function emptyKick(): Kick3D {
  return { trauma: 0, floor: 0, x: 0, y: 0, z: 0, roll: 0, angleX: 0, angleY: 0 };
}

function newShake(owner: OrbitOwner): PendingShake3D {
  return { owner, scaled: emptyKick(), real: emptyKick(), legacy: emptyKick() };
}

export function queueShake(
  app: App,
  world: World,
  camera: EntityId,
  state: CameraLocalState,
  destination: OrbitOwner["destination"],
): PendingShake3D {
  const time = timeline(app, world, camera);
  const target = world.has(camera, CameraRig3D)
    ? binding(app, world, camera, world.get(camera, CameraRig3D), state.subject)
    : undefined;
  if (!state.queued || !matches(state.queued.owner, time, target, destination)) {
    state.queued = newShake({ ...time, target, destination });
  }
  return state.queued;
}

function mergeKick(into: Kick3D, from: Pending, z = 0, roll = 0) {
  into.trauma += from.trauma;
  into.floor = Math.max(into.floor, from.floor);
  into.x += from.x;
  into.y += from.y;
  into.z += z;
  into.roll += roll;
  into.angleX += from.angleX;
  into.angleY += from.angleY;
}

function applyKick(channel: ShakeChannel3D, kick: Kick3D) {
  channel.trauma = Math.max(channel.trauma + kick.trauma, kick.floor);
  channel.vx += kick.x;
  channel.vy += kick.y;
  channel.vz += kick.z;
  channel.vRoll += kick.roll;
  channel.vAngX += kick.angleX;
  channel.vAngY += kick.angleY;
}

export function resolveShot(
  world: World,
  authored: View3D,
  local: LocalChoice,
  destination: number | "canvas",
  { app, frame, render, display, devicePixelRatio }: SpatialFrame,
): View3D {
  const { camera, seat } = authored;
  const state = local.stateFor(camera);
  const canvas = destination === "canvas";
  const displayed = renderedView(app, { world, camera, destination });
  const prior =
    displayed?.kind === "3d" &&
    displayed.seat === seat &&
    displayed.projection.kind === authored.projection.kind
      ? displayed
      : undefined;
  const time = timeline(app, world, camera);
  function currentHistory(view: View3D) {
    const entry = histories.get(view);
    return entry && sameTimeline(entry, time) ? entry : undefined;
  }
  const last = prior && currentHistory(prior);
  const history = last?.cameraRevision === time.cameraRevision ? last : undefined;
  const rig = world.has(camera, CameraRig3D) ? world.get(camera, CameraRig3D) : undefined;
  const clock = state?.motion?.clock ?? rig?.clock ?? "scaled";
  const dt = clock === "real" ? frame.realDt : frame.dt;
  const pending = state?.orbit;
  const consume = app.executionPhase === "playing" || app.isEditorPreview || frame.dt > 0;
  let view = authored;
  let motion: (Motion & { pivot: Vec3 }) | undefined;
  let previous: Tracking | undefined;
  if (rig) {
    validate(camera, rig);
    const target = binding(app, world, camera, rig, state?.subject);
    if (target) {
      const { world: owner, subject } = target;
      const subjectPose = sampleTransform3D(owner, subject, frame.alpha);
      const basis = affine3D.decompose(subjectPose);
      if ([basis.scaleX, basis.scaleY, basis.scaleZ].some((s) => Math.abs(s - 1) > 1e-9))
        throw new Error(`[camera] entity ${camera} subject ${subject} needs a rigid pose`);
      const prev = history?.tracking;
      previous = prev && sameBinding(prev, target) ? prev : undefined;
      const input =
        consume && pending && matches(pending.owner, time, target, destination)
          ? pending
          : undefined;
      const { pose, ...offset } = track(
        rig,
        subjectPose,
        dt,
        input,
        previous,
        previous ? prior : undefined,
      );
      view = view3D({ ...authored, pose });
      motion = { ...offset, ...target };
    }
  }
  const blend = state?.blend;
  let source: View3D | undefined;
  let t = 0;
  if (blend && canvas && (!rig || motion)) {
    if (blend.from3D) {
      // A cut, lost subject or discontinuity ends the transition, even for the same camera.
      if (history && (!rig || previous)) {
        source = blend.from3D;
        const elapsed = (blend.clock ?? clock) === "real" ? frame.realDt : frame.dt;
        t = Math.min(1, blend.t + elapsed / blend.seconds);
      }
    } else {
      const start = render.displayedViews.length === 1 ? render.displayedViews[0] : undefined;
      if (
        start?.kind === "3d" &&
        currentHistory(start) &&
        start.seat === seat &&
        start.projection.kind === authored.projection.kind &&
        worldOfCamera(start, app.world) === world
      )
        source = start;
    }
    if (source) view = interpolate(source, view, (blend.ease ?? smoothstep)(t));
  }
  let tracking: Tracking | undefined;
  let exclude: EntityId[] = [];
  if (rig && motion) {
    exclude = [...(state?.subject?.exclude ?? [])];
    if (motion.world === app.world) exclude.push(motion.subject);
    if (rig.exclude) exclude.push(rig.exclude);
    const shot = protectShot(app, view, motion.pivot, rig, dt, exclude, previous?.baseShot);
    tracking = { ...motion, shot, baseShot: shot };
    if (shot.eye !== shot.desired)
      view = { ...view, pose: { ...view.pose, m03: shot.eye.x, m13: shot.eye.y, m23: shot.eye.z } };
  }

  // Keep submissions made after preparation separate from the batch awaiting publication.
  // A held target merges at most two batches, regardless of how long the hold lasts.
  const hasShakeComp = world.has(camera, CameraShake);
  let batch = state.staged;
  if (batch && !matches(batch.owner, time, motion, destination)) batch = undefined;
  const queued = state.queued;
  state.queued = undefined;
  if (queued && matches(queued.owner, time, motion, destination)) {
    if (!batch) batch = queued;
    else
      for (const key of ["real", "scaled", "legacy"] as const) {
        const kick = queued[key];
        mergeKick(batch[key], kick, kick.z, kick.roll);
      }
  }
  const broadcast = canvas && hasShakeComp ? local.pending.get(null) : undefined;
  if (broadcast) {
    batch ??= newShake({ ...time, target: motion, destination });
    mergeKick(batch.legacy, broadcast);
  }
  state.staged = batch;
  const priorShake = history?.shake;
  const prevShake =
    priorShake?.revision === state.shakeRevision &&
    (!rig ? !history?.tracking : previous !== undefined)
      ? priorShake
      : undefined;
  const strength = v2.clamp(local.strength, 0, 1);
  const maxTrauma = state.motion?.maxTrauma ?? 1;
  let nextShake: ShakeState3D | undefined;
  const hasAnyImpulse =
    batch || (prevShake && (channelIsActive(prevShake.scaled) || channelIsActive(prevShake.real)));

  if (hasAnyImpulse && !display?.reducedMotion && strength > 0) {
    const s = hasShakeComp ? world.get(camera, CameraShake) : DEFAULT_SHAKE_3D;
    const scaled = cloneChannel3D(prevShake?.scaled);
    const real = cloneChannel3D(prevShake?.real);
    scaled.trauma = Math.max(0, scaled.trauma - s.decay * frame.dt);
    real.trauma = Math.max(0, real.trauma - s.decay * frame.realDt);
    if (batch) {
      if (hasShakeComp) applyKick(clock === "real" ? real : scaled, batch.legacy);
      applyKick(scaled, batch.scaled);
      applyKick(real, batch.real);
    }
    const total = scaled.trauma + real.trauma;
    if (total > maxTrauma) {
      scaled.trauma *= maxTrauma / total;
      real.trauma *= maxTrauma / total;
    }

    // Advance springs & noise clocks by their respective dt (0 during hold for scaled!).
    if (frame.dt > 0) {
      [scaled.kickX, scaled.vx] = spring1D(scaled.kickX, scaled.vx, frame.dt);
      [scaled.kickY, scaled.vy] = spring1D(scaled.kickY, scaled.vy, frame.dt);
      [scaled.kickZ, scaled.vz] = spring1D(scaled.kickZ, scaled.vz, frame.dt);
      [scaled.roll, scaled.vRoll] = spring1D(scaled.roll, scaled.vRoll, frame.dt);
      [scaled.angX, scaled.vAngX] = spring1D(scaled.angX, scaled.vAngX, frame.dt);
      [scaled.angY, scaled.vAngY] = spring1D(scaled.angY, scaled.vAngY, frame.dt);
      scaled.seconds += frame.dt;
    }
    if (frame.realDt > 0) {
      [real.kickX, real.vx] = spring1D(real.kickX, real.vx, frame.realDt);
      [real.kickY, real.vy] = spring1D(real.kickY, real.vy, frame.realDt);
      [real.kickZ, real.vz] = spring1D(real.kickZ, real.vz, frame.realDt);
      [real.roll, real.vRoll] = spring1D(real.roll, real.vRoll, frame.realDt);
      [real.angX, real.vAngX] = spring1D(real.angX, real.vAngX, frame.realDt);
      [real.angY, real.vAngY] = spring1D(real.angY, real.vAngY, frame.realDt);
      real.seconds += frame.realDt;
    }
    nextShake = { scaled, real, revision: state.shakeRevision };

    // Calibrated limits: convert perspective at target depth or depthMetres, orthographic via world span.
    const refDepth =
      tracking && tracking.shot.distance > 0
        ? tracking.shot.distance
        : s.depthMetres > 0 && Number.isFinite(s.depthMetres)
          ? s.depthMetres
          : 10;
    const worldSpanY = projectionSpan3D(view.projection, refDepth);
    const pxPerMetre = view.viewport.height / worldSpanY;
    const visual = canvas ? local.visualShake : undefined;

    let maxLateral = s.maxOffset;
    let maxRoll = s.maxRotation;
    let maxDolly = s.maxDolly;
    let maxYaw = s.maxYaw;
    let maxPitch = s.maxPitch;
    let worldPerRadian = 0;

    if (visual) {
      const viewDistPx = viewingDistancePx(visual, display, devicePixelRatio, render.size);
      const maxOffsetPx = Math.min(
        viewDistPx * Math.tan(visual.offsetDegrees * RADIANS_PER_DEGREE),
        MAX_VIEW_SHIFT * Math.min(view.viewport.width, view.viewport.height),
      );
      maxLateral = Math.min(maxLateral, maxOffsetPx / pxPerMetre);
      worldPerRadian = viewDistPx / pxPerMetre;
      const rollFraction = Math.min(
        1,
        (viewDistPx * Math.tan(visual.rollDegrees * RADIANS_PER_DEGREE)) /
          Math.hypot(view.viewport.width, view.viewport.height),
      );
      maxRoll = Math.min(maxRoll, 2 * Math.asin(rollFraction));
      const maxAngularRad = Math.atan2(maxLateral, refDepth);
      if (maxYaw > 0) maxYaw = Math.min(maxYaw, maxAngularRad);
      if (maxPitch > 0) maxPitch = Math.min(maxPitch, maxAngularRad);
      const halfDiag = 0.5 * Math.hypot(view.viewport.width, view.viewport.height);
      const maxVisualDolly =
        view.projection.kind === "perspective" && halfDiag > 0
          ? refDepth * (maxOffsetPx / halfDiag)
          : maxLateral;
      if (maxDolly > 0) maxDolly = Math.min(maxDolly, maxVisualDolly);
    }

    const evalNoise = (ch: ShakeChannel3D) => {
      const amp = ch.trauma * (scaled.trauma + real.trauma);
      if (amp <= 0) return { x: 0, y: 0, z: 0, roll: 0, yaw: 0, pitch: 0 };
      const nt = ch.seconds * s.frequency;
      return {
        x: amp * maxLateral * valueNoise(0, nt),
        y: amp * maxLateral * valueNoise(1, nt),
        z: amp * maxDolly * valueNoise(3, nt),
        roll: amp * maxRoll * valueNoise(2, nt),
        yaw: amp * maxYaw * valueNoise(4, nt),
        pitch: amp * maxPitch * valueNoise(5, nt),
      };
    };
    const ns = evalNoise(scaled);
    const nr = evalNoise(real);

    let angWorldX = 0;
    let angWorldY = 0;
    if (visual) {
      const ax = scaled.angX + real.angX;
      const ay = scaled.angY + real.angY;
      const degrees = Math.hypot(ax, ay);
      if (degrees > 0) {
        const radians = Math.min(degrees * RADIANS_PER_DEGREE, Math.PI / 2 - 1e-6);
        const worldPerDegree = (Math.tan(radians) * worldPerRadian) / degrees;
        angWorldX = ax * worldPerDegree;
        angWorldY = ay * worldPerDegree;
      }
    }

    let lx = ns.x + nr.x + scaled.kickX + real.kickX + angWorldX;
    let ly = ns.y + nr.y + scaled.kickY + real.kickY + angWorldY;
    const latLen = Math.hypot(lx, ly);
    if (latLen > maxLateral && maxLateral >= 0) {
      const scale = maxLateral === 0 ? 0 : maxLateral / latLen;
      lx *= scale;
      ly *= scale;
    }

    let lz = ns.z + nr.z + scaled.kickZ + real.kickZ;
    if (Math.abs(lz) > maxDolly) lz = Math.sign(lz) * maxDolly;

    let rollOut = ns.roll + nr.roll + scaled.roll + real.roll;
    if (Math.abs(rollOut) > maxRoll) rollOut = Math.sign(rollOut) * maxRoll;

    let yawOut = ns.yaw + nr.yaw;
    if (Math.abs(yawOut) > maxYaw) yawOut = Math.sign(yawOut) * maxYaw;

    let pitchOut = ns.pitch + nr.pitch;
    if (Math.abs(pitchOut) > maxPitch) pitchOut = Math.sign(pitchOut) * maxPitch;

    lx *= strength;
    ly *= strength;
    lz *= strength;
    rollOut *= strength;
    yawOut *= strength;
    pitchOut *= strength;

    if (lx !== 0 || ly !== 0 || lz !== 0 || rollOut !== 0 || yawOut !== 0 || pitchOut !== 0) {
      const shakenPose = applyLocalShakePose(view.pose, lx, ly, lz, yawOut, pitchOut, rollOut);
      view = view3D({ ...view, pose: shakenPose });
      if (rig && motion && tracking) {
        const postShot = protectShot(app, view, motion.pivot, rig, 0, exclude, tracking.baseShot);
        tracking = { ...tracking, shot: postShot };
        if (postShot.eye !== postShot.desired) {
          view = {
            ...view,
            pose: { ...view.pose, m03: postShot.eye.x, m13: postShot.eye.y, m23: postShot.eye.z },
          };
        }
      }
    }
  }

  histories.set(view, { ...time, tracking, ...(nextShake && { shake: nextShake }) });
  if ((consume && pending) || blend || batch) {
    render.onPresented(view, () => {
      if (state && consume && pending) {
        const current = state.orbit;
        // A later frame callback may already have queued more input for the next draw.
        if (current === pending) state.orbit = undefined;
        else if (current?.owner === pending.owner) {
          current.yaw -= pending.yaw;
          current.pitch -= pending.pitch;
          current.distance -= pending.distance;
        }
      }
      if (state && blend && state.blend === blend) {
        if (source && t < 1) {
          blend.from3D = source;
          blend.t = t;
        } else state.blend = undefined;
      }
      if (state.staged === batch) state.staged = undefined;
    });
  }
  return view;
}

const cameraSweepHit = createHitBuffer3D();
const cameraFirstOverlap = createOverlapBuffer3D(1);
const cameraClearOverlap = createOverlapBuffer3D(0);

/** A single oriented cast covers the whole final near plane, including its corners during a blend. */
function protectShot(
  app: App,
  view: View3D,
  pivot: Vec3,
  rig: Rig,
  dt: number,
  exclude: readonly EntityId[],
  previous?: CameraShot3D,
): CameraShot3D {
  const { pose, projection, viewport } = view;
  const desired = { x: pose.m03, y: pose.m13, z: pose.m23 };
  const direction = { x: desired.x - pivot.x, y: desired.y - pivot.y, z: desired.z - pivot.z };
  const distance = Math.hypot(direction.x, direction.y, direction.z);
  const nearHeight = projectionSpan3D(projection, projection.near);
  const nearWidth = (nearHeight * viewport.width) / viewport.height;
  const margin = rig.protect ? rig.margin : 0;
  const shot = { pivot, desired, eye: desired, distance, nearHeight, nearWidth, margin };
  if (!rig.protect) return { ...shot, status: "disabled" };
  const service = app.tryGet(Physics3D);
  if (!service)
    throw new Error(`[camera] entity ${view.camera} CameraRig3D.protect requires Physics3D`);
  const { preview } = service;
  const physics = preview ?? service;
  const step = preview ? undefined : service.stepIndex;
  if (!preview && step === undefined) return { ...shot, status: "uncommitted" };
  const half = projection.near / 2;
  const shape = {
    shape: "box",
    hx: nearWidth / 2 + margin,
    hy: nearHeight / 2 + margin,
    hz: half + margin,
  } as const;
  const { qx, qy, qz, qw } = affine3D.decompose(pose);
  const center = (p: Readonly<Vec3>) => ({
    x: p.x - half * pose.m02,
    y: p.y - half * pose.m12,
    z: p.z - half * pose.m22,
    qx,
    qy,
    qz,
    qw,
  });
  const filter: QueryFilter3D = { exclude, layers: rig.layers, mask: rig.mask };
  const pivotPose = center(pivot);
  const hasHit =
    distance > 0 &&
    physics.sweepFirst(shape, pivotPose, direction, distance, cameraSweepHit, filter);
  let blockedCollider: EntityId | undefined;
  if (distance === 0) {
    physics.overlapInto(shape, pivotPose, cameraFirstOverlap, filter);
    if (cameraFirstOverlap.count > 0)
      blockedCollider = cameraFirstOverlap.colliders[0]! as EntityId;
  } else if (hasHit && cameraSweepHit.initialOverlap) {
    blockedCollider = cameraSweepHit.collider;
  }
  if (blockedCollider !== undefined) {
    const eye =
      previous &&
      (previous.status !== "blocked-origin" || previous.distance > 0) &&
      physics.overlapInto(shape, center(previous.eye), cameraClearOverlap, filter) === "complete"
        ? previous.eye
        : pivot;
    return {
      ...shot,
      step,
      status: "blocked-origin",
      collider: blockedCollider,
      eye,
      distance: Math.hypot(eye.x - pivot.x, eye.y - pivot.y, eye.z - pivot.z),
    };
  }
  if (distance === 0) return { ...shot, step, status: "clear" };
  const safe = hasHit ? Math.min(distance, cameraSweepHit.distance) : distance;
  const recovering =
    !preview &&
    previous &&
    previous.status !== "clear" &&
    previous.status !== "disabled" &&
    previous.status !== "uncommitted" &&
    previous.distance < safe &&
    rig.recovery > 0;
  const travel = recovering
    ? v2.lerpScalar(previous.distance, safe, 1 - Math.exp(-dt / rig.recovery))
    : safe;
  if (travel >= distance - 1e-8 && !hasHit) return { ...shot, step, status: "clear" };
  const ratio = travel / distance;
  const eye = {
    x: pivot.x + direction.x * ratio,
    y: pivot.y + direction.y * ratio,
    z: pivot.z + direction.z * ratio,
  };
  return {
    ...shot,
    step,
    eye,
    distance: travel,
    status: hasHit ? "constrained" : "recovering",
    collider: hasHit ? cameraSweepHit.collider : undefined,
  };
}
