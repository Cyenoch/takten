import type { ListenerPose3D } from "@takten/audio";
import { Camera3D, CameraRig3D, type LocalCameraApi, type SpatialRange } from "@takten/camera";
import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import {
  angleDelta,
  detCos,
  detExp,
  detHypot,
  detSin,
  v2,
  wrapAngle,
  type Vec3,
} from "@takten/math";
import type { HitBuffer3D, PhysicsQueries3D } from "@takten/physics3d";
import { Transform3D } from "@takten/transform";
import { adsFovFromSight } from "./ads";

export const ROYALE_CAMERA_VIEWS = [
  "lobby",
  "selecting",
  "queue",
  "carrier",
  "dive",
  "brake",
  "landing",
  "combat",
  "knock",
  "revive",
  "spectator",
  "summary",
  "replay",
] as const;

export type RoyaleCameraView = (typeof ROYALE_CAMERA_VIEWS)[number];

export type RoyaleActionFeedbackKind =
  "swap" | "attachment" | "wheel" | "replay" | "cancel" | "launch";

export interface RoyaleCameraPreset {
  readonly fov: number;
  readonly pitch: number;
  readonly distance: number;
  readonly pivotYOffset: number;
  readonly shoulderOffset: number;
  readonly lookAhead: number;
  readonly near: number;
  readonly far: number;
}

export const VALLEY_HALF_EXTENT = 256;
export const VALLEY_SPAN = 512;
export const CARRIER_ALTITUDE = 200;
export const FLARE_CLEARANCE = 24;
export const COMBAT_FOV_DEG = 60;
export const COMBAT_PITCH = 0.08;
export const COMBAT_DISTANCE = 3.8;
export const COMBAT_SHOULDER_OFFSET = 0.62;
export const ADS_SHOULDER_OFFSET = 0.42;
export const COMBAT_HIP_HEIGHT = 24;
export const STANDING_PIVOT_Y = 1.55;
export const CROUCH_PIVOT_Y = 1.18;
export const SLIDE_PIVOT_Y = 1.02;
export const SLIDE_FOV_KICK_DEG = 5;
export const SHOULDER_ORIGIN_Y = 1.45;
export const MIN_EYE_STANDOFF = 0.18;
export const STANCE_EASE_SECONDS = 0.1;
export const MAX_REPLAY_ENTRY_SECONDS = 0.25;

const DEG_TO_RAD = Math.PI / 180;
const MIN_FOV_DEG = 8;
const MAX_FOV_DEG = 105;
const MIN_DISTANCE = 0.35;
const MIN_PITCH = -0.82;
const MAX_PITCH = 1.25;
const SHOULDER_SWAP_SECONDS = 0.06;
const ARM_RECOVERY_SECONDS = 0.12;
const BANK_SMOOTH_SECONDS = 0.08;
const MAX_BANK_RADIANS = 0.08;
/** Max per-second target delta treated as continuous subject motion (covers 32 m/s dive/slide). */
const MAX_CONTINUOUS_SUBJECT_SPEED = 60;
const MAX_CONTINUOUS_YAW_RATE = 12;

/**
 * Authored perspective OTS framing presets for all 12 Suncrest Royale views.
 * Every view uses a true 3D perspective lens (`Camera3D.projection = "perspective"`).
 */
export const ROYALE_VIEW_PRESETS: Readonly<Record<RoyaleCameraView, RoyaleCameraPreset>> = {
  lobby: {
    fov: 40,
    pitch: 0.08,
    distance: 3.6,
    pivotYOffset: 1.15,
    shoulderOffset: -0.45,
    lookAhead: 0,
    near: 0.35,
    far: 1000,
  },
  selecting: {
    fov: 33,
    pitch: -0.06,
    distance: 2.85,
    pivotYOffset: 1.24,
    shoulderOffset: -0.32,
    lookAhead: 0,
    near: 0.35,
    far: 1000,
  },
  queue: {
    fov: 35,
    pitch: 0.08,
    distance: 2.65,
    pivotYOffset: 1.24,
    shoulderOffset: -0.34,
    lookAhead: 0,
    near: 0.35,
    far: 1000,
  },
  carrier: {
    fov: 58,
    pitch: 0.48,
    distance: 40,
    pivotYOffset: -8.5,
    shoulderOffset: -8.5,
    lookAhead: 2,
    near: 1.5,
    far: 1100,
  },
  dive: {
    fov: 70,
    pitch: 0.34,
    distance: 5.2,
    pivotYOffset: 1.15,
    shoulderOffset: 0,
    lookAhead: 1.1,
    near: 1.5,
    far: 1000,
  },
  brake: {
    fov: 64,
    pitch: 0.26,
    distance: 4.8,
    pivotYOffset: 1.38,
    shoulderOffset: 0.38,
    lookAhead: 0.8,
    near: 0.35,
    far: 950,
  },
  landing: {
    fov: 61,
    pitch: 0.12,
    distance: 4.0,
    pivotYOffset: 1.5,
    shoulderOffset: 0.58,
    lookAhead: 0.4,
    near: 0.28,
    far: 900,
  },
  combat: {
    fov: COMBAT_FOV_DEG,
    pitch: COMBAT_PITCH,
    distance: COMBAT_DISTANCE,
    pivotYOffset: STANDING_PIVOT_Y,
    shoulderOffset: COMBAT_SHOULDER_OFFSET,
    lookAhead: 0.25,
    near: 0.28,
    far: 900,
  },
  knock: {
    fov: 58,
    pitch: 0.18,
    distance: 3.1,
    pivotYOffset: 0.78,
    shoulderOffset: 0.48,
    lookAhead: 0.2,
    near: 0.28,
    far: 900,
  },
  revive: {
    fov: 52,
    pitch: 0.16,
    distance: 2.75,
    pivotYOffset: 1.12,
    shoulderOffset: 0.52,
    lookAhead: 0.15,
    near: 0.28,
    far: 900,
  },
  spectator: {
    fov: 60,
    pitch: COMBAT_PITCH,
    distance: 3.9,
    pivotYOffset: STANDING_PIVOT_Y,
    shoulderOffset: COMBAT_SHOULDER_OFFSET,
    lookAhead: 0.25,
    near: 0.28,
    far: 900,
  },
  summary: {
    fov: 50,
    pitch: 0.26,
    distance: 6.8,
    pivotYOffset: 1.55,
    shoulderOffset: 0.7,
    lookAhead: 0,
    near: 0.35,
    far: 950,
  },
  replay: {
    fov: 54,
    pitch: 0.32,
    distance: 8.5,
    pivotYOffset: 1.75,
    shoulderOffset: 0,
    lookAhead: 0,
    near: 0.35,
    far: 1000,
  },
};

/** Authored blend durations (seconds) between Royale camera views. */
export function blendDurationSeconds(from: RoyaleCameraView, to: RoyaleCameraView): number {
  if (from === to) return 0;
  switch (to) {
    case "carrier":
      return 0.8;
    case "dive":
      return 0.35;
    case "brake":
      return 0.25;
    case "landing":
    case "combat":
      return from === "spectator" ? 0.35 : 0.2;
    case "knock":
    case "revive":
      return 0.18;
    case "spectator":
      return 0.35;
    case "summary":
      return 0.25;
    case "replay":
      return 0.2;
    case "selecting":
      return from === "lobby" || from === "queue" ? 0.28 : 0.35;
    case "queue":
    case "lobby":
      return from === "selecting" || from === "lobby" || from === "queue" ? 0.28 : 0.35;
  }
}

/**
 * Canonical Suncrest `Motion.yaw` (`0 = -Z`) horizontal forward vector: `(-sin(yaw), 0, -cos(yaw))`.
 */
export function canonicalForwardXZ(yaw: number, out: { x: number; z: number }): void {
  out.x = -detSin(yaw);
  out.z = -detCos(yaw);
}

/**
 * Casts a spring-arm ray from operator shoulder/head (`origin`) toward `desiredEye` and enforces
 * `minStandoff` (`>= 0.18 m`) in front of physical geometry and above terrain elevation.
 */
export function resolveSpringArmOcclusion(
  physics: Pick<PhysicsQueries3D, "rayFirst">,
  hit: HitBuffer3D,
  origin: Readonly<Vec3>,
  desiredEye: Readonly<Vec3>,
  exclude: EntityId | readonly EntityId[] | undefined,
  groundElevation?: (x: number, z: number) => number,
  minStandoff = MIN_EYE_STANDOFF,
  out: Vec3 = { x: 0, y: 0, z: 0 },
): {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly ratio: number;
  readonly occluded: boolean;
} {
  const dx = desiredEye.x - origin.x;
  const dy = desiredEye.y - origin.y;
  const dz = desiredEye.z - origin.z;
  const armLen = detHypot(detHypot(dx, dz), dy);
  if (armLen <= 1e-5) {
    out.x = desiredEye.x;
    out.y = desiredEye.y;
    out.z = desiredEye.z;
    if (groundElevation) out.y = Math.max(out.y, groundElevation(out.x, out.z) + minStandoff);
    return { x: out.x, y: out.y, z: out.z, ratio: 1, occluded: out.y !== desiredEye.y };
  }

  const invLen = 1 / armLen;
  const dir = { x: dx * invLen, y: dy * invLen, z: dz * invLen };
  let safeLen = armLen;
  let occluded = false;

  if (physics.rayFirst(origin, dir, armLen + minStandoff, hit, { layers: 1, exclude })) {
    if (hit.initialOverlap) {
      safeLen = Math.min(armLen, 0.2);
      occluded = true;
    } else {
      const clamped = Math.max(0.2, hit.distance - minStandoff);
      if (clamped < safeLen) {
        safeLen = clamped;
        occluded = true;
      }
    }
  }

  if (groundElevation) {
    // Check intermediate arm samples so undulating ridges never clip the camera near plane.
    for (const frac of [0.35, 0.65, 0.85, 1]) {
      const s = safeLen * frac;
      const sx = origin.x + dir.x * s;
      const sy = origin.y + dir.y * s;
      const sz = origin.z + dir.z * s;
      const minY = groundElevation(sx, sz) + minStandoff;
      if (sy < minY) {
        occluded = true;
        if (dir.y < -1e-4) {
          const tFloor = Math.max(0.2, (minY - origin.y) / dir.y);
          safeLen = Math.min(safeLen, tFloor);
        }
      }
    }
  }

  const ratio = v2.clamp(safeLen * invLen, 0.05, 1);
  out.x = origin.x + dx * ratio;
  out.y = origin.y + dy * ratio;
  out.z = origin.z + dz * ratio;
  if (groundElevation) {
    const floorY = groundElevation(out.x, out.z) + minStandoff;
    if (out.y < floorY) {
      out.y = floorY;
      occluded = true;
    }
  }
  return { x: out.x, y: out.y, z: out.z, ratio, occluded };
}

export interface RoyaleCameraInput {
  /** Subject world position (metres). */
  readonly targetX: number;
  readonly targetY: number;
  readonly targetZ: number;
  /** Canonical Motion.yaw (`0 = -Z`, forward `(-sin, 0, -cos)`). */
  readonly yaw?: number;
  /** Player 3D look pitch in radians (`[-0.65, 0.80]`, positive looks up). */
  readonly aimPitch?: number;
  /** Viewport aspect ratio (`width / height`), defaults to 16 / 9. */
  readonly aspect?: number;
  /** Altitude clearance above ground/roof in metres (drives dive/brake framing & shadow fade). */
  readonly clearance?: number;
  /** Normalized skydive dive boost `[0, 1]` (widens FOV `68 -> 74`). */
  readonly diveIntensity?: number;
  /** Outgoing horizontal velocity in m/s (drives dive/brake velocity follow). */
  readonly velocityX?: number;
  readonly velocityZ?: number;
  /** Normalized banking input in `[-1, 1]` during skydive turns. */
  readonly bank?: number;
  /** Ground stance crouched flag (eases pivot height over 100 ms). */
  readonly crouched?: boolean;
  /** Ground stance sliding flag (lowers pivot & adds +5 deg FOV speed kick). */
  readonly sliding?: boolean;
  /** True while climbing a vertical wall (gentle pullback + upward lip framing). */
  readonly climbing?: boolean;
  /** Tighter hero push-in framing when selecting Legends in lobby/queue. */
  readonly lobbyFocus?: boolean;
  /** Local OTS shoulder swap sign (`+1` right shoulder, `-1` left shoulder). */
  readonly shoulderSign?: 1 | -1;
  /** ADS blend fraction in `[0, 1]`. */
  readonly adsBlend?: number;
  /** Current interpolated sight height from `sights.csv` (converted cleanly to perspective FOV). */
  readonly adsHeight?: number;
  /** Sight reach in metres from `sights.csv` (clamped by weapon range). */
  readonly adsReach?: number;
  /** Normalized horizontal aim bearing X/Z (defaults to canonical forward of `yaw`). */
  readonly aimX?: number;
  readonly aimZ?: number;
  /** Optional explicit shoulder origin for spring-arm occlusion (`targetX, targetY + 1.45, targetZ`). */
  readonly shoulderOriginX?: number;
  readonly shoulderOriginY?: number;
  readonly shoulderOriginZ?: number;
  /** Optional minimum ground elevation under the camera eye for eye/near-plane protection. */
  readonly groundY?: number;
  /** Optional spring-arm occlusion solver callback returning safe eye coordinates. */
  readonly resolveArm?: (
    ox: number,
    oy: number,
    oz: number,
    ex: number,
    ey: number,
    ez: number,
  ) =>
    | {
        readonly x: number;
        readonly y: number;
        readonly z: number;
        readonly ratio: number;
        readonly occluded: boolean;
      }
    | undefined;
}

export interface ActionFeedbackReceipt {
  readonly kind: RoyaleActionFeedbackKind | undefined;
  readonly requestedFrame: number;
  readonly acknowledgedFrame: number;
  readonly latencySeconds: number;
}

export interface PublishedCameraSample {
  readonly view: RoyaleCameraView;
  readonly previousView: RoyaleCameraView;
  readonly blending: boolean;
  readonly blendProgress: number;
  readonly blendDuration: number;
  readonly projection: "perspective";
  readonly fov: number;
  readonly fovY: number;
  readonly height: number;
  readonly shoulderOffset: number;
  readonly occluded: boolean;
  readonly pivotX: number;
  readonly pivotY: number;
  readonly pivotZ: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly offsetZ: number;
  readonly focusX: number;
  readonly focusY: number;
  readonly focusZ: number;
  readonly eyeX: number;
  readonly eyeY: number;
  readonly eyeZ: number;
  readonly qx: number;
  readonly qy: number;
  readonly qz: number;
  readonly qw: number;
  readonly pitch: number;
  readonly yaw: number;
  readonly distance: number;
  readonly bank: number;
  readonly near: number;
  readonly far: number;
  readonly right: Readonly<Vec3>;
  readonly up: Readonly<Vec3>;
  readonly forward: Readonly<Vec3>;
  readonly range: SpatialRange;
  readonly feedback: ActionFeedbackReceipt;
  readonly replayReady: boolean;
  readonly replayElapsedSeconds: number;
}

interface HermiteChannel {
  value: number;
  velocity: number;
  err0: number;
  errVel0: number;
  elapsed: number;
  duration: number;
  pendingInit: boolean;
  prevDesired: number;
  hasDesired: boolean;
  readonly continuousSpeedCap: number;
}

function makeChannel(initial: number, continuousSpeedCap = 0): HermiteChannel {
  return {
    value: initial,
    velocity: 0,
    err0: 0,
    errVel0: 0,
    elapsed: 0,
    duration: 0,
    pendingInit: false,
    prevDesired: initial,
    hasDesired: false,
    continuousSpeedCap,
  };
}

function resetChannel(ch: HermiteChannel, value: number): void {
  ch.value = value;
  ch.velocity = 0;
  ch.err0 = 0;
  ch.errVel0 = 0;
  ch.elapsed = 0;
  ch.duration = 0;
  ch.pendingInit = false;
  ch.prevDesired = value;
  ch.hasDesired = true;
}

function startChannelBlend(ch: HermiteChannel, duration: number): void {
  ch.elapsed = 0;
  ch.duration = duration;
  ch.pendingInit = duration > 0;
}

/**
 * Error-decay Quintic Hermite channel relative to live `desired`.
 * Decays `(err0, errVel0) -> (0, 0)` while tracking live subject motion without rubber-banding
 * and crossing `±π` continuously without wrap flips on angular channels.
 */
function stepChannel(ch: HermiteChannel, desired: number, dt: number, angular = false): void {
  const delta = ch.hasDesired
    ? angular
      ? angleDelta(ch.prevDesired, desired)
      : desired - ch.prevDesired
    : 0;
  let targetVel = dt > 1e-6 && ch.hasDesired ? delta / dt : 0;

  if (ch.pendingInit) {
    let desiredAtStart = desired;
    if (
      ch.continuousSpeedCap > 0 &&
      ch.hasDesired &&
      dt > 1e-6 &&
      Math.abs(delta) <= ch.continuousSpeedCap * dt
    ) {
      desiredAtStart = ch.prevDesired;
    } else {
      targetVel = 0;
    }
    ch.err0 = angular ? angleDelta(desiredAtStart, ch.value) : ch.value - desiredAtStart;
    ch.errVel0 = ch.velocity - targetVel;
    ch.pendingInit = false;
  }

  ch.prevDesired = desired;
  ch.hasDesired = true;

  if (ch.duration <= 0) {
    ch.value = angular ? wrapAngle(desired) : desired;
    ch.velocity = targetVel;
    return;
  }

  ch.elapsed = Math.min(ch.duration, ch.elapsed + dt);
  const T = ch.duration;
  const u = ch.elapsed / T;
  if (u >= 1) {
    ch.value = angular ? wrapAngle(desired) : desired;
    ch.velocity = targetVel;
    ch.duration = 0;
    ch.elapsed = 0;
    ch.err0 = 0;
    ch.errVel0 = 0;
    return;
  }

  const u2 = u * u;
  const u3 = u2 * u;
  const u4 = u3 * u;
  const u5 = u4 * u;
  // Quintic Hermite error decay with zero endpoint acceleration (exact C1 handoff, zero spike).
  const q00 = 1 - 10 * u3 + 15 * u4 - 6 * u5;
  const q10 = u - 6 * u3 + 8 * u4 - 3 * u5;
  const dq00 = -30 * u2 + 60 * u3 - 30 * u4;
  const dq10 = 1 - 18 * u2 + 32 * u3 - 15 * u4;

  const m0 = ch.errVel0 * T;
  const err = q00 * ch.err0 + q10 * m0;
  const derrDt = (dq00 * ch.err0 + dq10 * m0) / T;

  ch.value = angular ? wrapAngle(desired + err) : desired + err;
  ch.velocity = targetVel + derrDt;
}

export interface RoyaleCameraRig {
  readonly view: RoyaleCameraView;
  readonly sample: PublishedCameraSample;
  setView(next: RoyaleCameraView, durationSeconds?: number): void;
  snap(view: RoyaleCameraView, input: RoyaleCameraInput): PublishedCameraSample;
  triggerAction(kind: RoyaleActionFeedbackKind): void;
  update(dt: number, input: RoyaleCameraInput): PublishedCameraSample;
  applyToCamera(
    world: World,
    pivotEntity: EntityId,
    cameraEntity: EntityId,
    localCamera?: Pick<LocalCameraApi, "setRange3D">,
  ): void;
  listenerPose(seat?: number, body?: EntityId): ListenerPose3D;
}

/**
 * Deterministic, zero-per-frame-allocation presentation OTS perspective camera controller for all
 * 12 Suncrest Royale views. Preserves C1 continuity across arbitrary mid-blend interruptions,
 * smoothly blends ADS FOV & shoulder swap, clamps spring-arm occlusion with 0 clip frames, and
 * synchronizes dynamic clip/fog/shadow ranges.
 */
export function createRoyaleCameraRig(initialView: RoyaleCameraView = "lobby"): RoyaleCameraRig {
  const initial = ROYALE_VIEW_PRESETS[initialView];

  let currentView: RoyaleCameraView = initialView;
  let previousView: RoyaleCameraView = initialView;
  let activeBlendDuration = 0;
  let activeBlendElapsed = 0;
  let frameIndex = 0;

  let pendingAction: RoyaleActionFeedbackKind | undefined;
  let pendingActionFrame = -1;
  let pendingActionWaitSeconds = 0;

  let replayStarted = false;
  let replayElapsedSeconds = 0;
  let replayReady = false;

  const chPivotX = makeChannel(0, MAX_CONTINUOUS_SUBJECT_SPEED);
  const chPivotY = makeChannel(0, MAX_CONTINUOUS_SUBJECT_SPEED);
  const chPivotZ = makeChannel(0, MAX_CONTINUOUS_SUBJECT_SPEED);
  const chOffsetX = makeChannel(0);
  const chOffsetY = makeChannel(initial.pivotYOffset);
  const chOffsetZ = makeChannel(0);
  const chFov = makeChannel(initial.fov);
  const chPitch = makeChannel(initial.pitch);
  const chYaw = makeChannel(0, MAX_CONTINUOUS_YAW_RATE);
  const chDistance = makeChannel(initial.distance);
  const chBank = makeChannel(0);
  const chNear = makeChannel(initial.near);
  const chFar = makeChannel(initial.far);

  let shoulderValue = initial.shoulderOffset;
  let lobbyFocusMix = 0;
  let diveLeadX = 0;
  let diveLeadZ = 0;
  let diveLeadReady = false;
  let stanceOffset = STANDING_PIVOT_Y;
  let stanceTargetCached = STANDING_PIVOT_Y;
  let stanceStart = STANDING_PIVOT_Y;
  let stanceElapsed = STANCE_EASE_SECONDS;
  let armRatio = 1;

  // Pre-allocated scratch buffers so `update`, `applyToCamera`, and `listenerPose` allocate 0 bytes.
  const fwdScratch = { x: 0, z: -1 };
  const desired = {
    pivotX: 0,
    pivotY: 0,
    pivotZ: 0,
    offsetX: 0,
    offsetY: initial.pivotYOffset,
    offsetZ: 0,
    fov: initial.fov,
    pitch: initial.pitch,
    yaw: 0,
    distance: initial.distance,
    shoulderOffset: initial.shoulderOffset,
    bank: 0,
    near: initial.near,
    far: initial.far,
  };

  const rightVec = { x: 1, y: 0, z: 0 };
  const upVec = { x: 0, y: 1, z: 0 };
  const forwardVec = { x: 0, y: 0, z: -1 };
  const rangeObj: {
    far: number;
    horizonStart: number;
    horizonEnd: number;
    shadowFadeStart: number;
    shadowDistance: number;
    shadowStrength: number;
  } = {
    far: initial.far,
    horizonStart: initial.far * 0.62,
    horizonEnd: initial.far * 0.96,
    shadowFadeStart: 28.8,
    shadowDistance: 40,
    shadowStrength: 1,
  };
  const feedbackObj: {
    kind: RoyaleActionFeedbackKind | undefined;
    requestedFrame: number;
    acknowledgedFrame: number;
    latencySeconds: number;
  } = {
    kind: undefined,
    requestedFrame: -1,
    acknowledgedFrame: -1,
    latencySeconds: 0,
  };

  const initialFovY = initial.fov * DEG_TO_RAD;
  const published = {
    view: currentView,
    previousView,
    blending: false,
    blendProgress: 1,
    blendDuration: 0,
    projection: "perspective" as const,
    fov: initial.fov,
    fovY: initialFovY,
    height: 2 * (detSin(initialFovY * 0.5) / detCos(initialFovY * 0.5)) * initial.distance,
    shoulderOffset: initial.shoulderOffset,
    occluded: false,
    pivotX: 0,
    pivotY: 0,
    pivotZ: 0,
    offsetX: 0,
    offsetY: initial.pivotYOffset,
    offsetZ: 0,
    focusX: 0,
    focusY: initial.pivotYOffset,
    focusZ: 0,
    eyeX: 0,
    eyeY: initial.pivotYOffset + detSin(initial.pitch) * initial.distance,
    eyeZ: detCos(initial.pitch) * initial.distance,
    qx: detSin(-initial.pitch * 0.5),
    qy: 0,
    qz: 0,
    qw: detCos(-initial.pitch * 0.5),
    pitch: initial.pitch,
    yaw: 0,
    distance: initial.distance,
    bank: 0,
    near: initial.near,
    far: initial.far,
    right: rightVec,
    up: upVec,
    forward: forwardVec,
    range: rangeObj,
    feedback: feedbackObj,
    replayReady: false,
    replayElapsedSeconds: 0,
  };

  const listenerScratch = {
    seat: 0,
    body: undefined as EntityId | undefined,
    x: 0,
    y: 0,
    z: 0,
    right: rightVec,
    up: upVec,
    forward: forwardVec,
  };

  const pivotTransformScratch = { x: 0, y: 0, z: 0 };
  const cameraTransformScratch = { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 };
  const cameraLensScratch = {
    projection: "perspective" as const,
    fovY: initialFovY,
    near: initial.near,
    far: initial.far,
  };
  const rigParamsScratch = {
    subject: NULL_ENTITY as EntityId,
    pitch: initial.pitch,
    yaw: 0,
    distance: initial.distance,
  };

  function computeDesired(
    view: RoyaleCameraView,
    input: RoyaleCameraInput,
    dt: number,
    snapShoulder: boolean,
  ): void {
    const preset = ROYALE_VIEW_PRESETS[view];
    const yaw = wrapAngle(input.yaw ?? 0);
    const aimPitch = v2.clamp(input.aimPitch ?? 0, -0.65, 0.8);
    const clearance = Math.max(0, input.clearance ?? 0);
    const shoulderSign = input.shoulderSign ?? 1;

    desired.pivotX = input.targetX;
    desired.pivotY = input.targetY;
    desired.pivotZ = input.targetZ;
    desired.yaw = yaw;
    desired.fov = preset.fov;
    desired.pitch = preset.pitch;
    desired.distance = preset.distance;
    desired.shoulderOffset = preset.shoulderOffset * shoulderSign;
    desired.offsetY = preset.pivotYOffset;
    desired.bank = 0;
    desired.near = preset.near;
    desired.far = preset.far;

    canonicalForwardXZ(yaw, fwdScratch);
    let aimDirX = fwdScratch.x;
    let aimDirZ = fwdScratch.z;
    if (input.aimX !== undefined && input.aimZ !== undefined) {
      const aimLen = detHypot(input.aimX, input.aimZ);
      if (aimLen > 1e-6) {
        aimDirX = input.aimX / aimLen;
        aimDirZ = input.aimZ / aimLen;
      }
    }
    const rightX = detCos(yaw);
    const rightZ = -detSin(yaw);

    if (view === "selecting") {
      const targetFocus = input.lobbyFocus ? 1 : 0;
      if (snapShoulder || dt <= 0) {
        lobbyFocusMix = targetFocus;
      } else {
        const focusAlpha = 1 - detExp(-Math.min(708, dt * 12));
        lobbyFocusMix += (targetFocus - lobbyFocusMix) * focusAlpha;
      }
      desired.fov = v2.lerpScalar(preset.fov, 28, lobbyFocusMix);
      desired.distance = v2.lerpScalar(preset.distance, 2.35, lobbyFocusMix);
      desired.pitch = v2.lerpScalar(preset.pitch, -0.09, lobbyFocusMix);
      desired.offsetY = v2.lerpScalar(preset.pivotYOffset, 1.3, lobbyFocusMix);
      desired.shoulderOffset = v2.lerpScalar(preset.shoulderOffset, -0.24, lobbyFocusMix);
    } else if (view === "lobby" || view === "queue") {
      const targetFocus = input.lobbyFocus ? 1 : 0;
      if (snapShoulder || dt <= 0) {
        lobbyFocusMix = targetFocus;
      } else {
        const focusAlpha = 1 - detExp(-Math.min(708, dt * 10));
        lobbyFocusMix += (targetFocus - lobbyFocusMix) * focusAlpha;
      }
      desired.fov = v2.lerpScalar(preset.fov, 34, lobbyFocusMix);
      desired.distance = v2.lerpScalar(preset.distance, 2.65, lobbyFocusMix);
      desired.offsetY = v2.lerpScalar(preset.pivotYOffset, 1.24, lobbyFocusMix);
      desired.shoulderOffset = v2.lerpScalar(preset.shoulderOffset, -0.34, lobbyFocusMix);
    } else if (view === "replay" || view === "summary") {
      desired.shoulderOffset = preset.shoulderOffset;
    }

    if (view !== "dive" && view !== "brake") {
      diveLeadReady = false;
    }

    if (view === "carrier") {
      const diagYaw = wrapAngle(yaw + 0.26);
      desired.yaw = diagYaw;
      desired.shoulderOffset = preset.shoulderOffset;
      const diagRightX = detCos(diagYaw);
      const diagRightZ = -detSin(diagYaw);
      desired.offsetX = fwdScratch.x * preset.lookAhead + diagRightX * preset.shoulderOffset;
      desired.offsetZ = fwdScratch.z * preset.lookAhead + diagRightZ * preset.shoulderOffset;
    } else if (view === "dive") {
      const vx = input.velocityX ?? fwdScratch.x * 19;
      const vz = input.velocityZ ?? fwdScratch.z * 19;
      const horizSpeed = detHypot(vx, vz);
      const diveRatio =
        input.diveIntensity !== undefined
          ? v2.clamp(input.diveIntensity, 0, 1)
          : v2.clamp((horizSpeed - 19) / 13, 0, 1);
      desired.fov = 70 + 6 * diveRatio;
      desired.distance = 5.2 + 0.6 * diveRatio;
      desired.pitch = v2.clamp(0.36 - aimPitch * 0.55 + 0.14 * diveRatio, 0.08, 0.98);
      const rawLeadX = vx * 0.055;
      const rawLeadZ = vz * 0.055;
      const leadLen = detHypot(rawLeadX, rawLeadZ);
      const leadScale = leadLen > 1.6 ? 1.6 / leadLen : 1;
      const targetLeadX = rawLeadX * leadScale;
      const targetLeadZ = rawLeadZ * leadScale;
      if (snapShoulder || dt <= 0 || !diveLeadReady) {
        diveLeadX = targetLeadX;
        diveLeadZ = targetLeadZ;
        diveLeadReady = true;
      } else {
        const leadAlpha = 1 - detExp(-Math.min(708, dt * 14));
        diveLeadX += (targetLeadX - diveLeadX) * leadAlpha;
        diveLeadZ += (targetLeadZ - diveLeadZ) * leadAlpha;
      }
      desired.offsetX = diveLeadX;
      desired.offsetZ = diveLeadZ;
      desired.bank = v2.clamp(input.bank ?? 0, -1, 1) * MAX_BANK_RADIANS;
      desired.far = Math.max(preset.far, clearance * 2.5 + 320);
    } else if (view === "brake") {
      const u = v2.clamp(clearance / FLARE_CLEARANCE, 0, 1);
      desired.fov = 61 + 4 * u;
      desired.distance = 4.2 + 1.2 * u;
      desired.pitch = v2.clamp(0.18 + 0.18 * u - aimPitch * 0.5, -0.35, 0.85);
      const vx = input.velocityX ?? 0;
      const vz = input.velocityZ ?? 0;
      const rawLeadX = vx * 0.04;
      const rawLeadZ = vz * 0.04;
      const leadLen = detHypot(rawLeadX, rawLeadZ);
      const leadScale = leadLen > 1.2 ? 1.2 / leadLen : 1;
      const targetLeadX = rawLeadX * leadScale + rightX * desired.shoulderOffset;
      const targetLeadZ = rawLeadZ * leadScale + rightZ * desired.shoulderOffset;
      if (snapShoulder || dt <= 0 || !diveLeadReady) {
        diveLeadX = targetLeadX;
        diveLeadZ = targetLeadZ;
        diveLeadReady = true;
      } else {
        const leadAlpha = 1 - detExp(-Math.min(708, dt * 14));
        diveLeadX += (targetLeadX - diveLeadX) * leadAlpha;
        diveLeadZ += (targetLeadZ - diveLeadZ) * leadAlpha;
      }
      desired.offsetX = diveLeadX;
      desired.offsetZ = diveLeadZ;
      desired.bank = 0;
    } else if (view === "combat") {
      const stanceTarget = input.sliding
        ? SLIDE_PIVOT_Y
        : input.crouched
          ? CROUCH_PIVOT_Y
          : input.climbing
            ? STANDING_PIVOT_Y + 0.1
            : STANDING_PIVOT_Y;
      if (stanceTarget !== stanceTargetCached) {
        stanceTargetCached = stanceTarget;
        stanceStart = stanceOffset;
        stanceElapsed = 0;
      }
      if (stanceElapsed < STANCE_EASE_SECONDS && dt > 0) {
        stanceElapsed = Math.min(STANCE_EASE_SECONDS, stanceElapsed + dt);
        const s = stanceElapsed / STANCE_EASE_SECONDS;
        const smooth = s * s * (3 - 2 * s);
        stanceOffset = stanceStart + (stanceTarget - stanceStart) * smooth;
      } else {
        stanceOffset = stanceTarget;
      }
      desired.offsetY = stanceOffset;
      const climbBias = input.climbing ? 0.06 : 0;
      desired.pitch = v2.clamp(preset.pitch - aimPitch - climbBias, MIN_PITCH, MAX_PITCH);

      const rawAds = input.adsBlend ?? 0;
      const adsBlend = rawAds > 0 && !input.climbing ? v2.clamp(rawAds, 0, 1) : 0;
      const targetAdsFov = adsFovFromSight(input.adsHeight ?? COMBAT_HIP_HEIGHT);
      const baseFov = input.sliding
        ? preset.fov + SLIDE_FOV_KICK_DEG
        : input.climbing
          ? preset.fov + 3
          : preset.fov;
      desired.fov = v2.lerpScalar(baseFov, targetAdsFov, adsBlend);

      const baseDist = input.sliding
        ? preset.distance + 0.3
        : input.climbing
          ? preset.distance + 0.45
          : preset.distance;
      const adsDist = 2.35 - (1 - targetAdsFov / COMBAT_FOV_DEG) * 0.55;
      desired.distance = v2.lerpScalar(baseDist, adsDist, adsBlend);
      desired.shoulderOffset =
        v2.lerpScalar(preset.shoulderOffset, ADS_SHOULDER_OFFSET, adsBlend) * shoulderSign;

      const adsReach = Math.max(COMBAT_HIP_HEIGHT, input.adsReach ?? COMBAT_HIP_HEIGHT);
      desired.far = Math.max(preset.far, desired.distance + adsReach + 140);
    } else if (
      view === "landing" ||
      view === "knock" ||
      view === "revive" ||
      view === "spectator"
    ) {
      desired.pitch = v2.clamp(preset.pitch - aimPitch, MIN_PITCH, MAX_PITCH);
    }

    if (snapShoulder || dt <= 0) {
      shoulderValue = desired.shoulderOffset;
    } else {
      const alpha = 1 - detExp(-Math.min(708, dt / SHOULDER_SWAP_SECONDS));
      shoulderValue += (desired.shoulderOffset - shoulderValue) * alpha;
    }

    if (view !== "dive" && view !== "brake" && view !== "carrier") {
      desired.offsetX = rightX * shoulderValue + aimDirX * preset.lookAhead;
      desired.offsetZ = rightZ * shoulderValue + aimDirZ * preset.lookAhead;
    }
  }

  function writePublished(
    clearance: number,
    input: RoyaleCameraInput,
    dt: number,
  ): PublishedCameraSample {
    const fov = v2.clamp(chFov.value, MIN_FOV_DEG, MAX_FOV_DEG);
    const fovY = fov * DEG_TO_RAD;
    const pitch = v2.clamp(chPitch.value, MIN_PITCH, MAX_PITCH);
    const yaw = wrapAngle(chYaw.value);
    const distance = Math.max(MIN_DISTANCE, chDistance.value);
    const near = Math.max(0.05, chNear.value);
    const far = Math.max(near + 10, chFar.value);
    const bank = v2.clamp(chBank.value, -MAX_BANK_RADIANS, MAX_BANK_RADIANS);

    const focusX = chPivotX.value + chOffsetX.value;
    const focusY = chPivotY.value + chOffsetY.value;
    const focusZ = chPivotZ.value + chOffsetZ.value;

    const cy = detCos(yaw);
    const sy = detSin(yaw);
    const cp = detCos(pitch);
    const sp = detSin(pitch);
    const cb = detCos(bank);
    const sb = detSin(bank);

    // Canonical orthonormal basis: yaw = 0 -> forward (0, 0, -1), right (1, 0, 0), up (0, 1, 0).
    // Apply pitch about local +X, then optional small skydive bank about local +Z.
    const r0x = cy;
    const r0z = -sy;
    const u0x = -sy * sp;
    const u0y = cp;
    const u0z = -cy * sp;
    const fx = -sy * cp;
    const fy = -sp;
    const fz = -cy * cp;

    rightVec.x = r0x * cb + u0x * sb;
    rightVec.y = u0y * sb;
    rightVec.z = r0z * cb + u0z * sb;

    upVec.x = u0x * cb - r0x * sb;
    upVec.y = u0y * cb;
    upVec.z = u0z * cb - r0z * sb;

    forwardVec.x = fx;
    forwardVec.y = fy;
    forwardVec.z = fz;

    const desiredEyeX = focusX - fx * distance;
    const desiredEyeY = focusY - fy * distance;
    const desiredEyeZ = focusZ - fz * distance;

    const ox = input.shoulderOriginX ?? chPivotX.value;
    const oy = input.shoulderOriginY ?? chPivotY.value + SHOULDER_ORIGIN_Y;
    const oz = input.shoulderOriginZ ?? chPivotZ.value;

    let eyeX = desiredEyeX;
    let eyeY = desiredEyeY;
    let eyeZ = desiredEyeZ;
    let occluded = false;

    const arm = input.resolveArm?.(ox, oy, oz, desiredEyeX, desiredEyeY, desiredEyeZ);
    const safeRatio = arm ? v2.clamp(arm.ratio, 0.05, 1) : 1;
    if (safeRatio < armRatio) {
      // Immediate inward pull -> 0 wall/terrain clip frames.
      armRatio = safeRatio;
    } else if (dt > 0 && armRatio < safeRatio) {
      const alpha = 1 - detExp(-Math.min(708, dt / ARM_RECOVERY_SECONDS));
      armRatio = Math.min(safeRatio, armRatio + (safeRatio - armRatio) * alpha);
      if (safeRatio === 1 && 1 - armRatio < 1e-4) armRatio = 1;
    } else if (dt <= 0) {
      armRatio = safeRatio;
    }

    if (armRatio < 0.9999 || arm?.occluded) {
      occluded = true;
      eyeX = ox + (desiredEyeX - ox) * armRatio;
      eyeY = oy + (desiredEyeY - oy) * armRatio;
      eyeZ = oz + (desiredEyeZ - oz) * armRatio;
      if (arm && eyeY < arm.y) eyeY = arm.y;
    }

    if (input.groundY !== undefined) {
      const minGroundEyeY = input.groundY + MIN_EYE_STANDOFF;
      if (eyeY < minGroundEyeY) {
        eyeY = minGroundEyeY;
        occluded = true;
      }
    }

    // Matching unit quaternion q = q_yaw(+yaw) * q_pitch(-pitch) * q_roll(+bank).
    const hy = yaw * 0.5;
    const qyC = detCos(hy);
    const qyS = detSin(hy);
    const hp = -pitch * 0.5;
    const qpC = detCos(hp);
    const qpS = detSin(hp);
    const hr = bank * 0.5;
    const qrC = detCos(hr);
    const qrS = detSin(hr);

    const ax = qyC * qpS;
    const ay = qyS * qpC;
    const az = -qyS * qpS;
    const aw = qyC * qpC;

    const qx = ax * qrC + ay * qrS;
    const qy = ay * qrC - ax * qrS;
    const qz = az * qrC + aw * qrS;
    const qw = aw * qrC - az * qrS;

    // Synchronize horizon fog and shadow fade with clearance (40m ground / 110m dive).
    const shadowStrength = v2.clamp(1 - (clearance - 60) / 110, 0, 1);
    const shadowDistance = Math.min(far * 0.8, clearance > 12 ? 110 : 40);
    rangeObj.far = far;
    rangeObj.horizonStart = far * 0.62;
    rangeObj.horizonEnd = far * 0.96;
    rangeObj.shadowDistance = shadowDistance;
    rangeObj.shadowFadeStart = shadowDistance * 0.72;
    rangeObj.shadowStrength = shadowStrength;

    const effectiveDistance = detHypot(detHypot(eyeX - focusX, eyeZ - focusZ), eyeY - focusY);

    published.view = currentView;
    published.previousView = previousView;
    published.blending = activeBlendDuration > 0 && activeBlendElapsed < activeBlendDuration;
    published.blendDuration = activeBlendDuration;
    published.blendProgress =
      activeBlendDuration > 0 ? v2.clamp(activeBlendElapsed / activeBlendDuration, 0, 1) : 1;
    published.fov = fov;
    published.fovY = fovY;
    published.height = 2 * (detSin(fovY * 0.5) / detCos(fovY * 0.5)) * effectiveDistance;
    published.shoulderOffset = shoulderValue;
    published.occluded = occluded;
    published.pivotX = chPivotX.value;
    published.pivotY = chPivotY.value;
    published.pivotZ = chPivotZ.value;
    published.offsetX = chOffsetX.value;
    published.offsetY = chOffsetY.value;
    published.offsetZ = chOffsetZ.value;
    published.focusX = focusX;
    published.focusY = focusY;
    published.focusZ = focusZ;
    published.eyeX = eyeX;
    published.eyeY = eyeY;
    published.eyeZ = eyeZ;
    published.qx = qx;
    published.qy = qy;
    published.qz = qz;
    published.qw = qw;
    published.pitch = pitch;
    published.yaw = yaw;
    published.distance = effectiveDistance;
    published.bank = bank;
    published.near = near;
    published.far = far;
    published.replayReady = replayReady;
    published.replayElapsedSeconds = replayElapsedSeconds;

    return published;
  }

  function setView(next: RoyaleCameraView, durationSeconds?: number): void {
    if (next === currentView) return;
    const rawDuration = durationSeconds ?? blendDurationSeconds(currentView, next);
    const duration =
      next === "replay"
        ? Math.min(MAX_REPLAY_ENTRY_SECONDS, Math.max(0, rawDuration))
        : Math.max(0, rawDuration);
    previousView = currentView;
    currentView = next;
    activeBlendDuration = duration;
    activeBlendElapsed = 0;

    if (next === "replay") {
      replayStarted = true;
      replayElapsedSeconds = 0;
      replayReady = duration === 0;
    } else {
      replayStarted = false;
      replayElapsedSeconds = 0;
      replayReady = false;
    }

    startChannelBlend(chPivotX, duration);
    startChannelBlend(chPivotY, duration);
    startChannelBlend(chPivotZ, duration);
    startChannelBlend(chOffsetX, duration);
    startChannelBlend(chOffsetY, duration);
    startChannelBlend(chOffsetZ, duration);
    startChannelBlend(chFov, duration);
    startChannelBlend(chPitch, duration);
    startChannelBlend(chYaw, duration);
    startChannelBlend(chDistance, duration);
    startChannelBlend(chBank, duration);
    startChannelBlend(chNear, duration);
    startChannelBlend(chFar, duration);
  }

  function snap(view: RoyaleCameraView, input: RoyaleCameraInput): PublishedCameraSample {
    previousView = view;
    currentView = view;
    activeBlendDuration = 0;
    activeBlendElapsed = 0;
    stanceTargetCached = input.sliding
      ? SLIDE_PIVOT_Y
      : input.crouched
        ? CROUCH_PIVOT_Y
        : STANDING_PIVOT_Y;
    stanceOffset = stanceTargetCached;
    stanceStart = stanceOffset;
    stanceElapsed = STANCE_EASE_SECONDS;
    lobbyFocusMix = input.lobbyFocus ? 1 : 0;
    diveLeadReady = false;
    armRatio = 1;
    replayStarted = view === "replay";
    replayElapsedSeconds = 0;
    replayReady = view === "replay";

    computeDesired(view, input, 0, true);
    resetChannel(chPivotX, desired.pivotX);
    resetChannel(chPivotY, desired.pivotY);
    resetChannel(chPivotZ, desired.pivotZ);
    resetChannel(chOffsetX, desired.offsetX);
    resetChannel(chOffsetY, desired.offsetY);
    resetChannel(chOffsetZ, desired.offsetZ);
    resetChannel(chFov, desired.fov);
    resetChannel(chPitch, desired.pitch);
    resetChannel(chYaw, desired.yaw);
    resetChannel(chDistance, desired.distance);
    resetChannel(chBank, desired.bank);
    resetChannel(chNear, desired.near);
    resetChannel(chFar, desired.far);
    return writePublished(Math.max(0, input.clearance ?? 0), input, 0);
  }

  function triggerAction(kind: RoyaleActionFeedbackKind): void {
    pendingAction = kind;
    pendingActionFrame = frameIndex;
    pendingActionWaitSeconds = 0;
    if (kind === "replay") {
      setView("replay");
    }
  }

  function update(dt: number, input: RoyaleCameraInput): PublishedCameraSample {
    const step = dt > 0 && Number.isFinite(dt) ? dt : 0;
    frameIndex++;

    // Next-frame action feedback acknowledgment.
    if (pendingAction !== undefined) {
      pendingActionWaitSeconds += step;
      feedbackObj.kind = pendingAction;
      feedbackObj.requestedFrame = pendingActionFrame;
      feedbackObj.acknowledgedFrame = frameIndex;
      feedbackObj.latencySeconds = pendingActionWaitSeconds;
      pendingAction = undefined;
    }

    if (activeBlendDuration > 0) {
      activeBlendElapsed = Math.min(activeBlendDuration, activeBlendElapsed + step);
      if (activeBlendElapsed >= activeBlendDuration) {
        activeBlendDuration = 0;
        activeBlendElapsed = 0;
      }
    }

    if (replayStarted && !replayReady) {
      replayElapsedSeconds += step;
      if (activeBlendDuration === 0 || replayElapsedSeconds >= MAX_REPLAY_ENTRY_SECONDS) {
        replayReady = true;
      }
    }

    computeDesired(currentView, input, step, false);

    stepChannel(chPivotX, desired.pivotX, step);
    stepChannel(chPivotY, desired.pivotY, step);
    stepChannel(chPivotZ, desired.pivotZ, step);
    stepChannel(chOffsetX, desired.offsetX, step);
    stepChannel(chOffsetY, desired.offsetY, step);
    stepChannel(chOffsetZ, desired.offsetZ, step);
    stepChannel(chFov, desired.fov, step);
    stepChannel(chPitch, desired.pitch, step);
    stepChannel(chYaw, desired.yaw, step, true);
    stepChannel(chDistance, desired.distance, step);
    stepChannel(chNear, desired.near, step);
    stepChannel(chFar, desired.far, step);

    // Bank damps continuously even outside view blends (e.g. skydive turns -> flare upright).
    if (chBank.duration > 0) {
      stepChannel(chBank, desired.bank, step);
    } else if (step > 0) {
      const alpha = 1 - detExp(-Math.min(708, step / BANK_SMOOTH_SECONDS));
      const nextBank = chBank.value + (desired.bank - chBank.value) * alpha;
      chBank.velocity = (nextBank - chBank.value) / step;
      chBank.value = Math.abs(nextBank) < 1e-6 && desired.bank === 0 ? 0 : nextBank;
      chBank.prevDesired = desired.bank;
      chBank.hasDesired = true;
    } else {
      chBank.value = desired.bank;
      chBank.velocity = 0;
      chBank.prevDesired = desired.bank;
      chBank.hasDesired = true;
    }

    return writePublished(Math.max(0, input.clearance ?? 0), input, step);
  }

  function applyToCamera(
    world: World,
    pivotEntity: EntityId,
    cameraEntity: EntityId,
    localCamera?: Pick<LocalCameraApi, "setRange3D">,
  ): void {
    pivotTransformScratch.x = published.focusX;
    pivotTransformScratch.y = published.focusY;
    pivotTransformScratch.z = published.focusZ;
    world.set(pivotEntity, Transform3D, pivotTransformScratch);

    cameraTransformScratch.x = published.eyeX;
    cameraTransformScratch.y = published.eyeY;
    cameraTransformScratch.z = published.eyeZ;
    cameraTransformScratch.qx = published.qx;
    cameraTransformScratch.qy = published.qy;
    cameraTransformScratch.qz = published.qz;
    cameraTransformScratch.qw = published.qw;
    world.set(cameraEntity, Transform3D, cameraTransformScratch);

    cameraLensScratch.projection = "perspective";
    cameraLensScratch.fovY = published.fovY;
    cameraLensScratch.near = published.near;
    cameraLensScratch.far = published.far;
    world.set(cameraEntity, Camera3D, cameraLensScratch);

    if (world.has(cameraEntity, CameraRig3D)) {
      // When skydive banking or spring-arm occlusion is active, release CameraRig3D's subject
      // override so the camera's own rolled/clamped rigid Transform3D supplies the View3D pose.
      const overridePose = Math.abs(published.bank) > 1e-6 || published.occluded;
      rigParamsScratch.subject = overridePose ? NULL_ENTITY : pivotEntity;
      rigParamsScratch.pitch = published.pitch;
      rigParamsScratch.yaw = published.yaw;
      rigParamsScratch.distance = published.distance;
      world.set(cameraEntity, CameraRig3D, rigParamsScratch);
    }

    localCamera?.setRange3D(cameraEntity, rangeObj);
  }

  function listenerPose(seat = 0, body?: EntityId): ListenerPose3D {
    listenerScratch.seat = seat;
    listenerScratch.body = body;
    listenerScratch.x = published.focusX;
    listenerScratch.y = published.focusY;
    listenerScratch.z = published.focusZ;
    return listenerScratch;
  }

  return {
    get view() {
      return currentView;
    },
    get sample() {
      return published;
    },
    setView,
    snap,
    triggerAction,
    update,
    applyToCamera,
    listenerPose,
  };
}
