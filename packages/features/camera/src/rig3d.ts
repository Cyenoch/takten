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
import { renderedView } from "./view";
import { sampleTransform3D, transform3DRevision, Transform3D } from "@takten/transform";
import {
  smoothstep,
  type CameraLocalState,
  type LocalChoice,
  type OrbitInput,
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
export interface SpatialFrame {
  readonly app: App;
  readonly render: RenderApi;
  readonly frame: FrameInfo;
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
}
interface Timeline {
  readonly epoch: number;
  readonly gameRestore: number;
  readonly cameraRestore: number;
  readonly cameraRevision: number;
}
interface History extends Timeline {
  readonly tracking?: Tracking;
}
interface OrbitOwner extends Timeline, Binding {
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
  target: Binding,
  destination: OrbitOwner["destination"],
) {
  return (
    owner.destination === destination &&
    sameTimeline(owner, time) &&
    owner.cameraRevision === time.cameraRevision &&
    sameBinding(owner, target)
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
  const owner = prior?.owner ?? { ...time, ...target, destination };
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

function lookAt(pivot: Vec3, offset: Vec3, prior?: View3D): Affine3D {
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

function interpolate(source: View3D, target: View3D, t: number): View3D {
  if (t === 0) return { ...target, pose: source.pose, projection: source.projection };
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
    projection: blendLens(source.projection, target.projection, t),
  });
}

export function resolveShot(
  world: World,
  authored: View3D,
  local: LocalChoice,
  destination: number | "canvas",
  { app, frame, render }: SpatialFrame,
): View3D {
  const { camera, seat } = authored;
  const state = local.stateOf(camera);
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
  if (rig && motion) {
    const exclude = [...(state?.subject?.exclude ?? [])];
    if (motion.world === app.world) exclude.push(motion.subject);
    if (rig.exclude) exclude.push(rig.exclude);
    const shot = protectShot(app, view, motion.pivot, rig, dt, exclude, previous?.shot);
    tracking = { ...motion, shot };
    if (shot.eye !== shot.desired)
      view = { ...view, pose: { ...view.pose, m03: shot.eye.x, m13: shot.eye.y, m23: shot.eye.z } };
  }
  histories.set(view, { ...time, tracking });
  if (state && ((consume && pending) || blend))
    render.onPresented(view, () => {
      if (consume && pending) {
        const current = state.orbit;
        // A later frame callback may already have queued more input for the next draw.
        if (current === pending) state.orbit = undefined;
        else if (current?.owner === pending.owner) {
          current.yaw -= pending.yaw;
          current.pitch -= pending.pitch;
          current.distance -= pending.distance;
        }
      }
      if (blend && state.blend === blend) {
        if (source && t < 1) {
          blend.from3D = source;
          blend.t = t;
        } else state.blend = undefined;
      }
    });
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
