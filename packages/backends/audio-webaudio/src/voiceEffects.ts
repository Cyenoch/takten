import type { BusId, VoiceParams } from "@takten/audio";
import type { BusGraph } from "./buses";
import { supportsEffect } from "./busEffects";
import type { EffectsContext } from "./context";
import { Ramp } from "./ramp";

interface FilterPair {
  readonly low: BiquadFilterNode;
  readonly high: BiquadFilterNode;
  readonly lowHz: Ramp;
  readonly highHz: Ramp;
}
interface Send {
  readonly node: GainNode;
  readonly gain: Ramp;
}

/** One pool per context. No automation or audio connection survives a checkout. */
export class VoiceEffects {
  private readonly filters: FilterPair[] = [];
  private readonly sends: Send[] = [];
  readonly nyquist: number;
  constructor(
    readonly ctx: EffectsContext,
    readonly graph: BusGraph,
  ) {
    this.nyquist = (ctx.sampleRate ?? 44100) / 2;
  }

  takeFilters(lowHz: number, highHz: number) {
    let pair = this.filters.pop();
    if (pair) {
      pair.lowHz.reset(lowHz);
      pair.highHz.reset(highHz);
    } else {
      const low = this.ctx.createBiquadFilter!();
      const high = this.ctx.createBiquadFilter!();
      low.type = "lowpass";
      high.type = "highpass";
      low.Q.value = high.Q.value = -3;
      pair = {
        low,
        high,
        lowHz: new Ramp(low.frequency, lowHz),
        highHz: new Ramp(high.frequency, highHz),
      };
    }
    pair.low.connect(pair.high);
    return pair;
  }

  takeSend(amount: number, bus: BusId) {
    let send = this.sends.pop();
    if (send) send.gain.reset(amount);
    else {
      const node = this.ctx.createGain();
      send = { node, gain: new Ramp(node.gain, amount) };
    }
    send.node.connect(this.graph.wetInput(bus));
    return send;
  }

  release(filters?: FilterPair, send?: Send) {
    if (filters) {
      filters.low.disconnect();
      filters.high.disconnect();
      this.filters.push(filters);
    }
    if (send) {
      send.node.disconnect();
      this.sends.push(send);
    }
  }
}

/** Both paths enter the same bus so its mute, effects and ancestors apply once. */
export class VoiceRoute {
  private filters?: FilterPair;
  private send?: Send;
  constructor(
    private readonly pool: VoiceEffects,
    private readonly input: AudioNode,
    private readonly bus: BusId,
    params: VoiceParams,
  ) {
    input.connect(pool.graph.input(bus));
    this.update(params, undefined, 0, 0);
  }

  update(params: VoiceParams, old: VoiceParams | undefined, now: number, seconds: number) {
    const { pool, bus, input } = this;
    const low = Math.min(pool.nyquist, params.lowpassHz ?? pool.nyquist);
    const high = Math.min(pool.nyquist, params.highpassHz ?? 0);
    if (this.filters) {
      if (params.lowpassHz !== old?.lowpassHz) this.filters.lowHz.moveTo(low, now, seconds);
      if (params.highpassHz !== old?.highpassHz) this.filters.highHz.moveTo(high, now, seconds);
    } else if ((params.lowpassHz || params.highpassHz) && pool.ctx.createBiquadFilter) {
      const filters = (this.filters = pool.takeFilters(old ? pool.nyquist : low, old ? 0 : high));
      input.disconnect();
      input.connect(filters.low);
      filters.high.connect(pool.graph.input(bus));
      if (this.send) filters.high.connect(this.send.node);
      if (old) {
        filters.lowHz.moveTo(low, now, seconds);
        filters.highHz.moveTo(high, now, seconds);
      }
    }
    const wet = params.reverbSend ?? 0;
    if (this.send) {
      if (params.reverbSend !== old?.reverbSend) this.send.gain.moveTo(wet, now, seconds);
    } else if (wet && supportsEffect(pool.ctx, "reverb")) {
      this.send = pool.takeSend(old ? 0 : wet, bus);
      (this.filters?.high ?? input).connect(this.send.node);
      if (old) this.send.gain.moveTo(wet, now, seconds);
    }
  }

  disconnect() {
    this.input.disconnect();
    this.pool.release(this.filters, this.send);
  }
}
