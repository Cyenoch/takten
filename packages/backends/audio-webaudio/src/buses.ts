import type { AudioDeviceHost, BusEffect, BusId } from "@takten/audio";

import { createEffect, createReverb, type EffectNode } from "./busEffects";
import type { EffectsContext } from "./context";
import { Ramp } from "./ramp";

const GLIDE_SECONDS = 0.03;

export interface BusGain {
  readonly gain: number;
  readonly to: number;
  readonly seconds: number;
}

interface Bus {
  /** What feeds the bus connects here: input, effects, fader, parent. */
  readonly input: GainNode;
  readonly fader: GainNode;
  readonly gain: Ramp;
  effects: readonly BusEffect[];
  chain: readonly EffectNode[];
  reverb?: EffectNode;
}

/** The buses as a Web Audio graph, with a limiter behind the master. */
export class BusGraph {
  private readonly ctx: EffectsContext;
  private readonly buses: readonly Bus[];
  private readonly output: AudioNode;

  constructor(
    ctx: EffectsContext,
    parents: AudioDeviceHost["busParents"],
    gains?: readonly BusGain[],
  ) {
    this.ctx = ctx;
    this.buses = parents.map((_, id) => {
      const input = ctx.createGain();
      const fader = ctx.createGain();
      input.connect(fader);
      const state = gains?.[id];
      const gain = new Ramp(fader.gain, state?.gain ?? 1);
      if (state && state.seconds > 0) gain.moveTo(state.to, ctx.currentTime, state.seconds);
      return { input, fader, gain, effects: [], chain: [] };
    });
    parents.forEach((parent, id) => {
      if (id > 0) this.at(id as BusId).fader.connect(this.at(parent).input);
    });
    const master = this.at(0 as BusId).fader;
    const limiter = ctx.createDynamicsCompressor?.();
    if (limiter) {
      // Many effects at once would otherwise clip.
      limiter.threshold.value = -6;
      limiter.knee.value = 4;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.15;
      master.connect(limiter);
    }
    this.output = limiter ?? master;
    this.output.connect(ctx.destination);
  }

  input(bus: BusId): AudioNode {
    return this.at(bus).input;
  }

  wetInput(id: BusId): AudioNode {
    const bus = this.at(id);
    if (!bus.reverb) {
      bus.reverb = createReverb(this.ctx, { type: "reverb", seconds: 1.2, wet: 1 }, true);
      bus.reverb.output.connect(bus.input);
    }
    return bus.reverb.input;
  }

  setGain(bus: BusId, gain: number, seconds: number): void {
    this.at(bus).gain.moveTo(gain, this.ctx.currentTime, Math.max(seconds, GLIDE_SECONDS));
  }

  setEffects(id: BusId, effects: readonly BusEffect[], seconds: number): void {
    const bus = this.at(id);
    const old = bus.effects;
    bus.effects = effects;
    if (effects.length === old.length && effects.every(({ type }, i) => type === old[i]?.type)) {
      const now = this.ctx.currentTime;
      const glide = Math.max(seconds, GLIDE_SECONDS);
      effects.forEach((effect, i) => bus.chain[i]?.set(effect, now, glide));
      return;
    }
    bus.input.disconnect();
    for (const node of bus.chain) node.dispose();
    bus.chain = effects.map((effect) => createEffect(this.ctx, effect));
    let last: AudioNode = bus.input;
    for (const node of bus.chain) {
      last.connect(node.input);
      last = node.output;
    }
    last.connect(bus.fader);
  }

  dispose(): void {
    for (const bus of this.buses) {
      bus.reverb?.dispose();
      for (const effect of bus.chain) effect.dispose();
      bus.input.disconnect();
      bus.fader.disconnect();
    }
    this.output.disconnect();
  }

  private at(bus: BusId): Bus {
    const found = this.buses[bus];
    if (!found) throw new Error(`[audio-webaudio] no bus has id ${bus}`);
    return found;
  }
}
