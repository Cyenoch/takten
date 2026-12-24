import type { BusEffect } from "@takten/audio";

import type { EffectsContext } from "./context";
import { Ramp } from "./ramp";

export interface EffectNode {
  readonly input: AudioNode;
  readonly output: AudioNode;
  /** `effect` has the type it was created with. */
  set(effect: BusEffect, now: number, seconds: number): void;
  dispose(): void;
}

type EffectOf<T extends BusEffect["type"]> = Extract<BusEffect, { readonly type: T }>;

export function supportsEffect(ctx: EffectsContext, type: BusEffect["type"]): boolean {
  switch (type) {
    case "lowpass":
    case "highpass":
      return !!ctx.createBiquadFilter;
    case "delay":
      return !!ctx.createDelay;
    case "reverb":
      return !!ctx.createDelay && !!ctx.createBiquadFilter;
    case "compressor":
      return !!ctx.createDynamicsCompressor;
  }
}

export function createEffect(ctx: EffectsContext, effect: BusEffect): EffectNode {
  switch (effect.type) {
    case "lowpass":
    case "highpass":
      return createFilter(ctx, effect);
    case "delay":
      return createEcho(ctx, effect);
    case "reverb":
      return createReverb(ctx, effect);
    case "compressor":
      return createCompressor(ctx, effect);
  }
}

/** What is asked for was checked with `supportsEffect`. */
function need<T>(node: T | undefined): T {
  if (!node) throw new Error("[audio-webaudio] the host cannot play this effect");
  return node;
}

/** In dB. At this value a filter has no bump at its corner. */
const FLAT = -3;

function createFilter(ctx: EffectsContext, effect: EffectOf<"lowpass" | "highpass">): EffectNode {
  const node = need(ctx.createBiquadFilter?.());
  node.type = effect.type;
  const frequency = new Ramp(node.frequency, effect.frequency, true);
  const resonance = new Ramp(node.Q, effect.resonance ?? FLAT);
  return {
    input: node,
    output: node,
    set(next, now, seconds) {
      const to = next as typeof effect;
      frequency.moveTo(to.frequency, now, seconds);
      resonance.moveTo(to.resonance ?? FLAT, now, seconds);
    },
    dispose: () => node.disconnect(),
  };
}

function createEcho(ctx: EffectsContext, effect: EffectOf<"delay">): EffectNode {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const line = need(ctx.createDelay?.(2));
  const back = ctx.createGain();
  const level = ctx.createGain();
  const time = new Ramp(line.delayTime, effect.seconds);
  const feedback = new Ramp(back.gain, effect.feedback ?? 0.4);
  const wet = new Ramp(level.gain, effect.wet ?? 0.4);
  input.connect(output);
  input.connect(line);
  line.connect(back).connect(line);
  line.connect(level).connect(output);
  return {
    input,
    output,
    set(next, now, seconds) {
      const to = next as typeof effect;
      time.moveTo(to.seconds, now, seconds);
      feedback.moveTo(to.feedback ?? 0.4, now, seconds);
      wet.moveTo(to.wet ?? 0.4, now, seconds);
    },
    dispose: () => [input, output, line, back, level].forEach((node) => node.disconnect()),
  };
}

/** Seconds; no two share a divisor, so their echoes do not pile up into a tone. */
const LINES = [0.0297, 0.0371, 0.0411, 0.0437, 0.0503, 0.0557, 0.0617, 0.0683];
const MEAN_LINE = LINES.reduce((sum, line) => sum + line) / LINES.length;
const DAMPING = 5000;

/**
 * A feedback delay network: eight delay lines that feed each other, each turned down so that all fall by 60 dB in the
 * given time. Made of plain nodes because WeChat has no convolver, and so that it sounds the same everywhere.
 */
export function createReverb(
  ctx: EffectsContext,
  effect: EffectOf<"reverb">,
  wetOnly = false,
): EffectNode {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const level = ctx.createGain();
  // What every line gets from all the others. With this factor the exchange neither adds nor loses energy.
  const exchange = ctx.createGain();
  exchange.gain.value = -2 / LINES.length;
  const merger = ctx.createChannelMerger?.(2);
  const decayOf = (seconds: number, line: number) => 10 ** ((-3 * line) / seconds);
  // A long reverb piles up more sound than a short one; this makes `wet` mean the same for both.
  const levelOf = ({ seconds, wet = 0.3 }: EffectOf<"reverb">) =>
    wet * Math.sqrt(1 - decayOf(seconds, MEAN_LINE) ** 2);
  const lines = LINES.map((length, i) => {
    const line = need(ctx.createDelay?.(1));
    line.delayTime.value = length;
    const filter = need(ctx.createBiquadFilter?.());
    filter.type = "lowpass";
    filter.Q.value = FLAT;
    const loss = ctx.createGain();
    input.connect(line);
    line.connect(filter).connect(loss).connect(line);
    loss.connect(exchange).connect(line);
    if (merger) loss.connect(merger, 0, i % 2);
    else loss.connect(level);
    return {
      length,
      nodes: [line, filter, loss],
      damping: new Ramp(filter.frequency, effect.damping ?? DAMPING, true),
      decay: new Ramp(loss.gain, decayOf(effect.seconds, length)),
    };
  });
  const wet = new Ramp(level.gain, levelOf(effect));
  merger?.connect(level);
  if (!wetOnly) input.connect(output);
  level.connect(output);
  return {
    input,
    output,
    set(next, now, seconds) {
      const to = next as typeof effect;
      wet.moveTo(levelOf(to), now, seconds);
      for (const { length, damping, decay } of lines) {
        damping.moveTo(to.damping ?? DAMPING, now, seconds);
        decay.moveTo(decayOf(to.seconds, length), now, seconds);
      }
    },
    dispose() {
      for (const node of [input, output, level, exchange, ...lines.flatMap((l) => l.nodes)]) {
        node.disconnect();
      }
      merger?.disconnect();
    },
  };
}

function createCompressor(ctx: EffectsContext, effect: EffectOf<"compressor">): EffectNode {
  const node = need(ctx.createDynamicsCompressor?.());
  node.knee.value = 6;
  const threshold = new Ramp(node.threshold, effect.threshold ?? -24);
  const ratio = new Ramp(node.ratio, effect.ratio ?? 4);
  const attack = new Ramp(node.attack, effect.attack ?? 0.003);
  const release = new Ramp(node.release, effect.release ?? 0.25);
  return {
    input: node,
    output: node,
    set(next, now, seconds) {
      const to = next as typeof effect;
      threshold.moveTo(to.threshold ?? -24, now, seconds);
      ratio.moveTo(to.ratio ?? 4, now, seconds);
      attack.moveTo(to.attack ?? 0.003, now, seconds);
      release.moveTo(to.release ?? 0.25, now, seconds);
    },
    dispose: () => node.disconnect(),
  };
}
