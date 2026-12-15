import type { GlyphPose, TextEffect, TextGradient, TypewriterRevealEffect } from "./contract";

export const DEFAULT_REVEAL_DURATION = 0.12;
const REVEAL_EFFECTS: readonly TypewriterRevealEffect[] = ["none", "fade", "pop", "drop"];

/** Samples an RGB color along `gradient` at normalized `t` in `[0, 1]`. Zero allocations. */
export function sampleGradientColor(
  gradient: Pick<TextGradient, "from" | "to">,
  t: number,
): number {
  const u = Number.isFinite(t) ? (t <= 0 ? 0 : t >= 1 ? 1 : t) : t > 0 ? 1 : 0;
  const r0 = (gradient.from >>> 16) & 0xff;
  const g0 = (gradient.from >>> 8) & 0xff;
  const b0 = gradient.from & 0xff;
  const r1 = (gradient.to >>> 16) & 0xff;
  const g1 = (gradient.to >>> 8) & 0xff;
  const b1 = gradient.to & 0xff;
  const r = Math.round(r0 + (r1 - r0) * u);
  const g = Math.round(g0 + (g1 - g0) * u);
  const b = Math.round(b0 + (b1 - b0) * u);
  return (r << 16) | (g << 8) | b;
}

/** Mutates `pose` in place for a per-glyph typewriter reveal at normalized `progress` in `[0, 1]`. */
export function applyTypewriterReveal(
  pose: GlyphPose,
  progress: number,
  effect: TypewriterRevealEffect,
  size = 16,
): void {
  const p = Number.isFinite(progress)
    ? progress <= 0
      ? 0
      : progress >= 1
        ? 1
        : progress
    : progress > 0
      ? 1
      : 0;
  if (p >= 1) return;
  if (effect === "none") {
    pose.alpha = 0;
    return;
  }
  pose.alpha *= p;
  if (effect === "pop") {
    const u = p - 1;
    pose.scale *= 0.5 + 0.5 * (1 + 4 * u * u * u + 3 * u * u);
  } else if (effect === "drop") {
    const inv = 1 - p;
    pose.y -= inv * inv * inv * (size * 0.35);
  }
}

const TURN = Math.PI * 2;

/** 0..1, the same for the same inputs. */
function noise(a: number, b: number): number {
  let h = Math.imul(a + 1, 0x9e3779b1) ^ Math.imul(b + 1, 0x85ebca77);
  h = Math.imul(h ^ (h >>> 15), 0xc2b2ae3d);
  return ((h ^ (h >>> 13)) >>> 0) / 0x100000000;
}

/** Fully saturated colour; `hue` in turns. */
function hueColor(hue: number): number {
  const channel = (offset: number) => {
    const k = (((hue + offset) % 1) + 1) % 1;
    return Math.round(255 * Math.min(1, Math.max(0, Math.abs(k * 6 - 3) - 1)));
  };
  return (channel(0) << 16) | (channel(2 / 3) << 8) | channel(1 / 3);
}

/** Distances (`amp`) are parts of the font size, `freq` and `rate` are per second. */
export const BUILTIN_EFFECTS: Readonly<Record<string, TextEffect>> = {
  wave(pose, { index, time, size }, { amp = 0.15, freq = 1, spread = 0.08 }) {
    pose.y += Math.sin((time * freq - index * spread) * TURN) * amp * size;
  },
  /** Jumps `rate` times a second and holds in between. */
  shake(pose, { index, time, size }, { amp = 0.06, rate = 20 }) {
    const beat = Math.floor(time * rate);
    const angle = noise(index * 2, beat) * TURN;
    const distance = noise(index * 2 + 1, beat) * amp * size;
    pose.x += Math.cos(angle) * distance;
    pose.y += Math.sin(angle) * distance;
  },
  tornado(pose, { index, time, size }, { radius = 0.12, freq = 1, spread = 0.08 }) {
    const angle = (time * freq - index * spread) * TURN;
    pose.x += Math.cos(angle) * radius * size;
    pose.y += Math.sin(angle) * radius * size;
  },
  rainbow(pose, { index, time }, { freq = 0.3, spread = 0.05 }) {
    pose.color = hueColor(time * freq - index * spread);
  },
  pulse(pose, { time }, { amp = 0.12, freq = 1.5, alpha = 1 }) {
    const t = 0.5 - 0.5 * Math.cos(time * freq * TURN);
    pose.scale *= 1 + amp * t;
    pose.alpha *= 1 + (alpha - 1) * t;
  },
  /** Fades out from character `start` over `length` characters. */
  fade(pose, { index }, { start = 0, length = 10 }) {
    pose.alpha *= Math.min(1, Math.max(0, 1 - (index - start) / Math.max(1, length)));
  },
  /** Per-glyph typewriter reveal over `revealDuration` (default `0.12` s). */
  reveal(pose, { index, size, time }, args) {
    const speed = args.speed ?? 30;
    const delay = args.delay ?? 0;
    const duration = args.revealDuration ?? args.duration ?? DEFAULT_REVEAL_DURATION;
    const start = delay + (speed > 0 ? index / speed : 0);
    const elapsed = time - start;
    const progress = duration > 0 ? elapsed / duration : elapsed >= 0 ? 1 : 0;
    const modeIndex = Math.trunc(args.mode ?? args.effect ?? 1);
    const effect = REVEAL_EFFECTS[modeIndex] ?? "fade";
    applyTypewriterReveal(pose, progress, effect, size);
  },
};
