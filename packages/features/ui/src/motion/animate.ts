import { untrack } from "@takten/signals";

import { toHex, type Rgba } from "../color";
import { markPaint, type PaintKey, type UiNode } from "../node";
import { restyle } from "../restyle";
import { resolveTransition, type Style, type Timing } from "../style";
import type { MotionToken } from "../theme";
import { Run, type Playback } from "./run";
import { advanceTrack, trackOf, type TrackMotion } from "./track";

/** Properties that only change the picture, so moving them never runs the layout. */
export type AnimatedKey =
  | "x"
  | "y"
  | "scale"
  | "scaleX"
  | "scaleY"
  | "rotate"
  | "reveal"
  | "opacity"
  | "radius"
  | "background"
  | "borderColor"
  | "color"
  | "outlineColor"
  | "outlineWidth"
  | "outlineOffset";

export type AnimateTo = {
  readonly [K in AnimatedKey]?:
    Style[K] | undefined | readonly [from: NonNullable<Style[K]>, to: Style[K] | undefined];
};

export type AnimateOptions = Timing & {
  /** Per second, e.g. of the finger that let go. Default: as fast as it is now. Only springs use it. */
  readonly velocity?: { readonly [K in AnimatedKey]?: number };
  /** Repeats, always in the same direction or back and forth, until the property is animated again. */
  readonly loop?: "restart" | "alternate";
  /** Seconds from one node to the next, or the delay of each. */
  readonly stagger?: number | ((index: number, count: number) => number);
};

export type Animate = (to: AnimateTo, options?: MotionToken | AnimateOptions) => Playback;

/** @internal Runs `fn` once the node has a style to start from. */
export function whenStyled(node: UiNode, run: Run, fn: (motionless: boolean) => void): void {
  if (node.disposed) {
    run.started(node);
    run.settled(false);
    return;
  }
  if (node.styled) {
    fn(false);
    return;
  }
  run.started(node);
  node.queued.push(() => {
    const plays = !node.disposed && run.ended !== "stop";
    if (plays) fn(run.ended === "finish");
    run.settled(plays);
  });
}

/** @internal */
export function timingOf(node: UiNode, options: MotionToken | AnimateOptions): TrackMotion {
  const spec = typeof options === "string" ? { duration: options } : options;
  const motion = resolveTransition({ duration: "normal", ...spec }, node.theme.current());
  const { loop } = spec as AnimateOptions;
  if (!loop) return motion;
  if (motion.spring || motion.duration <= 0) {
    throw new Error(`[ui] a loop needs an ease and a duration above 0 (${node.name} ${node.id})`);
  }
  return { ...motion, loop };
}

function freeze(node: UiNode, keys: readonly PaintKey[]): void {
  const kept: Record<string, unknown> = { ...node.sources.animated };
  for (const key of keys) {
    const value = node.paint[key];
    kept[key] = typeof value === "number" ? value : toHex(value as Rgba);
    Object.assign(node.targets, { [key]: value });
  }
  node.sources.animated = kept;
  // So that children and an exit that follows know.
  untrack(() => restyle(node));
}

function launch(
  node: UiNode,
  to: AnimateTo,
  motion: TrackMotion,
  velocity: AnimateOptions["velocity"],
  run: Run,
): void {
  const ends: Record<string, unknown> = { ...node.sources.animated };
  const starts: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(to)) {
    const [from, end] = Array.isArray(value) ? value : [undefined, value];
    ends[key] = end;
    if (from !== undefined) starts[key] = from;
  }
  node.sources.animated = ends;
  const keys = new Set(Object.keys(to));
  untrack(() => restyle(node, { keys, starts, motion, velocity: velocity ?? {}, run }));
  markPaint(node);
}

/**
 * Like `node.animate`, also for several nodes, one after another with `stagger`. Options can be just the name of a
 * motion token.
 */
export function animate(
  target: UiNode | readonly UiNode[],
  to: AnimateTo,
  options: MotionToken | AnimateOptions = {},
): Playback {
  const nodes = Array.isArray(target) ? (target as readonly UiNode[]) : [target as UiNode];
  return play(nodes, to, options, 0);
}

/** @internal `soon`: how far into the frame that comes next it starts. */
export function play(
  nodes: readonly UiNode[],
  to: AnimateTo,
  options: MotionToken | AnimateOptions,
  soon: number,
  whole?: object,
): Run {
  const run = new Run(freeze, whole);
  const { stagger = 0, velocity } = typeof options === "string" ? {} : options;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const wait = typeof stagger === "number" ? stagger * i : stagger(i, nodes.length);
    whenStyled(node, run, (motionless) => {
      const motion = timingOf(node, options);
      const timed = motionless
        ? { ...motion, duration: 0, delay: 0, loop: undefined }
        : { ...motion, delay: motion.delay + wait + soon };
      // What it takes over from goes on until then.
      for (const key of Object.keys(to) as AnimatedKey[]) {
        const track = trackOf(node, key);
        if (track && soon > 0 && track.speed > 0) advanceTrack(node, track, soon / track.speed);
      }
      launch(node, to, timed, velocity, run);
    });
  }
  run.settled(true);
  return run;
}

type DirectNumericPaintKey =
  "x" | "y" | "rotate" | "scale" | "scaleX" | "scaleY" | "opacity" | "reveal";

function isDirectNumericPaintKey(key: string): key is DirectNumericPaintKey {
  return (
    key === "x" ||
    key === "y" ||
    key === "rotate" ||
    key === "scale" ||
    key === "scaleX" ||
    key === "scaleY" ||
    key === "opacity" ||
    key === "reveal"
  );
}

const NOOP = (): void => {};
let settledPromise: Promise<boolean> | undefined;
const SETTLED_PLAYBACK: Playback = {
  get finished(): Promise<boolean> {
    return (settledPromise ??= Promise.resolve(true));
  },
  pause: NOOP,
  resume: NOOP,
  setSpeed: NOOP,
  seek: NOOP,
  reverse: NOOP,
  finish: NOOP,
  stop: NOOP,
  cancel: NOOP,
};

function tryDirectInstantAnimate(node: UiNode, to: AnimateTo): boolean {
  if (!node.styled || node.disposed || node.sources.debug || node.sources.placed) return false;
  for (const key in to) {
    if (!Object.hasOwn(to, key)) continue;
    if (!isDirectNumericPaintKey(key)) return false;
    const val = to[key];
    if (typeof val !== "number") return false;
    if (trackOf(node, key) !== undefined) return false;
  }
  const animated = (node.sources.animated ??= {}) as Record<string, unknown>;
  const resolved = node.resolved as Record<string, unknown>;
  let changed = false;
  for (const key in to) {
    if (!Object.hasOwn(to, key)) continue;
    const k = key as DirectNumericPaintKey;
    const val = to[k] as number;
    animated[k] = val;
    resolved[k] = val;
    if (node.paint[k] !== val || node.targets[k] !== val) {
      node.paint[k] = val;
      node.targets[k] = val;
      changed = true;
    }
  }
  if (changed) markPaint(node);
  return true;
}

export function animateNode(
  this: UiNode,
  to: AnimateTo,
  options: MotionToken | AnimateOptions = {},
): Playback {
  if (options === "none" && tryDirectInstantAnimate(this, to)) return SETTLED_PLAYBACK;
  return play([this], to, options, 0);
}
