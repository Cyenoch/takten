import { v2 } from "@takten/math";
import { easeFns, type EaseFn } from "@takten/tween";

import { MAX_LAYERS, PENDING_START, type LayerStack, type LayerView } from "./components";

export interface LayerStart {
  readonly source: number;
  readonly time: number;
  readonly rate: number;
  readonly fadeSteps: number;
  readonly ease: number;
  /** Fades from what the fields hold now instead of from the layers below. */
  readonly capture?: boolean | undefined;
}

/** Forgets the `count` oldest layers. */
export function dropBottom(l: LayerStack, count: number): void {
  if (count === 0) return;
  for (let i = count; i < l.depth; i++) {
    const to = i - count;
    l.source.set(to, l.source.get(i));
    l.time.set(to, l.time.get(i));
    l.rate.set(to, l.rate.get(i));
    l.fadeLength.set(to, l.fadeLength.get(i));
    l.fadeElapsed.set(to, l.fadeElapsed.get(i));
    l.fadeEase.set(to, l.fadeEase.get(i));
  }
  l.depth -= count;
}

/** Starts a layer on top of the others. */
export function pushLayer(l: LayerStack, start: LayerStart): void {
  const fadeSteps = start.capture ? 0 : start.fadeSteps;
  if (fadeSteps === 0) {
    l.depth = 0;
    l.captureLength = start.capture ? start.fadeSteps : 0;
    l.captureElapsed = 0;
    l.captureEase = start.ease;
  }
  // The one on top was never shown, so there is nothing to fade from.
  else if (l.depth > 0 && l.pending === PENDING_START) l.depth--;
  if (l.depth === MAX_LAYERS) dropBottom(l, 1);
  const i = l.depth++;
  l.source.set(i, start.source);
  l.time.set(i, start.time);
  l.rate.set(i, start.rate);
  l.fadeLength.set(i, fadeSteps);
  l.fadeElapsed.set(i, 0);
  l.fadeEase.set(i, start.ease);
  l.pending = PENDING_START;
  l.ended = false;
}

/** Moves every crossfade on by one step and drops the layers that are completely covered. */
export function advanceFades(l: LayerStack, steps: number, keepCovered = false): number {
  if (steps === 0) return 0;
  let covered = 0;
  for (let i = 1; i < l.depth; i++) {
    const elapsed = l.fadeElapsed.get(i) + steps;
    l.fadeElapsed.set(i, Math.min(elapsed, l.fadeLength.get(i)));
    if (elapsed >= l.fadeLength.get(i)) covered = i;
  }
  if (!keepCovered) dropBottom(l, covered);
  if (l.captureElapsed < l.captureLength)
    l.captureElapsed = Math.min(l.captureElapsed + steps, l.captureLength);
  else l.captureLength = l.captureElapsed = 0;
  return covered;
}

/** Release a fully covered layer after the display sampler has retained its final interval. */
export function releaseCovered(l: LayerStack) {
  for (let i = l.depth - 1; i > 0; i--) {
    if (l.fadeElapsed.get(i) < l.fadeLength.get(i)) continue;
    dropBottom(l, i);
    return;
  }
}

/** The first step of the newest crossfade, for a layer that started after the others had been moved on. */
export function beginFade(l: LayerStack, keepCovered = false): boolean {
  const top = l.depth - 1;
  if (top === 0) {
    if (l.captureLength > 0) l.captureElapsed = 1;
    return false;
  }
  l.fadeElapsed.set(top, 1);
  if (l.fadeLength.get(top) > 1) return false;
  if (!keepCovered) dropBottom(l, top);
  return keepCovered;
}

const easedShare = (ease: number, elapsed: number, length: number): number =>
  v2.clamp((easeFns[ease] as EaseFn)(elapsed / length), 0, 1);

/** Share of the pose over what was captured; 1 without a capture. */
export const captureShare = (l: LayerView, rewind = 0): number =>
  l.captureLength === 0
    ? 1
    : easedShare(l.captureEase, Math.max(0, l.captureElapsed - rewind), l.captureLength);

/** Share of every layer in the pose, adding up to 1. */
export function layerWeights(l: LayerView, out: number[], rewind = 0): number[] {
  let left = 1;
  for (let i = l.depth - 1; i >= 0; i--) {
    let cover = 1;
    if (i > 0) {
      cover = easedShare(
        l.fadeEase.get(i),
        Math.max(0, l.fadeElapsed.get(i) - rewind),
        l.fadeLength.get(i),
      );
    }
    out[i] = left * cover;
    left *= 1 - cover;
  }
  out.length = l.depth;
  return out;
}
