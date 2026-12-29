import type { VoiceId, VoiceStart } from "@takten/audio";
import { Context } from "effect";
import type { EffectsContext } from "./context";

export const MIX_RATE = 48_000;
const QUANTUM = 128;
// Web Audio's DynamicsCompressorNode has a 6 ms lookahead on the master bus.
const LOOKAHEAD = (6 * MIX_RATE) / 1000;

// WebKit and Chromium round source boundaries up after snapping to 1/1024 of a frame.
function sampleFrame(seconds: number) {
  return Math.ceil(Math.round(seconds * MIX_RATE * 1024) / 1024);
}

// At normal speed a clip offset selects the nearest decoded frame.
export function hasClipSample(offset: number, end: number, rate = 1) {
  return rate === 1 ? Math.round(offset * MIX_RATE) < Math.round(end * MIX_RATE) : offset < end;
}

export type MixOnset =
  | ({ readonly kind: "sound"; readonly voice: VoiceId } & VoiceStart & MixTime)
  | ({
      readonly kind: "music";
      readonly paths: readonly string[];
      readonly loop: boolean;
    } & MixTime);

interface MixTime {
  readonly step: number;
  readonly sample: number;
}

export type MixStop = (at: number) => void;

/** Supplied by controlled play for one App. Only the web backend constructs the device. */
export class OfflineAudio extends Context.Service<OfflineAudio, OfflineMix>()(
  "@takten/audio-webaudio/OfflineAudio",
) {}

/** Drive the ordinary Web Audio graph forward between fixed-step game frames. */
export class OfflineMix {
  private context?: OfflineAudioContext;
  private rendering?: Promise<AudioBuffer>;
  private readonly pending: Promise<unknown>[] = [];
  private readonly starts = new Set<MixOnset>();
  private step = 0;

  constructor(
    private readonly stepRate: number,
    readonly samples: number,
  ) {}

  get onsets(): readonly MixOnset[] {
    return [...this.starts];
  }

  get seconds() {
    return this.step / this.stepRate;
  }

  open(): EffectsContext {
    if (this.context) throw new Error("[audio-webaudio] offline output already open");
    const ctx = new OfflineAudioContext(2, this.samples + LOOKAHEAD, MIX_RATE);
    this.context = ctx;
    const scheduledTime = () => this.seconds;
    // A suspended offline graph accepts scheduling. Its hardware cursor is quantum-aligned,
    // whereas sources, ramps and music positions belong to the exact game clock.
    return {
      get currentTime() {
        return scheduledTime();
      },
      get state() {
        return ctx.state === "closed" ? "closed" : "running";
      },
      sampleRate: ctx.sampleRate,
      destination: ctx.destination,
      createGain: () => ctx.createGain(),
      createBufferSource: () => ctx.createBufferSource(),
      createStereoPanner: () => ctx.createStereoPanner(),
      createPanner: () => ctx.createPanner(),
      createDynamicsCompressor: () => ctx.createDynamicsCompressor(),
      createBiquadFilter: () => ctx.createBiquadFilter(),
      createDelay: (seconds) => ctx.createDelay(seconds),
      createChannelSplitter: (outputs) => ctx.createChannelSplitter(outputs),
      createChannelMerger: (inputs) => ctx.createChannelMerger(inputs),
      decodeAudioData: (data) => ctx.decodeAudioData(data),
    };
  }

  /** A source contributes only within [start, stop) and before the movie's last frame ends. */
  private record(onset: MixOnset): MixStop | undefined {
    if (onset.sample >= this.samples) return;
    this.starts.add(onset);
    return (at) => {
      if (sampleFrame(at) <= onset.sample) this.starts.delete(onset);
    };
  }

  sound(voice: VoiceId, start: VoiceStart, at: number) {
    return this.record({
      kind: "sound",
      voice,
      ...start,
      step: this.step,
      sample: sampleFrame(at),
    });
  }

  music(paths: readonly string[], loop: boolean, at: number) {
    return this.record({
      kind: "music",
      paths,
      loop,
      step: this.step,
      sample: sampleFrame(at),
    });
  }

  /** Music opens outside Assets and may immediately request the next section. */
  loading(track: Promise<unknown>) {
    this.pending.push(track);
  }

  async settle() {
    while (this.pending.length) await Promise.all(this.pending.splice(0));
  }

  private get output() {
    if (!this.context) throw new Error("[movie] the game must use webAudio() to render sound");
    return this.context;
  }

  private async resume() {
    if (!this.rendering) this.rendering = this.output.startRendering();
    else await this.output.resume();
  }

  async advance(step: number) {
    await this.settle();
    const ctx = this.output;
    const quantum = Math.floor((step * MIX_RATE) / (QUANTUM * this.stepRate));
    const at = (quantum * QUANTUM) / MIX_RATE;
    if (at > ctx.currentTime) {
      const paused = ctx.suspend(at);
      await this.resume();
      await paused;
    }
    this.step = step;
  }

  async finish() {
    await this.settle();
    await this.resume();
    const rendered = await this.rendering!;
    return {
      left: rendered.getChannelData(0).subarray(LOOKAHEAD),
      right: rendered.getChannelData(1).subarray(LOOKAHEAD),
      onsets: this.onsets,
    };
  }
}
