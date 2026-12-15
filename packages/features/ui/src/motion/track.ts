import {
  easings,
  springStep,
  type EaseFn,
  type MotionHandle,
  type SpringHandle,
  type SpringOptions,
  type SpringState,
} from "@takten/tween";

import { mixRgbaInto, type Rgba } from "../color";
import { markPaint, type Paint, type PaintKey, type UiNode } from "../node";
import type { ResolvedTransition } from "../style";
import type { Run } from "./run";

export interface TrackMotion extends ResolvedTransition {
  /** Repeats until something else animates the property. */
  readonly loop?: "restart" | "alternate" | undefined;
}

const MIN_SCALE = 1e-4;

/** A painted property on its way backed by `@takten/tween` `MotionPool` SoA storage. */
export interface Track {
  readonly node: UiNode;
  readonly key: PaintKey;
  readonly from: number | Rgba;
  to: number | Rgba;
  readonly before: number | Rgba;
  originFrom: number;
  originTo: number;
  originVelocity: number;
  originSpring: SpringOptions | undefined;
  readonly motion: TrackMotion;
  readonly precision: number;
  readonly isSpring: boolean;
  readonly isColor: boolean;
  handle: MotionHandle;
  readonly run: Run | undefined;
  readonly colorBuf: [number, number, number, number] | undefined;
  paused: boolean;
  speed: number;
  reversed: boolean;
  skipStepOnce: boolean;
  poolTime: number;
  poseStep: number;
  linkedTrack: Track | undefined;
  linkedRestX: number;
  linkedRestY: number;
  pairedSource: Track | undefined;
  onPoolUpdate: ((value: number) => void) | undefined;
}

/** With `fps` the first pose is there at once and each one holds until the next. */
export function quantizedEase(ease: EaseFn, duration: number, fps: number): EaseFn {
  const totalSteps = duration * fps;
  return (p: number) => {
    if (p <= 0) return ease(0);
    if (p >= 1) return ease(1);
    const q = (Math.floor(p * totalSteps) + 1) / totalSteps;
    return ease(q >= 1 ? 1 : q);
  };
}

/** Progress of an eased motion, 0 to 1, used for velocity estimation on interruption. */
function easedProgress(motion: TrackMotion, t: number): number {
  const { duration, ease, loop } = motion;
  if (duration <= 0) return t >= 0 ? 1 : 0;
  let at = t / duration;
  if (loop) {
    const round = Math.floor(at);
    at -= round;
    if (loop === "alternate" && round % 2 === 1) at = 1 - at;
  }
  return typeof ease === "function" ? ease(at) : easings[ease](at);
}

/** What is left when frame times that add up to a duration are summed. */
const ROUNDING = 1e-9;

/** Played for its whole duration; a spring may still move a little. */
const isOver = (track: Track): boolean =>
  !track.motion.loop && track.poolTime - track.motion.delay >= track.motion.duration - ROUNDING;

/** Lengths are in pixels; the others are factors, radians or colours. */
const FINE = new Set<PaintKey>([
  "opacity",
  "scale",
  "scaleX",
  "scaleY",
  "rotate",
  "shakeRotate",
  "skewX",
  "zoom",
  "background",
  "borderColor",
  "outlineColor",
  "color",
  "flash",
]);

export const same = (a: number | Rgba, b: number | Rgba): boolean =>
  typeof a === "number" || typeof b === "number"
    ? a === b
    : a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

const write = (paint: Paint, key: PaintKey, value: number | Rgba): void => {
  (paint as unknown as Record<PaintKey, number | Rgba>)[key] = value;
};

function applyLinkedScale(track: Track, value: number): void {
  const linked = track.linkedTrack;
  if (linked !== undefined) {
    const factor = Math.max(MIN_SCALE, value / track.linkedRestX);
    write(track.node.paint, track.key, track.linkedRestX * factor);
    write(track.node.paint, linked.key, track.linkedRestY / factor);
  }
}

export function trackOf(node: UiNode, key: PaintKey): Track | undefined {
  const { tracks } = node;
  for (let i = 0; i < tracks.length; i++) {
    if (tracks[i]!.key === key) return tracks[i];
  }
  return undefined;
}

/** Per second; 0 while the property rests. */
export function velocityOf(node: UiNode, key: PaintKey): number {
  const track = trackOf(node, key);
  if (!track || track.isColor) return 0;
  if (track.isSpring) return (track.handle as SpringHandle).velocity;
  const elapsed = track.poolTime - track.motion.delay;
  if (elapsed <= 0) return 0;
  const h = Math.min(elapsed, 1 / 240);
  if (h <= 0) return 0;
  const dir = track.reversed ? -1 : 1;
  const from = track.from as number;
  const to = track.to as number;
  return (
    (dir *
      (to - from) *
      (easedProgress(track.motion, elapsed) - easedProgress(track.motion, elapsed - h))) /
    h
  );
}

const seekSpringScratch: SpringState = { value: 0, velocity: 0 };

/** Seeks a single track, preserving original spring timeline and held `before` delay pose. */
export function seekTrack(track: Track, time: number): void {
  const clamped =
    !track.isSpring && !track.motion.loop
      ? Math.min(time, track.motion.delay + track.motion.duration)
      : time;
  track.poolTime = clamped;
  track.poseStep = -2;

  if (track.isSpring) {
    const delay = track.motion.delay;
    const springOpts = track.originSpring!;
    const originFrom = track.originFrom;
    const originTo = track.originTo;
    const goal = track.reversed ? originFrom : originTo;
    let scalar: number;
    let vel: number;
    let nextDelay = 0;
    if (clamped <= delay) {
      scalar = originFrom;
      vel = track.originVelocity;
      nextDelay = delay - clamped;
    } else {
      seekSpringScratch.value = originFrom;
      seekSpringScratch.velocity = track.originVelocity;
      springStep(seekSpringScratch, originTo, springOpts, clamped - delay);
      scalar = seekSpringScratch.value;
      vel = seekSpringScratch.velocity;
    }
    track.handle.stop();
    const newHandle = track.node.ui.motionPool.spring(scalar, goal, track.onPoolUpdate!, {
      frequency: springOpts.frequency,
      damping: springOpts.damping,
      velocity: vel,
      delay: nextDelay,
      precision: track.precision,
    });
    if (track.speed !== 1) newHandle.setSpeed(track.speed);
    if (track.paused) newHandle.pause();
    track.handle = newHandle;
    if (track.pairedSource !== undefined) {
      markPaint(track.node);
      return;
    }

    if (track.isColor) {
      if (clamped <= delay && delay > 0) {
        write(track.node.paint, track.key, track.before);
      } else {
        mixRgbaInto(track.from as Rgba, track.to as Rgba, scalar, track.colorBuf!);
        write(track.node.paint, track.key, track.colorBuf!);
      }
    } else {
      const shown = clamped <= delay && delay > 0 ? (track.before as number) : scalar;
      write(track.node.paint, track.key, shown);
      applyLinkedScale(track, shown);
    }
    markPaint(track.node);
    return;
  }

  track.handle.seek(clamped);
  if (track.pairedSource !== undefined) return;
  if (clamped <= track.motion.delay && track.motion.delay > 0) {
    write(track.node.paint, track.key, track.before);
    if (!track.isColor) applyLinkedScale(track, track.before as number);
    markPaint(track.node);
  }
}

/** Toggles direction cleanly on a single track, preserving spring velocity. */
export function reverseTrack(track: Track): void {
  track.reversed = !track.reversed;
  if (track.isSpring) {
    const target = track.reversed ? track.originFrom : track.originTo;
    (track.handle as SpringHandle).retarget(target);
    return;
  }
  track.handle.reverse();
}

/** `passedOn`: what takes over belongs to the same whole. */
export function removeTrack(
  node: UiNode,
  track: Track,
  arrived: boolean,
  passedOn = false,
  settledAs?: boolean,
): void {
  const idx = node.tracks.indexOf(track);
  if (idx < 0) return;
  node.tracks.splice(idx, 1);
  if (track.pairedSource !== undefined) {
    track.pairedSource.linkedTrack = undefined;
    track.pairedSource = undefined;
  }
  if (track.linkedTrack !== undefined) {
    track.linkedTrack.pairedSource = undefined;
    track.linkedTrack = undefined;
  }
  if (arrived) {
    track.handle.finish();
    if (track.isColor || !track.isSpring) {
      const endValue = track.reversed ? track.from : track.to;
      write(node.paint, track.key, endValue);
    } else {
      const committed = (track.handle as SpringHandle).value;
      write(node.paint, track.key, committed);
    }
  } else {
    track.handle.stop();
  }
  track.run?.settled(settledAs ?? (arrived || passedOn || isOver(track)));
  markPaint(node);
}

/** Removes a track that already finished inside `MotionPool.step(dt)` without extra array searches. */
export function completeTrackFromPool(node: UiNode, index: number, track: Track): void {
  node.tracks.splice(index, 1);
  const source = track.pairedSource;
  if (source !== undefined) {
    track.pairedSource = undefined;
    if (source.handle.isActive()) {
      track.run?.settled(true);
      return;
    }
    source.linkedTrack = undefined;
  }
  if (track.isColor) {
    const endValue = track.reversed ? track.from : track.to;
    write(node.paint, track.key, endValue);
  } else if (track.isSpring) {
    // Pool committed goal owns completion across retargets and reversals.
    const committed = (track.handle as SpringHandle).value;
    write(node.paint, track.key, committed);
    applyLinkedScale(track, committed);
  } else if (!track.motion.loop) {
    const committed = track.reversed ? track.from : track.to;
    write(node.paint, track.key, committed);
    applyLinkedScale(track, committed as number);
  }
  const linked = track.linkedTrack;
  if (linked !== undefined) {
    track.linkedTrack = undefined;
    linked.pairedSource = undefined;
    const linkedIdx = node.tracks.indexOf(linked);
    if (linkedIdx > index) {
      node.tracks.splice(linkedIdx, 1);
      linked.handle.finish();
      linked.run?.settled(true);
    } else if (linkedIdx >= 0) {
      linked.handle.finish();
    }
  }
  markPaint(node);
  track.run?.settled(true);
}

export interface Start {
  /** Default: where it is now. */
  readonly from?: number | Rgba | undefined;
  /** Shown during a delay. Default: `from`. */
  readonly before?: number | Rgba | undefined;
  /** Default: as fast as it is now. */
  readonly velocity?: number | undefined;
  readonly run?: Run | undefined;
  /** Hold the initial sample through the current frame's `stepTransitions` pass. */
  readonly skipStepOnce?: boolean | undefined;
}

/** Sends a painted property to a new target. It replaces what the property was doing. */
export function send(
  node: UiNode,
  key: PaintKey,
  to: number | Rgba,
  motion: TrackMotion,
  start: Start = {},
): Track | undefined {
  const { ui, paint, tracks } = node;
  const { run } = start;
  const velocity = start.velocity ?? (start.from === undefined ? velocityOf(node, key) : 0);
  const old = trackOf(node, key);

  // In-place spring retarget when replacing an active unowned/same-run spring with no delay or fps.
  if (
    old !== undefined &&
    old.isSpring &&
    !old.isColor &&
    motion.spring !== undefined &&
    start.from === undefined &&
    start.velocity === undefined &&
    motion.delay === 0 &&
    old.motion.delay === 0 &&
    motion.fps === 0 &&
    old.motion.fps === 0 &&
    old.handle.isActive() &&
    old.run === run
  ) {
    write(node.targets, key, to);
    markPaint(node);
    const handle = old.handle as SpringHandle;
    old.originFrom = handle.value;
    old.originTo = to as number;
    old.originVelocity = handle.velocity;
    old.originSpring = motion.spring;
    old.to = to;
    old.reversed = false;
    if (start.skipStepOnce) old.skipStepOnce = true;
    handle.retarget(to as number, motion.spring);
    return old;
  }

  if (old) {
    const whole = run?.whole;
    const passedOn = whole !== undefined && old.run?.whole === whole;
    removeTrack(node, old, false, passedOn, passedOn ? true : false);
  }
  const from = start.from ?? paint[key];
  write(node.targets, key, to);
  markPaint(node);
  const still = same(from, to) && (!motion.spring || velocity === 0);
  if (motion.duration + Math.max(0, motion.delay) <= 0 || still) {
    write(paint, key, to);
    return undefined;
  }
  const before = start.before ?? from;
  write(paint, key, motion.delay > 0 ? before : from);
  const precision = FINE.has(key) ? 0.001 : 0.1;
  const isColor = typeof to !== "number";
  const isSpring = motion.spring !== undefined;
  const colorBuf: [number, number, number, number] | undefined = isColor ? [0, 0, 0, 0] : undefined;

  const originSpring: SpringOptions | undefined = isSpring
    ? isColor
      ? { frequency: 1 / Math.max(1e-6, motion.duration), damping: 1 }
      : motion.spring
    : undefined;

  const track: Track = {
    node,
    key,
    from: isColor
      ? [(from as Rgba)[0], (from as Rgba)[1], (from as Rgba)[2], (from as Rgba)[3]]
      : from,
    to,
    before: isColor
      ? [(before as Rgba)[0], (before as Rgba)[1], (before as Rgba)[2], (before as Rgba)[3]]
      : before,
    originFrom: isColor ? 0 : (from as number),
    originTo: isColor ? 1 : (to as number),
    originVelocity: isColor ? 0 : velocity,
    originSpring,
    motion,
    precision,
    isSpring,
    isColor,
    handle: undefined as unknown as MotionHandle,
    run,
    colorBuf,
    paused: false,
    speed: 1,
    reversed: false,
    skipStepOnce: start.skipStepOnce ?? false,
    poolTime: 0,
    poseStep: -1,
    linkedTrack: undefined,
    linkedRestX: 1,
    linkedRestY: 1,
    pairedSource: undefined,
    onPoolUpdate: undefined,
  };

  const pool = ui.motionPool;
  let handle: MotionHandle;
  if (!isColor && isSpring) {
    const onUpdate = (value: number) => {
      if (track.motion.fps > 0 && track.handle.isActive()) {
        const active = track.poolTime - track.motion.delay;
        if (active > 0) {
          const step = Math.floor(active * track.motion.fps);
          if (step === track.poseStep) return;
          track.poseStep = step;
        }
      }
      if (track.pairedSource !== undefined) return;
      write(paint, key, value);
      applyLinkedScale(track, value);
      markPaint(node);
    };
    track.onPoolUpdate = onUpdate;
    handle = pool.spring(from as number, to as number, onUpdate, {
      frequency: originSpring!.frequency,
      damping: originSpring!.damping,
      velocity,
      delay: motion.delay,
      precision,
    });
  } else if (!isColor) {
    const baseEase = typeof motion.ease === "function" ? motion.ease : easings[motion.ease];
    const ease =
      motion.fps > 0 && motion.duration > 0
        ? quantizedEase(baseEase, motion.duration, motion.fps)
        : motion.ease;
    const onUpdate = (value: number) => {
      if (track.pairedSource !== undefined) return;
      write(paint, key, value);
      applyLinkedScale(track, value);
      markPaint(node);
    };
    track.onPoolUpdate = onUpdate;
    handle = pool.to(from as number, to as number, onUpdate, {
      duration: motion.duration,
      ease,
      delay: motion.delay,
      repeat: motion.loop ? -1 : 0,
      yoyo: motion.loop === "alternate",
    });
  } else if (isSpring) {
    const fromCopy = track.from as Rgba;
    const toRgba = to as Rgba;
    const out = colorBuf!;
    const onUpdate = (t: number) => {
      if (track.motion.fps > 0 && track.handle.isActive()) {
        const active = track.poolTime - track.motion.delay;
        if (active > 0) {
          const step = Math.floor(active * track.motion.fps);
          if (step === track.poseStep) return;
          track.poseStep = step;
        }
      }
      mixRgbaInto(fromCopy, toRgba, t, out);
      write(paint, key, out);
      markPaint(node);
    };
    track.onPoolUpdate = onUpdate;
    handle = pool.spring(0, 1, onUpdate, {
      frequency: originSpring!.frequency,
      damping: originSpring!.damping,
      delay: motion.delay,
      precision,
    });
  } else {
    const baseEase = typeof motion.ease === "function" ? motion.ease : easings[motion.ease];
    const ease =
      motion.fps > 0 && motion.duration > 0
        ? quantizedEase(baseEase, motion.duration, motion.fps)
        : motion.ease;
    const out = colorBuf!;
    handle = pool.color(
      from as Rgba,
      to as Rgba,
      () => {
        write(paint, key, out);
        markPaint(node);
      },
      {
        duration: motion.duration,
        ease,
        delay: motion.delay,
        repeat: motion.loop ? -1 : 0,
        yoyo: motion.loop === "alternate",
        colorSpace: "srgb",
        out,
      },
    );
  }

  track.handle = handle;
  if (!handle.isActive()) {
    write(paint, key, to);
    markPaint(node);
    return undefined;
  }

  run?.started(node);
  if (run !== undefined) {
    if (run.playbackSpeed !== 1) {
      track.speed = run.playbackSpeed;
      handle.setSpeed(run.playbackSpeed);
    }
    if (run.isPaused) {
      track.paused = true;
      handle.pause();
    }
    if (run.isReversed) reverseTrack(track);
    if (run.initialSeek !== undefined) seekTrack(track, run.initialSeek);
  }
  tracks.push(track);
  ui.animating.add(node);
  return track;
}

/** Moves a property if its target is another one than before. */
export function setTarget(
  node: UiNode,
  key: PaintKey,
  value: number | Rgba,
  motion: TrackMotion,
): void {
  if (!same(node.targets[key], value)) send(node, key, value, motion);
}

/** Puts the node into another state at once and lets it move back to its targets. */
export function startFrom(
  node: UiNode,
  from: Partial<Paint>,
  motion: TrackMotion,
  run?: Run,
): void {
  for (const key of Object.keys(from) as PaintKey[]) {
    send(node, key, node.targets[key], motion, { from: from[key], run });
  }
}

/** Something will come to an end by itself. */
export const isMoving = (node: UiNode): boolean => {
  const { tracks } = node;
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i]!;
    if (!t.motion.loop && !t.paused && t.speed > 0) return true;
  }
  return false;
};

/** Advances a single track by `dt` seconds immediately (used for sub-frame timeline hand-overs). */
export function advanceTrack(node: UiNode, track: Track, dt: number): void {
  if (!track.handle.isActive() || track.paused || track.speed === 0 || !(dt > 0)) return;
  const delta = dt * track.speed;
  const nextTime = track.reversed ? Math.max(0, track.poolTime - delta) : track.poolTime + delta;
  track.poolTime = nextTime;
  track.poseStep = -2;
  track.handle.seek(nextTime);
  if (!track.isSpring && !track.motion.loop) {
    const total = track.motion.delay + track.motion.duration;
    if ((!track.reversed && nextTime >= total) || (track.reversed && nextTime <= 0)) {
      removeTrack(node, track, !track.reversed);
    }
  }
}
