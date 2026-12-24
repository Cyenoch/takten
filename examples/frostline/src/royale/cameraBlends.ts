import type { ListenerPose3D } from "@takten/audio";
import { Camera3D, CameraRig3D, type LocalCameraApi, type SpatialRange } from "@takten/camera";
import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import {
  angleDelta,
  detAtan2,
  detCos,
  detExp,
  detHypot,
  detSin,
  v2,
  wrapAngle,
  type Vec3,
} from "@takten/math";
import { Transform3D } from "@takten/transform";

export const ROYALE_CAMERA_VIEWS = [
  "lobby",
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
  readonly height: number;
  readonly pitch: number;
  readonly distance: number;
  readonly pivotYOffset: number;
  readonly lookAhead: number;
  readonly near: number;
  readonly far: number;
}

export const VALLEY_HALF_EXTENT = 256;
export const VALLEY_SPAN = 512;
export const CARRIER_ALTITUDE = 200;
export const FLARE_CLEARANCE = 24;
export const COMBAT_PITCH = 0.87;
export const COMBAT_HIP_HEIGHT = 24;
export const STANDING_PIVOT_Y = 1.06;
export const CROUCH_PIVOT_Y = 0.72;
export const STANCE_EASE_SECONDS = 0.1;
export const MAX_REPLAY_ENTRY_SECONDS = 0.25;

const MIN_HEIGHT = 3;
const MIN_DISTANCE = 4;
const MIN_PITCH = 0.2;
const MAX_PITCH = 1.45;
const MIN_EYE_CLEARANCE = 0.35;
const BANK_SMOOTH_SECONDS = 0.08;
const MAX_BANK_RADIANS = 0.08;
/** Max per-second target delta treated as continuous subject motion (covers 32 m/s dive/slide). */
const MAX_CONTINUOUS_SUBJECT_SPEED = 60;
const MAX_CONTINUOUS_YAW_RATE = 12;

/**
 * Authored framing presets for all 12 Frostline Royale views.
 * Every view preserves the orthographic lens (`Camera3D.projection = "orthographic"`).
 */
export const ROYALE_VIEW_PRESETS: Readonly<Record<RoyaleCameraView, RoyaleCameraPreset>> = {
  lobby: {
    height: 84,
    pitch: 0.62,
    distance: 120,
    pivotYOffset: 6,
    lookAhead: 0,
    near: 0.5,
    far: 420,
  },
  queue: {
    height: 74,
    pitch: 0.66,
    distance: 112,
    pivotYOffset: 5,
    lookAhead: 0,
    near: 0.5,
    far: 420,
  },
  carrier: {
    height: 360,
    pitch: 0.98,
    distance: 280,
    pivotYOffset: 0,
    lookAhead: 12,
    near: 1,
    far: 900,
  },
  dive: {
    height: 112,
    pitch: 0.91,
    distance: 140,
    pivotYOffset: 0.6,
    lookAhead: 10,
    near: 0.4,
    far: 560,
  },
  brake: {
    height: 36,
    pitch: COMBAT_PITCH,
    distance: 52,
    pivotYOffset: 1.2,
    lookAhead: 3.5,
    near: 0.2,
    far: 220,
  },
  landing: {
    height: 25.5,
    pitch: COMBAT_PITCH,
    distance: 44,
    pivotYOffset: 1.02,
    lookAhead: 1.2,
    near: 0.1,
    far: 160,
  },
  combat: {
    height: COMBAT_HIP_HEIGHT,
    pitch: COMBAT_PITCH,
    distance: 42,
    pivotYOffset: STANDING_PIVOT_Y,
    lookAhead: 1.4,
    near: 0.1,
    far: 160,
  },
  knock: {
    height: 19,
    pitch: 0.82,
    distance: 36,
    pivotYOffset: 0.56,
    lookAhead: 0.8,
    near: 0.1,
    far: 140,
  },
  revive: {
    height: 17.5,
    pitch: 0.84,
    distance: 34,
    pivotYOffset: 0.82,
    lookAhead: 0.6,
    near: 0.1,
    far: 140,
  },
  spectator: {
    height: 26,
    pitch: COMBAT_PITCH,
    distance: 44,
    pivotYOffset: STANDING_PIVOT_Y,
    lookAhead: 1.6,
    near: 0.1,
    far: 160,
  },
  summary: {
    height: 34,
    pitch: 0.76,
    distance: 58,
    pivotYOffset: 2.2,
    lookAhead: 0,
    near: 0.2,
    far: 220,
  },
  replay: {
    height: 64,
    pitch: 0.68,
    distance: 96,
    pivotYOffset: 4,
    lookAhead: 0,
    near: 0.5,
    far: 380,
  },
};

/**
 * Authored blend durations (seconds) matching `rebuild-frostline-apex-royale/design.md`.
 */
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
    case "queue":
    case "lobby":
      return from === "lobby" || from === "queue" ? 0.25 : 0.35;
  }
}

/**
 * Computes the orthographic vertical span needed at carrier entry to keep the full 512 m valley
 * bounds and carrier route legible across the viewport aspect ratio.
 */
export function carrierFrameHeight(
  aspect: number,
  mapSpan = VALLEY_SPAN,
  pitch = ROYALE_VIEW_PRESETS.carrier.pitch,
): number {
  const safeAspect = Math.max(0.5, aspect);
  const horizontalFit = mapSpan / safeAspect;
  // Project the full terrain-to-carrier box, including the forward framing offset.
  const verticalFit =
    (mapSpan + 2 * ROYALE_VIEW_PRESETS.carrier.lookAhead) * detSin(pitch) +
    CARRIER_ALTITUDE * detCos(pitch);
  return Math.max(260, horizontalFit, verticalFit);
}

/**
 * Canonical Frostline `Motion.yaw` (`0 = -Z`) horizontal forward vector: `(-sin(yaw), 0, -cos(yaw))`.
 */
export function canonicalForwardXZ(yaw: number, out: { x: number; z: number }): void {
  out.x = -detSin(yaw);
  out.z = -detCos(yaw);
}

export interface RoyaleCameraInput {
  /** Subject world position (metres). */
  readonly targetX: number;
  readonly targetY: number;
  readonly targetZ: number;
  /** Canonical Motion.yaw (`0 = -Z`, forward `(-sin, 0, -cos)`). */
  readonly yaw?: number;
  /** Viewport aspect ratio (`width / height`), defaults to 16 / 9. */
  readonly aspect?: number;
  /** Altitude clearance above ground/roof in metres (drives dive/brake framing & shadow fade). */
  readonly clearance?: number;
  /** Outgoing horizontal velocity in m/s (drives dive/brake velocity follow). */
  readonly velocityX?: number;
  readonly velocityZ?: number;
  /** Normalized banking input in `[-1, 1]` during skydive turns. */
  readonly bank?: number;
  /** Ground stance crouched/sliding flag (eases pivot height over 100 ms). */
  readonly crouched?: boolean;
  /** ADS blend fraction in `[0, 1]`. */
  readonly adsBlend?: number;
  /** Current interpolated orthographic height from `sights.csv` (e.g. 20 iron, 18 1x, 14 2x, 11 3x, 9 4x, 5 8x). */
  readonly adsHeight?: number;
  /** Sight reach in metres from `sights.csv` (clamped by weapon range). */
  readonly adsReach?: number;
  /** Normalized horizontal aim bearing X/Z (defaults to canonical forward of `yaw`). */
  readonly aimX?: number;
  readonly aimZ?: number;
  /** Optional explicit world aim focus point (clamped to sight reach and map bounds). */
  readonly aimPointX?: number;
  readonly aimPointZ?: number;
  /** Optional minimum ground elevation under the camera eye for eye/near-plane protection. */
  readonly groundY?: number;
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
  readonly projection: "orthographic";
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
  readonly height: number;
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
 * Deterministic, zero-per-frame-allocation presentation camera controller for all 12 Frostline
 * Royale views. Preserves C1 continuity (position and velocity) across arbitrary mid-blend
 * interruptions, tracks moving subjects without lag, drives orthographic ADS framing, and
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
  const chHeight = makeChannel(initial.height);
  const chPitch = makeChannel(initial.pitch);
  const chYaw = makeChannel(0, MAX_CONTINUOUS_YAW_RATE);
  const chDistance = makeChannel(initial.distance);
  const chBank = makeChannel(0);
  const chNear = makeChannel(initial.near);
  const chFar = makeChannel(initial.far);

  let stanceOffset = STANDING_PIVOT_Y;
  let wasCrouched = false;
  let stanceStart = STANDING_PIVOT_Y;
  let stanceElapsed = STANCE_EASE_SECONDS;

  // Pre-allocated scratch buffers so `update`, `applyToCamera`, and `listenerPose` allocate 0 bytes.
  const fwdScratch = { x: 0, z: -1 };
  const desired = {
    pivotX: 0,
    pivotY: 0,
    pivotZ: 0,
    offsetX: 0,
    offsetY: initial.pivotYOffset,
    offsetZ: 0,
    height: initial.height,
    pitch: initial.pitch,
    yaw: 0,
    distance: initial.distance,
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
    shadowFadeStart: 32.4,
    shadowDistance: 45,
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

  const published = {
    view: currentView,
    previousView,
    blending: false,
    blendProgress: 1,
    blendDuration: 0,
    projection: "orthographic" as const,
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
    height: initial.height,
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
  const cameraLensScratch = { height: initial.height, near: initial.near, far: initial.far };
  const rigParamsScratch = {
    subject: NULL_ENTITY as EntityId,
    pitch: initial.pitch,
    yaw: 0,
    distance: initial.distance,
  };

  function computeDesired(view: RoyaleCameraView, input: RoyaleCameraInput, dt: number): void {
    const preset = ROYALE_VIEW_PRESETS[view];
    const yaw = wrapAngle(input.yaw ?? 0);
    const aspect = input.aspect ?? 16 / 9;
    const clearance = Math.max(0, input.clearance ?? 0);

    desired.pivotX = input.targetX;
    desired.pivotY = input.targetY;
    desired.pivotZ = input.targetZ;
    desired.yaw = yaw;
    desired.height = preset.height;
    desired.pitch = preset.pitch;
    desired.distance = preset.distance;
    desired.offsetX = 0;
    desired.offsetY = preset.pivotYOffset;
    desired.offsetZ = 0;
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

    if (view === "carrier") {
      desired.height = carrierFrameHeight(aspect, VALLEY_SPAN, preset.pitch);
      desired.offsetX = fwdScratch.x * preset.lookAhead;
      desired.offsetZ = fwdScratch.z * preset.lookAhead;
    } else if (view === "dive") {
      const t = v2.clamp(
        (clearance - FLARE_CLEARANCE) / (CARRIER_ALTITUDE - FLARE_CLEARANCE),
        0,
        1,
      );
      desired.height = 46 + (148 - 46) * t;
      // At the rim a shallow pitch would project the entire valley below the diver.
      desired.pitch = 0.86 + (1.4 - 0.86) * t;
      desired.distance = 68 + (180 - 68) * t;
      const vx = input.velocityX ?? fwdScratch.x * 19;
      const vz = input.velocityZ ?? fwdScratch.z * 19;
      const rawLeadX = vx * 0.28;
      const rawLeadZ = vz * 0.28;
      const leadLen = detHypot(rawLeadX, rawLeadZ);
      const leadScale = leadLen > 14 ? 14 / leadLen : 1;
      desired.offsetX = rawLeadX * leadScale;
      desired.offsetZ = rawLeadZ * leadScale;
      desired.bank = v2.clamp(input.bank ?? 0, -1, 1) * MAX_BANK_RADIANS;
      desired.far = Math.max(220, clearance * 2.4 + 180);
    } else if (view === "brake") {
      const u = v2.clamp(clearance / FLARE_CLEARANCE, 0, 1);
      desired.height = 28 + 14 * u;
      desired.distance = 46 + 10 * u;
      const vx = input.velocityX ?? 0;
      const vz = input.velocityZ ?? 0;
      const rawLeadX = vx * 0.16;
      const rawLeadZ = vz * 0.16;
      const leadLen = detHypot(rawLeadX, rawLeadZ);
      const leadScale = leadLen > 4 ? 4 / leadLen : 1;
      desired.offsetX = rawLeadX * leadScale;
      desired.offsetZ = rawLeadZ * leadScale;
      desired.bank = 0;
    } else if (view === "landing") {
      desired.offsetX = aimDirX * preset.lookAhead;
      desired.offsetZ = aimDirZ * preset.lookAhead;
    } else if (view === "combat") {
      const crouched = input.crouched === true;
      if (crouched !== wasCrouched) {
        wasCrouched = crouched;
        stanceStart = stanceOffset;
        stanceElapsed = 0;
      }
      if (stanceElapsed < STANCE_EASE_SECONDS) {
        stanceElapsed = Math.min(STANCE_EASE_SECONDS, stanceElapsed + dt);
        const s = stanceElapsed / STANCE_EASE_SECONDS;
        const smooth = s * s * (3 - 2 * s);
        const targetStance = crouched ? CROUCH_PIVOT_Y : STANDING_PIVOT_Y;
        stanceOffset = stanceStart + (targetStance - stanceStart) * smooth;
      } else {
        stanceOffset = crouched ? CROUCH_PIVOT_Y : STANDING_PIVOT_Y;
      }
      desired.offsetY = stanceOffset;

      const adsBlend = v2.clamp(input.adsBlend ?? 0, 0, 1);
      desired.height = v2.clamp(input.adsHeight ?? COMBAT_HIP_HEIGHT, MIN_HEIGHT, 40);

      const adsReach = Math.max(COMBAT_HIP_HEIGHT, input.adsReach ?? COMBAT_HIP_HEIGHT);
      const baseLead = preset.lookAhead;
      let focusOffX = aimDirX * baseLead;
      let focusOffZ = aimDirZ * baseLead;
      if (adsBlend > 0) {
        // Forward focus reaches the full sight distance so scoped targets (up to 135 m at 8x)
        // project cleanly inside the orthographic viewport, clamped to reachable aim and map edges.
        const directionalLead = Math.max(baseLead, adsReach - desired.height * 0.25);
        let desiredOffX = aimDirX * directionalLead;
        let desiredOffZ = aimDirZ * directionalLead;
        if (input.aimPointX !== undefined && input.aimPointZ !== undefined) {
          const toX = input.aimPointX - input.targetX;
          const toZ = input.aimPointZ - input.targetZ;
          const dist = detHypot(toX, toZ);
          const clampedDist = Math.min(dist, adsReach);
          if (dist > 1e-6) {
            desiredOffX = (toX / dist) * clampedDist;
            desiredOffZ = (toZ / dist) * clampedDist;
          } else {
            desiredOffX = 0;
            desiredOffZ = 0;
          }
        }
        focusOffX = baseLead * aimDirX + (desiredOffX - baseLead * aimDirX) * adsBlend;
        focusOffZ = baseLead * aimDirZ + (desiredOffZ - baseLead * aimDirZ) * adsBlend;
      }
      // Clamp focus inside map bounds [-256, 256].
      const clampedX = v2.clamp(input.targetX + focusOffX, -VALLEY_HALF_EXTENT, VALLEY_HALF_EXTENT);
      const clampedZ = v2.clamp(input.targetZ + focusOffZ, -VALLEY_HALF_EXTENT, VALLEY_HALF_EXTENT);
      desired.offsetX = clampedX - input.targetX;
      desired.offsetZ = clampedZ - input.targetZ;
      desired.far = Math.max(preset.far, desired.distance + adsReach + 60);
    } else if (view === "knock" || view === "revive" || view === "spectator") {
      desired.offsetX = aimDirX * preset.lookAhead;
      desired.offsetZ = aimDirZ * preset.lookAhead;
    }
  }

  function writePublished(clearance: number, groundY: number | undefined): PublishedCameraSample {
    const height = Math.max(MIN_HEIGHT, chHeight.value);
    let pitch = v2.clamp(chPitch.value, MIN_PITCH, MAX_PITCH);
    const yaw = wrapAngle(chYaw.value);
    let distance = Math.max(MIN_DISTANCE, chDistance.value);
    const near = Math.max(0.05, chNear.value);
    const far = Math.max(near + 10, chFar.value);
    const bank = v2.clamp(chBank.value, -MAX_BANK_RADIANS, MAX_BANK_RADIANS);

    const focusX = chPivotX.value + chOffsetX.value;
    const focusY = chPivotY.value + chOffsetY.value;
    const focusZ = chPivotZ.value + chOffsetZ.value;

    // Protect eye & near plane by lifting pitch (and distance if needed) so both published.eyeY
    // and CameraRig3D's rendered View3D pose honor terrain clearance identically.
    const minEyeY =
      (groundY !== undefined ? Math.max(groundY, focusY) : focusY) + near + MIN_EYE_CLEARANCE;
    if (focusY + detSin(pitch) * distance < minEyeY) {
      const needDy = minEyeY - focusY;
      const maxSin = detSin(MAX_PITCH);
      if (needDy <= distance * maxSin) {
        const sinVal = v2.clamp(needDy / distance, -1, 1);
        pitch = Math.max(pitch, detAtan2(sinVal, Math.sqrt(Math.max(0, 1 - sinVal * sinVal))));
      } else {
        pitch = MAX_PITCH;
        distance = needDy / maxSin;
      }
    }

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

    const eyeX = focusX - fx * distance;
    const eyeY = focusY - fy * distance;
    const eyeZ = focusZ - fz * distance;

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

    // Synchronize horizon fog and shadow fade with clearance (design.md: 45 m ground shadows,
    // fade dynamic shadows to 0 between 50 m and 120 m clearance).
    const shadowStrength = v2.clamp(1 - (clearance - 50) / 70, 0, 1);
    const shadowDistance = Math.min(far * 0.8, 45);
    rangeObj.far = far;
    rangeObj.horizonStart = far * 0.62;
    rangeObj.horizonEnd = far * 0.96;
    rangeObj.shadowDistance = shadowDistance;
    rangeObj.shadowFadeStart = shadowDistance * 0.72;
    rangeObj.shadowStrength = shadowStrength;

    published.view = currentView;
    published.previousView = previousView;
    published.blending = activeBlendDuration > 0 && activeBlendElapsed < activeBlendDuration;
    published.blendDuration = activeBlendDuration;
    published.blendProgress =
      activeBlendDuration > 0 ? v2.clamp(activeBlendElapsed / activeBlendDuration, 0, 1) : 1;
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
    published.height = height;
    published.pitch = pitch;
    published.yaw = yaw;
    published.distance = distance;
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
    startChannelBlend(chHeight, duration);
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
    wasCrouched = input.crouched === true;
    stanceOffset = wasCrouched ? CROUCH_PIVOT_Y : STANDING_PIVOT_Y;
    stanceStart = stanceOffset;
    stanceElapsed = STANCE_EASE_SECONDS;
    replayStarted = view === "replay";
    replayElapsedSeconds = 0;
    replayReady = view === "replay";

    computeDesired(view, input, 0);
    resetChannel(chPivotX, desired.pivotX);
    resetChannel(chPivotY, desired.pivotY);
    resetChannel(chPivotZ, desired.pivotZ);
    resetChannel(chOffsetX, desired.offsetX);
    resetChannel(chOffsetY, desired.offsetY);
    resetChannel(chOffsetZ, desired.offsetZ);
    resetChannel(chHeight, desired.height);
    resetChannel(chPitch, desired.pitch);
    resetChannel(chYaw, desired.yaw);
    resetChannel(chDistance, desired.distance);
    resetChannel(chBank, desired.bank);
    resetChannel(chNear, desired.near);
    resetChannel(chFar, desired.far);
    return writePublished(Math.max(0, input.clearance ?? 0), input.groundY);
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

    computeDesired(currentView, input, step);

    stepChannel(chPivotX, desired.pivotX, step);
    stepChannel(chPivotY, desired.pivotY, step);
    stepChannel(chPivotZ, desired.pivotZ, step);
    stepChannel(chOffsetX, desired.offsetX, step);
    stepChannel(chOffsetY, desired.offsetY, step);
    stepChannel(chOffsetZ, desired.offsetZ, step);
    stepChannel(chHeight, desired.height, step);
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

    return writePublished(Math.max(0, input.clearance ?? 0), input.groundY);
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

    cameraLensScratch.height = published.height;
    cameraLensScratch.near = published.near;
    cameraLensScratch.far = published.far;
    world.set(cameraEntity, Camera3D, cameraLensScratch);

    if (world.has(cameraEntity, CameraRig3D)) {
      // When skydive banking is active, release CameraRig3D's level-horizon subject override so
      // the camera's own rolled rigid Transform3D supplies the rendered View3D pose directly.
      rigParamsScratch.subject = Math.abs(published.bank) > 1e-6 ? NULL_ENTITY : pivotEntity;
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
