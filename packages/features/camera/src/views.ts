import { entitySlot, Read, type EntityId, type World } from "@takten/ecs";
import type { App, FrameInfo } from "@takten/core";
import { mat2d, v2, type Mat2d, type Vec2 } from "@takten/math";
import { Platform, type DisplayMetrics } from "@takten/platform";
import {
  Render,
  RenderTarget2D,
  type RenderApi,
  type RenderSize,
  type TargetView,
  type View,
} from "@takten/render";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";

import { Camera2D, CameraShake, CameraTarget, CameraZone, SpatialCameras } from "./components";
import {
  KICK_STIFFNESS,
  LocalCamera,
  smoothstep,
  type CameraLocalState,
  type LocalChoice,
  type VisualShake,
} from "./local";
import {
  basePixelsPerUnit,
  boundsOf,
  cameraView,
  combineEdges,
  freeEdges,
  NO_INSETS,
  outside,
  pixelsPerUnit,
  shakeOffset,
  viewportOf,
  type CameraCursor,
  type Bounds,
  type Insets,
  type Pose,
} from "./view";

/** Seconds over which the speed for the look-ahead is smoothed, so that sudden stops and turns do not swing the view. */
const SPEED_SMOOTHING = 0.3;
/** Seconds a camera takes to go over to the bounds of another zone. */
const ZONE_SECONDS = 0.4;
export const RADIANS_PER_DEGREE = Math.PI / 180;
const MAX_ESTIMATED_DISTANCE_PX = 3000;
export const MAX_VIEW_SHIFT = 0.06;
const DISPLAYS = {
  phone: { diagonalCm: 15.5, distanceCm: 35 },
  tablet: { diagonalCm: 28, distanceCm: 45 },
  desktop: { diagonalCm: 61, distanceCm: 65 },
  tv: { diagonalCm: 140, distanceCm: 250 },
};

/** Logical pixels at the viewing distance. Multiply by tan(angle) for a displacement on the screen. */
export function viewingDistancePx(
  visual: VisualShake,
  display: DisplayMetrics | undefined,
  devicePixelRatio: number,
  size: RenderSize,
): number {
  const { diagonalCm, distanceCm } =
    DISPLAYS[visual.deviceClass ?? display?.deviceClass ?? "desktop"];
  const dpi = visual.physicalDpi ?? display?.physicalDpi;
  const distance = visual.viewingDistanceCm ?? distanceCm;
  if (dpi && Number.isFinite(dpi) && dpi > 0) {
    return (distance * dpi) / (2.54 * devicePixelRatio);
  }
  const diagonal = Math.hypot(display?.width || size.width, display?.height || size.height);
  return Math.min(MAX_ESTIMATED_DISTANCE_PX, (distance * diagonal) / diagonalCm);
}

interface AngularLimits {
  position: number;
  rollFraction: number;
  worldUnitsPerRadian: number;
}

const share = (dt: number, smoothing: number): number =>
  smoothing > 0 ? 1 - Math.exp(-dt / smoothing) : 1;
const lerp = v2.lerpScalar;

interface GroupMember extends Vec2 {
  r: number;
  weight: number;
}
export function frameGroup(
  cam: CameraCursor,
  members: readonly GroupMember[],
  free: { width: number; height: number; scale: number },
  rig?: Rig,
  dt = 0,
) {
  let weight = 0;
  const sum = { x: 0, y: 0 };
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const { x, y, r, weight: memberWeight } of members) {
    weight += memberWeight;
    sum.x += memberWeight * x;
    sum.y += memberWeight * y;
    box.minX = Math.min(box.minX, x - r);
    box.minY = Math.min(box.minY, y - r);
    box.maxX = Math.max(box.maxX, x + r);
    box.maxY = Math.max(box.maxY, y + r);
  }
  if (members.length === 0) return undefined;
  const wanted =
    weight > 0
      ? { x: sum.x / weight, y: sum.y / weight }
      : { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
  const centre = rig ? (rig.centre ??= { ...wanted }) : wanted;
  if (rig) v2.lerp(centre, centre, wanted, share(dt, cam.smoothing));
  const look = { x: centre.x + cam.offsetX, y: centre.y + cam.offsetY };
  // Around the middle of the view, along the camera's own axes.
  const cos = Math.cos(cam.rotation);
  const sin = Math.sin(cam.rotation);
  let fit = Infinity;
  for (const { x, y, r } of members) {
    const along = Math.abs(cos * (x - look.x) + sin * (y - look.y)) + r;
    const across = Math.abs(-sin * (x - look.x) + cos * (y - look.y)) + r;
    if (along > 0) fit = Math.min(fit, free.width / (2 * free.scale * along));
    if (across > 0) fit = Math.min(fit, free.height / (2 * free.scale * across));
  }
  return { look, zoom: Math.max(cam.minZoom, Math.min(cam.zoom, fit)) };
}

/** What a camera remembers from frame to frame on this device. */
interface Rig {
  seenAt: number;
  /** Shown zoom, behind `Camera2D.zoom` by `zoomSmoothing`. */
  zoom: number | undefined;
  /** Middle of a framed group. */
  centre: Vec2 | undefined;
  /** The followed target, its position last frame and its smoothed speed. */
  followed: EntityId | undefined;
  last: Vec2 | undefined;
  readonly speed: Vec2;
  /** Going from one zone's bounds to another's. */
  zone: { from: Bounds | undefined; to: Bounds | undefined; t: number } | undefined;
  trauma: number;
  /** Seconds of shaking, for the noise. */
  seconds: number;
  /** The kick's spring: offset and velocity. */
  readonly kick: { x: number; y: number; vx: number; vy: number };
  readonly angularKick: Rig["kick"];
}

const newRig = (): Rig => ({
  seenAt: 0,
  zoom: undefined,
  centre: undefined,
  followed: undefined,
  last: undefined,
  speed: { x: 0, y: 0 },
  zone: undefined,
  trauma: 0,
  seconds: 0,
  kick: { x: 0, y: 0, vx: 0, vy: 0 },
  angularKick: { x: 0, y: 0, vx: 0, vy: 0 },
});

/**
 * Where a centre is after `dt` seconds of following a target that moved evenly from `from` to `to`. Exact, so the path
 * does not depend on the frame rate.
 */
function chase(
  centre: number,
  from: number,
  to: number,
  deadZone: number,
  smoothing: number,
  dt: number,
): number {
  if (smoothing === 0) return centre + outside(to - centre, deadZone);
  if (dt === 0) return centre;
  const speed = (to - from) / dt;
  /** How far the centre stays behind a target that keeps this speed. */
  const steady = speed * smoothing;
  let time = dt;
  const lag = outside(from - centre, deadZone);
  if (lag !== 0) {
    const edge = Math.sign(lag) * deadZone;
    // A target that comes back meets the edge of the dead zone, and the centre stops there.
    const meets = steady * lag < 0 ? smoothing * Math.log(1 - lag / steady) : Infinity;
    if (meets >= dt) return to - edge - steady - (lag - steady) * Math.exp(-dt / smoothing);
    centre = from + speed * meets - edge;
    time -= meets;
  }
  const end = outside(to - centre, deadZone);
  if (end === 0) return centre;
  // From inside, the target only pulls from the moment it leaves.
  time = Math.min(time, end / speed);
  return to - Math.sign(end) * deadZone - steady * (1 - Math.exp(-time / smoothing));
}

/** A critically damped spring, exactly `dt` seconds on: the same at any frame rate. */
function spring(kick: Rig["kick"], dt: number): void {
  const w = KICK_STIFFNESS;
  const decay = Math.exp(-w * dt);
  for (const [p, v] of [
    ["x", "vx"],
    ["y", "vy"],
  ] as const) {
    const c = kick[v] + w * kick[p];
    kick[p] = (kick[p] + c * dt) * decay;
    kick[v] = (kick[v] - w * c * dt) * decay;
  }
}

function mix(a: Pose, b: Pose, t: number): Pose {
  // The shorter way round.
  const turn = Math.atan2(Math.sin(b.rotation - a.rotation), Math.cos(b.rotation - a.rotation));
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    zoom: Math.exp(lerp(Math.log(a.zoom), Math.log(b.zoom), t)),
    rotation: a.rotation + turn * t,
  };
}

const lerpBounds = (a: Bounds, b: Bounds, t: number): Bounds => ({
  minX: lerp(a.minX, b.minX, t),
  minY: lerp(a.minY, b.minY, t),
  maxX: lerp(a.maxX, b.maxX, t),
  maxY: lerp(a.maxY, b.maxY, t),
});

const sameBounds = (a: Bounds | undefined, b: Bounds | undefined): boolean =>
  a === b ||
  (!!a && !!b && a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY);

export interface Found {
  readonly order: number;
  readonly slot: number;
  readonly view: View;
  readonly target?: TargetView;
}

export const inOrder = (a: Found, b: Found): number => a.order - b.order || a.slot - b.slot;

export function cameraTarget(world: World, e: EntityId) {
  if (!world.has(e, RenderTarget2D)) return undefined;
  const target = world.get(e, RenderTarget2D);
  if (target.texture === 0 || target.width === 0 || target.height === 0) {
    throw new Error(`[camera] entity ${e}: RenderTarget2D needs a texture and a size`);
  }
  return target;
}

/**
 * The views of this frame. Cameras that draw into a texture do so whichever World they are in. The canvas shows the
 * cameras of `app.presentation` while any of them is to be shown there, and those of the game otherwise: a game that
 * shows itself with entities of its own also looks at itself with them. The two are never mixed on one canvas.
 */
export function viewsFrame(app: App) {
  const render = app.tryGet(Render);
  if (!render) return () => {};
  const local = app.get(LocalCamera) as LocalChoice;
  const platform = app.tryGet(Platform) ?? local.platform;
  const game = viewsOf(app, render, app.world);
  const shown = app.hasPresentation ? viewsOf(app, render, app.presentation) : undefined;
  return (frame: FrameInfo) => {
    const size = render.size;
    // Both every frame: the cameras that do not show now are where they would be when they show again.
    const display = platform?.getDisplay?.();
    if (display?.reducedMotion || local.strength === 0) local.clearMotion();
    if (shown && (display?.reducedMotion || local.presentation.strength === 0))
      local.presentation.clearMotion();
    if (!(size.width > 0 && size.height > 0)) return;
    const devicePixelRatio =
      display?.devicePixelRatio ??
      platform?.getViewport().devicePixelRatio ??
      render.requestedPixelRatio;
    const ofGame = game(frame, display, devicePixelRatio);
    const ofVisuals = shown?.(frame, display, devicePixelRatio) ?? [];
    const onCanvas = ofVisuals.some((f) => !f.target) ? ofVisuals : ofGame;
    render.setViews(
      onCanvas.flatMap((f) => (f.target ? [] : [f.view])),
      [...ofGame, ...ofVisuals].sort(inOrder).flatMap((f) => f.target ?? []),
    );
  };
}

function viewsOf(app: App, render: RenderApi, world: World) {
  const isGame = world === app.world;
  // Said with every view of a camera that is not an entity of the game: where to look up what it has.
  const inWorld = isGame ? {} : { cameraWorld: world };
  const choices = app.get(LocalCamera) as LocalChoice;
  const local = isGame ? choices : choices.presentation;
  const spatial = world.hasResource(SpatialCameras) ? world.getResource(SpatialCameras) : undefined;
  world.onRemove(Camera2D, (_, id) => local.forget(id));
  if (spatial) world.onRemove(spatial.component, (_, id) => local.forget(id));
  const q = world.query(Read(Camera2D), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const [cam, global, prev] = q.cursors;
  const targets = world.query(
    Read(CameraTarget),
    Read(GlobalTransform2D),
    Read(PrevGlobalTransform2D),
  );
  const [member, memberNow, memberBefore] = targets.cursors;
  const zones = world.query(Read(CameraZone), Read(GlobalTransform2D));
  const [zone, zoneAt] = zones.cursors;
  const rigs = new Map<EntityId, Rig>();
  const m = mat2d.identity();
  const scratch = mat2d.identity();
  const drawn = new DrawnTransforms(world);
  let frameCount = 0;
  let pendingStepDt = 0;

  app.onTimelineSeek((deltaSteps) => {
    if (deltaSteps === 1 && app.executionPhase === "stepping_once") {
      pendingStepDt += app.stepDt;
      return;
    }
    pendingStepDt = 0;
    rigs.clear();
    local.resetTransient();
  });

  /** Drawn position of an entity, or undefined if it has no transform. */
  const positionOf = (e: EntityId, alpha: number): Vec2 | undefined => {
    const at = v2.vec2();
    return drawn.positionAt(at, e, alpha) ? at : undefined;
  };

  /** The local follow's centre after this frame, from where it was towards the target. */
  const followedLocally = (
    state: CameraLocalState,
    frame: FrameInfo,
    from: Readonly<Mat2d>,
  ): Vec2 => {
    const centre = (state.centre ??= { x: from.tx, y: from.ty });
    const to = state.target === null ? undefined : positionOf(state.target, frame.alpha);
    if (to) {
      const last = state.last ?? to;
      centre.x = chase(centre.x, last.x, to.x, cam.deadZoneX, cam.smoothing, frame.dt);
      centre.y = chase(centre.y, last.y, to.y, cam.deadZoneY, cam.smoothing, frame.dt);
      state.last = to;
    }
    return v2.set({ x: 0, y: 0 }, centre.x, centre.y);
  };

  /** Middle of the group, and the closest zoom at which all of it fits around that middle. */
  const framed = (
    rig: Rig,
    frame: FrameInfo,
    free: { width: number; height: number; scale: number },
  ) => {
    const members: GroupMember[] = [];
    for (let i = 0, n = targets.count(); i < n; i++) {
      const e = targets.seek(i);
      if (member.group !== cam.group) continue;
      drawn.between(scratch, e, memberBefore, memberNow, frame.alpha);
      members.push({ x: scratch.tx, y: scratch.ty, r: member.radius, weight: member.weight });
    }
    return frameGroup(cam, members, free, rig, frame.dt);
  };

  /** Where the view looks ahead of the followed target, from its smoothed speed. */
  const lookingAhead = (
    rig: Rig,
    followed: EntityId,
    at: Vec2,
    motionDt: number,
    scaledDt: number,
    shownHeight: number,
  ) => {
    if (rig.followed !== followed) {
      rig.followed = followed;
      rig.last = undefined;
      v2.set(rig.speed, 0, 0);
    }
    if (scaledDt > 0 && rig.last) {
      const k = share(motionDt, SPEED_SMOOTHING);
      rig.speed.x += ((at.x - rig.last.x) / scaledDt - rig.speed.x) * k;
      rig.speed.y += ((at.y - rig.last.y) / scaledDt - rig.speed.y) * k;
    }
    rig.last = at;
    const ahead = v2.scale({ x: 0, y: 0 }, rig.speed, cam.lookahead);
    const limit = cam.lookaheadLimit * shownHeight;
    const length = v2.length(ahead);
    return length > limit ? v2.scale(ahead, ahead, limit / length) : ahead;
  };

  /** The camera's bounds, or those of the zone the point is in, reached over `ZONE_SECONDS`. */
  const boundsFor = (rig: Rig, point: Vec2 | undefined, frame: FrameInfo): Bounds | undefined => {
    let wanted = boundsOf(cam);
    if (cam.zones && point) {
      for (let i = 0, n = zones.count(); i < n; i++) {
        zones.seek(i);
        const halfW = zone.width / 2;
        const halfH = zone.height / 2;
        if (Math.abs(point.x - zoneAt.tx) <= halfW && Math.abs(point.y - zoneAt.ty) <= halfH) {
          wanted = {
            minX: zoneAt.tx - halfW,
            minY: zoneAt.ty - halfH,
            maxX: zoneAt.tx + halfW,
            maxY: zoneAt.ty + halfH,
          };
          break;
        }
      }
    }
    if (!rig.zone) rig.zone = { from: wanted, to: wanted, t: 1 };
    const current = (): Bounds | undefined => {
      const { from, to, t } = rig.zone as NonNullable<Rig["zone"]>;
      return from && to && t < 1 ? lerpBounds(from, to, smoothstep(t)) : to;
    };
    if (!sameBounds(rig.zone.to, wanted)) rig.zone = { from: current(), to: wanted, t: 0 };
    rig.zone.t = Math.min(1, rig.zone.t + frame.dt / ZONE_SECONDS);
    return current();
  };

  const angularLimits: AngularLimits = { position: 0, rollFraction: 0, worldUnitsPerRadian: 0 };
  const kickOffset = { x: 0, y: 0 };
  const shaking = (
    e: EntityId,
    rig: Rig,
    frame: FrameInfo,
    reducedMotion: boolean,
    maxTrauma: number,
    angular?: AngularLimits,
  ) => {
    if (!world.has(e, CameraShake)) return undefined;
    return world.read(e, CameraShake, (s) => {
      const strength = v2.clamp(local.strength, 0, 1);
      const inputStrength = angular ? 1 : strength;
      rig.trauma = Math.max(0, rig.trauma - s.decay * frame.dt);
      let floor = 0;
      for (let i = 0; i < 2; i++) {
        const pending = local.pending.get(i === 0 ? null : e);
        if (!pending) continue;
        rig.trauma += pending.trauma * inputStrength;
        floor = Math.max(floor, pending.floor * inputStrength);
        rig.kick.vx += pending.x * inputStrength;
        rig.kick.vy += pending.y * inputStrength;
        rig.angularKick.vx += pending.angleX;
        rig.angularKick.vy += pending.angleY;
      }
      rig.trauma = Math.min(maxTrauma, Math.max(floor, rig.trauma));
      spring(rig.kick, frame.dt);
      spring(rig.angularKick, frame.dt);
      rig.seconds += frame.dt;
      if (reducedMotion || strength === 0) return undefined;
      if (angular) {
        const { x, y } = rig.angularKick;
        const degrees = Math.hypot(x, y);
        const radians = Math.min(degrees * RADIANS_PER_DEGREE, Math.PI / 2 - 1e-6);
        const worldPerDegree =
          degrees === 0 ? 0 : (Math.tan(radians) * angular.worldUnitsPerRadian) / degrees;
        kickOffset.x = rig.kick.x + x * worldPerDegree;
        kickOffset.y = rig.kick.y + y * worldPerDegree;
        const shake = shakeOffset(
          s,
          rig.trauma,
          rig.seconds,
          kickOffset,
          angular.position,
          angular.rollFraction,
        );
        return {
          x: shake.x * strength,
          y: shake.y * strength,
          rotation: 2 * Math.asin(shake.rotation * strength),
          insideBounds: shake.insideBounds,
          maxOffset: angular.position * strength,
        };
      }
      return shakeOffset(s, rig.trauma, rig.seconds, rig.kick);
    });
  };

  /** The pose of camera `e` this frame, before shaking, and its bounds. */
  const poseOf = (
    e: EntityId,
    rig: Rig,
    frame: FrameInfo,
    scaledDt: number,
    size: Pick<RenderSize, "width" | "height">,
    insets: Insets,
    viewportInsets: Insets,
  ): { pose: Pose; bounds: Bounds | undefined } => {
    const viewport = viewportOf(cam, size);
    const edges = combineEdges(freeEdges(viewport, size, insets), viewportInsets);
    const free = {
      width: viewport.width - edges.left - edges.right,
      height: viewport.height - edges.top - edges.bottom,
      scale: basePixelsPerUnit(cam, viewport.width, viewport.height, e),
    };
    let look: Vec2;
    let zoom = cam.zoom;
    let followed: Vec2 | undefined;
    const group = cam.group === 0 ? undefined : framed(rig, frame, free);
    if (group) {
      look = group.look;
      zoom = group.zoom;
      followed = rig.centre;
    } else {
      const localState = local.stateOf(e);
      const locally = localState !== undefined && localState.target !== null;
      const target = locally ? localState.target : cam.follow;
      look = locally ? followedLocally(localState, frame, m) : { x: m.tx, y: m.ty };
      followed = target === null ? undefined : positionOf(target, frame.alpha);
      if (followed && target !== null && cam.lookahead > 0) {
        const shownHeight =
          viewport.height /
          pixelsPerUnit(cam, viewport.width, viewport.height, rig.zoom ?? zoom, e);
        v2.add(look, look, lookingAhead(rig, target, followed, frame.dt, scaledDt, shownHeight));
      }
      look.x += cam.offsetX;
      look.y += cam.offsetY;
    }
    if (rig.zoom === undefined || (group && zoom < rig.zoom)) rig.zoom = zoom;
    else {
      const k = share(frame.dt, cam.zoomSmoothing);
      rig.zoom = Math.exp(lerp(Math.log(rig.zoom), Math.log(zoom), k));
    }
    const bounds = boundsFor(rig, followed, frame);
    return { pose: { x: look.x, y: look.y, zoom: rig.zoom, rotation: cam.rotation }, bounds };
  };

  const realFrame = { dt: 0, realDt: 0, alpha: 0, steps: 0 };
  return (
    rawFrame: FrameInfo,
    display: DisplayMetrics | undefined,
    devicePixelRatio: number,
  ): Found[] => {
    const size = render.size;
    const frame: FrameInfo =
      pendingStepDt > 0 ? { ...rawFrame, dt: pendingStepDt, realDt: pendingStepDt } : rawFrame;
    realFrame.dt = realFrame.realDt = frame.realDt;
    realFrame.alpha = frame.alpha;
    realFrame.steps = frame.steps;
    pendingStepDt = 0;
    frameCount++;
    const shownCameras = local.cameras;
    const visual = local.visualShake;
    const distance = visual ? viewingDistancePx(visual, display, devicePixelRatio, size) : 0;
    const reducedMotion = display?.reducedMotion ?? false;
    const found: Found[] = [];
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      if (!cam.active) continue;
      const target = cameraTarget(world, e);
      if (!target && shownCameras && !shownCameras.includes(e)) continue;
      if (!(cam.zoom > 0 && cam.viewportWidth > 0 && cam.viewportHeight > 0)) {
        throw new Error(`[camera] entity ${e}: zoom and viewport size must be > 0`);
      }
      let rig = rigs.get(e);
      if (!rig) rigs.set(e, (rig = newRig()));
      rig.seenAt = frameCount;
      const motion = local.stateOf(e)?.motion;
      const motionFrame = motion?.clock === "real" ? realFrame : frame;
      const maxTrauma = motion?.maxTrauma ?? 1;
      drawn.between(m, e, prev, global, frame.alpha);
      const order = { order: cam.order, slot: entitySlot(e) };
      if (target) {
        const { texture, width, height, clearAlpha, everyFrames } = target;
        const { pose, bounds } = poseOf(
          e,
          rig,
          motionFrame,
          frame.dt,
          { width, height },
          NO_INSETS,
          NO_INSETS,
        );
        const shake = shaking(e, rig, motionFrame, reducedMotion, maxTrauma);
        const view = cameraView(
          cam,
          pose,
          { width, height },
          { shake, camera: e, ...inWorld, bounds },
        );
        found.push({ ...order, view, target: { view, texture, clearAlpha, everyFrames } });
        continue;
      }
      const viewportInsets = local.getInsets(e);
      let { pose, bounds } = poseOf(
        e,
        rig,
        motionFrame,
        frame.dt,
        size,
        local.insets,
        viewportInsets,
      );
      const state = shownCameras !== null ? local.stateFor(e) : undefined;
      const blend = state?.blend;
      let elapsed = 0;
      const from = blend?.from;
      const compatible =
        from &&
        from.view.seat === state?.seat &&
        render.displayedViews.length === 1 &&
        render.displayedViews[0] === from.view;
      if (blend && compatible) {
        elapsed = Math.min(
          1,
          blend.t + (blend.clock === "scaled" ? frame.dt : frame.realDt) / blend.seconds,
        );
        pose = mix(from.pose, pose, (blend.ease ?? smoothstep)(elapsed));
      }
      let angular: AngularLimits | undefined;
      if (visual && world.has(e, CameraShake)) {
        const { width, height } = viewportOf(cam, size);
        const pxPerUnit = pixelsPerUnit(cam, width, height, pose.zoom, e);
        angular = angularLimits;
        angular.worldUnitsPerRadian = distance / pxPerUnit;
        angular.position =
          Math.min(
            distance * Math.tan(visual.offsetDegrees * RADIANS_PER_DEGREE),
            MAX_VIEW_SHIFT * Math.min(width, height),
          ) / pxPerUnit;
        angular.rollFraction = Math.min(
          1,
          (distance * Math.tan(visual.rollDegrees * RADIANS_PER_DEGREE)) /
            Math.hypot(width, height),
        );
      }
      const shake = shaking(e, rig, motionFrame, reducedMotion, maxTrauma, angular);
      const view = cameraView(
        cam,
        pose,
        size,
        {
          seat: local.stateOf(e)?.seat,
          shake,
          camera: e,
          ...inWorld,
          insets: local.insets,
          viewportInsets,
          bounds,
          insetsCoverOutside: local.insetsCoverOutside,
        },
        state
          ? (framed) => {
              pose = framed;
            }
          : undefined,
      );
      if (state)
        render.onPresented(view, () => {
          state.shown = { pose, view };
          if (blend && state.blend === blend) {
            if (compatible && elapsed < 1) {
              blend.t = elapsed;
              blend.from = { pose: from.pose, view };
            } else state.blend = undefined;
          }
        });
      found.push({ ...order, view });
    }
    spatial?.collect(found, frame.alpha, size, local, {
      app,
      render,
      frame,
      display,
      devicePixelRatio,
    });
    if (shownCameras === null) {
      local.clearShown();
    } else {
      for (const camId of shownCameras) {
        if (!world.has(camId, Camera2D) && !(spatial && world.has(camId, spatial.component))) {
          throw new Error(
            `[camera] entity ${camId}, chosen with LocalCamera.show(), has no registered camera`,
          );
        }
      }
    }
    local.pending.clear();
    for (const [e, rig] of rigs) if (rig.seenAt !== frameCount) rigs.delete(e);
    return found.sort(inOrder);
  };
}
