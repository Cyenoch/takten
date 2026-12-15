import { onCleanup, read, signal, untrack, type Reactive, type ReadSignal } from "@takten/signals";
import type { TypewriterRevealEffect } from "@takten/text";
import {
  easings,
  validateSpringOptions,
  type MotionHandle,
  type SpringHandle,
  type SpringOptions,
} from "@takten/tween";

import { useUi } from "../create";
import type { Rgba } from "../color";
import { markPaint, type Paint, type PaintKey, type UiNode } from "../node";
import { resolveColor, resolveTransition, type Color, type Timing } from "../style";
import { setVisibleCharacters, textLayoutOf, type UiTextNode } from "../text";
import type { MotionToken } from "../theme";
import { whenStyled, timingOf } from "./animate";
import { Ending, Run, type Playback } from "./run";
import { quantizedEase, send, type TrackMotion } from "./track";

/**
 * Pushes a node out of its state and lets it come back. Effects have properties of their own, so they go together
 * with hover styles, `animate` and layout transitions, and the first frame already shows them at their strongest.
 */
function kick(node: UiNode, run: Run, from: () => Partial<Paint>, motion: TrackMotion): void {
  whenStyled(node, run, (motionless) => {
    if (motionless) return;
    for (const [key, value] of Object.entries(from()) as [PaintKey, number | Rgba][]) {
      const rest = node.targets[key];
      send(node, key, rest, motion, { from: value, before: rest, run });
    }
  });
}

function effectRun(start: (run: Run) => void): Playback {
  const run = new Run();
  untrack(() => start(run));
  run.settled(true);
  return run;
}

function effectMotion(
  node: UiNode,
  options: Timing & { readonly spring?: SpringOptions | boolean },
): TrackMotion {
  const { duration = 0.35, delay = 0, fps = 0, ease, bounce = 0.5, spring } = options;
  if (typeof spring === "object") {
    validateSpringOptions(spring, "[ui]");
    const base = timingOf(node, { duration, delay, fps, ease: "linear" });
    return { ...base, spring };
  }
  if (spring === false) {
    return timingOf(node, { duration, delay, fps, ease: ease ?? "quadOut" });
  }
  return timingOf(node, { duration, delay, fps, ...(ease ? { ease } : { bounce }) });
}

export type PopOptions = Timing & {
  /** How large it is at first. Default 1.25; below 1 it pops up from small. */
  readonly scale?: number;
  /** Independent horizontal scale at peak. Animates `scaleX` natively. */
  readonly scaleX?: number;
  /** Independent vertical scale at peak. Animates `scaleY` natively. */
  readonly scaleY?: number;
  /** Explicit spring parameters, `true` for default spring, or `false` to disable spring. */
  readonly spring?: SpringOptions | boolean;
};

/** Suddenly larger, then back with a swing: for something gained, counted up or selected. */
export function pop(node: UiNode, options: PopOptions = {}): Playback {
  const { scale, scaleX, scaleY } = options;
  if (scaleX === undefined && scaleY === undefined) {
    const uniform = scale ?? 1.25;
    if (!Number.isFinite(uniform)) {
      throw new Error(`[ui] pop scale must be finite, got ${uniform}`);
    }
    return effectRun((run) => {
      whenStyled(node, run, (motionless) => {
        if (motionless) return;
        const motion = effectMotion(node, options);
        const rest = node.targets.zoom;
        send(node, "zoom", rest, motion, { from: rest * uniform, before: rest, run });
      });
    });
  }
  const base = scale ?? 1;
  const sx = scaleX ?? base;
  const sy = scaleY ?? base;
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
    throw new Error(`[ui] pop scaleX/scaleY must be finite, got (${sx}, ${sy})`);
  }
  return effectRun((run) => {
    whenStyled(node, run, (motionless) => {
      if (motionless) return;
      const motion = effectMotion(node, options);
      const restX = node.targets.scaleX;
      const restY = node.targets.scaleY;
      send(node, "scaleX", restX, motion, { from: restX * sx, before: restX, run });
      send(node, "scaleY", restY, motion, { from: restY * sy, before: restY, run });
    });
  });
}

export type SquashPopOptions = Timing & {
  /** Volume-preserving squash intensity (> -1). Default 0.25 (`scaleX = 1.25, scaleY = 0.8`). */
  readonly amount?: number;
  /** Explicit spring parameters, `true` for default spring, or `false` to disable spring. */
  readonly spring?: SpringOptions | boolean;
};

/** Volume-preserving anisotropic squash and stretch (`scaleX * scaleY === restX * restY`) settling to rest. */
export function squashPop(node: UiNode, options: SquashPopOptions = {}): Playback {
  const amount = options.amount ?? 0.25;
  if (!Number.isFinite(amount) || amount <= -1) {
    throw new Error(`[ui] squashPop amount must be finite and > -1, got ${amount}`);
  }
  return effectRun((run) => {
    whenStyled(node, run, (motionless) => {
      if (motionless || amount === 0) return;
      const motion = effectMotion(node, options);
      const restX = node.targets.scaleX;
      const restY = node.targets.scaleY;
      const factor = 1 + amount;
      const trackX = send(node, "scaleX", restX, motion, {
        from: restX * factor,
        before: restX,
        run,
      });
      const trackY = send(node, "scaleY", restY, motion, {
        from: restY / factor,
        before: restY,
        run,
      });
      if (trackX !== undefined && trackY !== undefined) {
        trackX.linkedTrack = trackY;
        trackX.linkedRestX = restX || 1;
        trackX.linkedRestY = restY || 1;
        trackY.pairedSource = trackX;
      }
    });
  });
}

export interface ShakeOptions {
  /** How far at first, sideways. Default 8. */
  readonly x?: number;
  readonly y?: number;
  /** Radians. */
  readonly rotate?: number;
  /** Seconds until it has nearly died down. Default 0.4. */
  readonly duration?: number;
  /** Swings per second. Default 12. */
  readonly frequency?: number;
  readonly fps?: number;
}

/** For a wrong input, damage or something that cannot be afforded. */
export function shake(node: UiNode, options: ShakeOptions = {}): Playback {
  const { x = 8, y = 0, rotate = 0, duration = 0.4, frequency = 12, fps = 0 } = options;
  const swing = (speed: number): Timing => {
    const period = 1 / (frequency * speed);
    // 3 time constants leave 5 %.
    const damping = Math.min(1, (3 * period) / (2 * Math.PI * duration));
    return { duration: period, bounce: 1 - damping, fps };
  };
  return effectRun((run) => {
    if (x !== 0) kick(node, run, () => ({ shakeX: x }), timingOf(node, swing(1)));
    // Not in step with the other direction, or it would move along a line.
    if (y !== 0) kick(node, run, () => ({ shakeY: y }), timingOf(node, swing(1.3)));
    if (rotate !== 0) kick(node, run, () => ({ shakeRotate: rotate }), timingOf(node, swing(0.8)));
  });
}

export type FlashOptions = Timing & {
  /** Default white. An opacity ("danger/60") leaves some of the picture. */
  readonly color?: Color;
};

/** The node and everything in it lights up in one colour and returns: for a hit, a heal or a new entry. */
export function flash(node: UiNode, options: FlashOptions = {}): Playback {
  const { color = 0xffffff, ...timing } = options;
  // Bright for some frames, then gone quickly.
  const hit: Timing = { duration: 0.2, ease: "quadIn" };
  return effectRun((run) =>
    kick(
      node,
      run,
      () => ({ flash: resolveColor(color, node.theme.current()) }),
      timingOf(node, { ...hit, ...timing } as Timing),
    ),
  );
}

/**
 * A number that runs after another one: `const shown = animated(coins)`, then
 * `Text(() => Math.round(shown()), { tabularNumbers: true })`. It starts with the value there is.
 */
export function animated(
  value: Reactive<number>,
  transition: MotionToken | Timing = "slow",
): ReadSignal<number> {
  const ui = useUi();
  const now = signal(untrack(() => read(value)));
  let handle: MotionHandle | undefined;
  let isSpring = false;
  let target = now.peek();
  let fps = 0;
  let delay = 0;
  let elapsed = 0;
  let poseStep = -1;
  const setNow = (v: number) => {
    if (isSpring && fps > 0 && handle?.isActive()) {
      const active = elapsed - delay;
      if (active > 0) {
        const step = Math.floor(active * fps);
        if (step === poseStep) return;
        poseStep = step;
      }
    }
    now.set(v);
  };
  const follow = (to: number) => {
    target = to;
    const motion = resolveTransition(transition, ui.theme.peek());
    const from = now.peek();
    if (motion.duration + Math.max(0, motion.delay) <= 0) {
      handle?.stop();
      handle = undefined;
      now.set(to);
      return;
    }
    fps = motion.fps;
    delay = motion.delay;
    elapsed = 0;
    poseStep = -1;
    const precision = Math.max(1e-9, Math.abs(to - from) * 1e-3);
    if (motion.spring && isSpring && handle?.isActive()) {
      (handle as SpringHandle).retarget(to, motion.spring);
      return;
    }
    const velocity = isSpring && handle?.isActive() ? (handle as SpringHandle).velocity : 0;
    handle?.stop();
    if (motion.spring) {
      isSpring = true;
      handle = ui.motionPool.spring(from, to, setNow, {
        frequency: motion.spring.frequency,
        damping: motion.spring.damping,
        velocity,
        delay: motion.delay,
        precision,
      });
    } else {
      isSpring = false;
      const baseEase = typeof motion.ease === "function" ? motion.ease : easings[motion.ease];
      const ease =
        motion.fps > 0 && motion.duration > 0
          ? quantizedEase(baseEase, motion.duration, motion.fps)
          : motion.ease;
      handle = ui.motionPool.to(from, to, setNow, {
        duration: motion.duration,
        ease,
        delay: motion.delay,
      });
    }
  };
  const stopFrame = ui.onFrame((dt) => {
    const scale = ui.timeScale.peek();
    const scaledDt =
      Number.isFinite(dt) && dt > 0 && Number.isFinite(scale) && scale > 0 ? dt * scale : 0;
    if (isSpring && fps > 0 && handle?.isActive() && scaledDt > 0) elapsed += scaledDt;
    const to = untrack(() => read(value));
    if (to !== target) follow(to);
  });
  onCleanup(() => {
    stopFrame();
    handle?.stop();
    handle = undefined;
  });
  return now;
}

export interface TypewriterOptions {
  /** Characters per second. Default 40. */
  readonly speed?: number;
  /** Seconds to wait after a character, e.g. 0.25 after a full stop. */
  readonly pause?: (character: string) => number;
  /** For a sound. Not called for spaces, nor for what `finish` shows at once. */
  readonly onCharacter?: (character: string) => void;
  /** Per-glyph reveal effect (`"none" | "fade" | "pop" | "drop"`). Defaults to the node's `revealEffect`. */
  readonly revealEffect?: TypewriterRevealEffect;
  /** Per-glyph reveal animation duration in seconds. Defaults to the node's `revealDuration`. */
  readonly revealDuration?: number;
}

const typing = new WeakMap<UiTextNode, Playback>();

/** Shows a text character by character. `finish` shows the rest, for a player who taps. */
export function typewriter(node: UiTextNode, options: TypewriterOptions = {}): Playback {
  typing.get(node)?.stop();
  const { speed = 40, pause, onCharacter, revealEffect, revealDuration } = options;
  if (revealDuration !== undefined && (!Number.isFinite(revealDuration) || revealDuration < 0)) {
    throw new RangeError(
      `[ui] typewriter revealDuration must be finite and >= 0, got ${revealDuration}`,
    );
  }
  const { ui, text } = node;
  if (revealEffect !== undefined) text.revealEffect = revealEffect;
  if (revealDuration !== undefined) text.revealDuration = revealDuration;
  const ending = new Ending();
  let shown = 0;
  let wait = 0;
  let paused = false;
  let rate = 1;
  let reversed = false;
  let done = false;
  let tailRemaining: number | undefined;
  const tailDuration = (): number => (text.revealEffect !== "none" ? text.revealDuration : 0);
  const show = (characters: number) => setVisibleCharacters(node, characters);
  const end = (arrived: boolean) => {
    if (done) return;
    done = true;
    tailRemaining = undefined;
    stopFrames();
    ending.settle(arrived);
  };
  const completeForward = (contentLength: number) => {
    show(text.revealEffect !== "none" ? contentLength : -1);
    const tail = tailDuration();
    if (tail > 0) {
      tailRemaining = tail;
    } else {
      end(true);
    }
  };
  const stepForward = () => {
    const { glyphs, text: content } = textLayoutOf(node);
    while (wait <= 0) {
      const next = glyphs.reduce(
        (at, g) => (g.start >= shown && g.start < at ? g.start : at),
        Infinity,
      );
      if (next === Infinity) {
        completeForward(content.length);
        return;
      }
      const after = glyphs.reduce(
        (at, g) => (g.start > next && g.start < at ? g.start : at),
        content.length,
      );
      const character = content.slice(next, after);
      shown = after;
      show(shown);
      if (character.trim() !== "") onCharacter?.(character);
      if (after === content.length) {
        completeForward(content.length);
        return;
      }
      wait += 1 / speed + (pause?.(character) ?? 0);
    }
  };
  const stepBackward = () => {
    const { glyphs } = textLayoutOf(node);
    while (wait <= 0) {
      if (shown === 0) {
        end(true);
        return;
      }
      let prevStart = 0;
      for (let i = 0; i < glyphs.length; i++) {
        const start = glyphs[i]!.start;
        if (start < shown && start > prevStart) prevStart = start;
      }
      shown = prevStart;
      show(shown);
      if (shown === 0) {
        end(true);
        return;
      }
      wait += 1 / speed;
    }
  };
  const stopFrames = ui.onFrame((dt) => {
    if (node.disposed) {
      end(false);
      return;
    }
    const rawScale = ui.timeScale.peek();
    const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 0;
    const rawDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    const scaledDt = rawDt * scale;
    if (text.revealStarts && text.revealStarts.size > 0) {
      const shift = paused ? rawDt : rawDt - scaledDt;
      if (shift !== 0) {
        for (const [k, v] of text.revealStarts) text.revealStarts.set(k, v + shift);
      }
    }
    if (!node.styled || paused || scaledDt <= 0) return;
    if (tailRemaining !== undefined) {
      tailRemaining -= scaledDt;
      if (tailRemaining <= 0) end(true);
      return;
    }
    if (rate === 0) return;
    wait -= scaledDt * rate;
    if (reversed) stepBackward();
    else stepForward();
  });
  show(0);
  const playback: Playback = {
    get finished() {
      return ending.finished;
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    setSpeed(nextRate: number) {
      if (!Number.isFinite(nextRate) || nextRate < 0) {
        throw new Error(`[ui] playback speed must be a finite number >= 0, got ${nextRate}`);
      }
      rate = nextRate;
    },
    seek(time: number) {
      if (!Number.isFinite(time)) {
        throw new Error(`[ui] seek time must be a finite number, got ${time}`);
      }
      if (done || !node.styled) return;
      const target = Math.max(0, time);
      const { glyphs, text: content } = textLayoutOf(node);
      let elapsed = 0;
      let lastRevealElapsed = 0;
      let count = 0;
      let cursor = 0;
      const revealStamps: [number, number][] = [];
      while (cursor < content.length) {
        const next = glyphs.reduce(
          (at, g) => (g.start >= cursor && g.start < at ? g.start : at),
          Infinity,
        );
        if (next === Infinity) break;
        const after = glyphs.reduce(
          (at, g) => (g.start > next && g.start < at ? g.start : at),
          content.length,
        );
        const char = content.slice(next, after);
        if (elapsed > target) break;
        revealStamps.push([next, ui.time - (target - elapsed)]);
        lastRevealElapsed = elapsed;
        count = after;
        cursor = after;
        elapsed += 1 / speed + (pause?.(char) ?? 0);
      }
      shown = count;
      wait = 0;
      if (text.revealEffect !== "none") {
        const starts = (text.revealStarts ??= new Map());
        starts.clear();
        for (const [offset, stamp] of revealStamps) starts.set(offset, stamp);
        text.visibleCharacters = count >= content.length ? content.length : count;
        text.revealVersion++;
        markPaint(node);
        const tail = tailDuration();
        if (count >= content.length && tail > 0) {
          const left = lastRevealElapsed + tail - target;
          if (left <= 0) end(true);
          else tailRemaining = left;
        } else {
          tailRemaining = undefined;
        }
      } else {
        tailRemaining = undefined;
        show(count >= content.length ? -1 : count);
      }
    },
    reverse() {
      if (done) return;
      tailRemaining = undefined;
      if (shown === -1 && node.styled) shown = textLayoutOf(node).text.length;
      reversed = !reversed;
    },
    finish() {
      if (typing.get(node) !== playback) return;
      show(reversed ? 0 : -1);
      end(true);
    },
    stop: () => end(false),
    cancel: () => end(false),
  };
  typing.set(node, playback);
  return playback;
}
