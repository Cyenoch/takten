import type { MusicStart, MusicTrack, SoundTrim } from "@takten/audio";

import type { EffectsContext } from "./context";
import { hasClipSample, type MixStop, type OfflineMix } from "./offline";
import { Ramp } from "./ramp";

/** Shortest fade; cutting a wave off at once clicks. */
export const DECLICK_SECONDS = 0.01;

interface Playing {
  readonly options: MusicStart;
  readonly loopEnd: number;
  readonly outputNode: GainNode;
  readonly fade: Ramp;
  readonly volumeNodes: readonly GainNode[];
  readonly volumes: readonly Ramp[];
  sources: readonly AudioBufferSourceNode[];
  onStop?: MixStop;
  startAt: number;
  pausedAt: number | undefined;
}

function stopAndDisconnect(playing: Playing, at: number): void {
  for (const source of playing.sources) {
    source.onended = null;
    source.stop(at);
    source.disconnect();
  }
  // Disconnect cuts the graph at the render cursor, which can precede the scheduled step.
  playing.onStop?.(playing.outputNode.context.currentTime);
}

/** Decoded files that start on the same sample. */
export class DecodedMusic implements MusicTrack {
  readonly duration: number;
  private readonly ctx: EffectsContext;
  private readonly output: AudioNode;
  /** Freed on `stop`. */
  private buffers: readonly AudioBuffer[];
  private retainedBuffers: readonly AudioBuffer[] = [];
  private readonly trims: readonly (SoundTrim | undefined)[];
  private playing: Playing | undefined;

  constructor(
    ctx: EffectsContext,
    output: AudioNode,
    buffers: readonly AudioBuffer[],
    trims: readonly (SoundTrim | undefined)[],
    private readonly offline?: { readonly mix: OfflineMix; readonly paths: readonly string[] },
  ) {
    this.ctx = ctx;
    this.output = output;
    this.buffers = buffers;
    this.trims = trims;
    this.duration = Math.max(...buffers.map(({ duration }, i) => trims[i]?.duration ?? duration));
  }

  get position(): number {
    if (!this.playing) return 0;
    const { options, startAt, loopEnd, pausedAt } = this.playing;
    const played = pausedAt !== undefined ? pausedAt : Math.max(0, this.ctx.currentTime - startAt);
    if (!options.loop || played < loopEnd) return played;
    const { loopStart } = options;
    return loopStart + ((played - loopStart) % (loopEnd - loopStart));
  }

  start(options: MusicStart): void {
    const { ctx } = this;
    const startAt = ctx.currentTime + options.delay;
    // The same for all layers, or one with a longer file would drift out of step.
    const loopEnd = options.loopEnd ?? this.duration;
    const outputNode = ctx.createGain();
    const fade = new Ramp(outputNode.gain, options.fadeIn > 0 ? 0 : 1);
    if (options.fadeIn > 0) fade.moveTo(1, startAt, options.fadeIn);
    outputNode.connect(this.output);
    const volumeNodes: GainNode[] = [];
    const volumes: Ramp[] = [];
    for (let file = 0; file < this.buffers.length; file++) {
      const volumeNode = ctx.createGain();
      volumeNode.connect(outputNode);
      volumeNodes.push(volumeNode);
      volumes.push(new Ramp(volumeNode.gain, options.volumes[file] ?? 1));
    }
    this.retainedBuffers = this.buffers;
    this.buffers = [];
    const playing: Playing = {
      options,
      loopEnd,
      outputNode,
      fade,
      volumeNodes,
      volumes,
      sources: [],
      startAt,
      pausedAt: undefined,
    };
    this.playing = playing;
    playing.sources = this.spawnSources(playing, startAt, 0);
  }

  private spawnSources(
    playing: Playing,
    when: number,
    offsetSec: number,
  ): readonly AudioBufferSourceNode[] {
    const { ctx, retainedBuffers } = this;
    const { options, loopEnd, volumeNodes, outputNode } = playing;
    let sounding = retainedBuffers.length;
    const batch: AudioBufferSourceNode[] = [];
    for (let file = 0; file < retainedBuffers.length; file++) {
      const buffer = retainedBuffers[file]!;
      const source = ctx.createBufferSource();
      const trim = this.trims[file];
      const offset = trim?.start ?? 0;
      source.buffer = buffer;
      source.loop = options.loop;
      source.loopStart = offset + options.loopStart;
      source.loopEnd = offset + loopEnd;
      source.connect(volumeNodes[file]!);
      source.onended = () => {
        source.disconnect();
        if (--sounding > 0) return;
        if (this.playing === playing && playing.sources === batch) {
          for (const v of volumeNodes) v.disconnect();
          outputNode.disconnect();
          options.onEnded();
        }
      };
      const remaining =
        !options.loop && trim?.duration !== undefined
          ? Math.max(0, trim.duration - offsetSec)
          : undefined;
      source.start(when, offset + offsetSec, remaining);
      batch.push(source);
    }
    if (this.offline) {
      const { mix, paths } = this.offline;
      const active = options.loop
        ? paths
        : paths.filter((_, i) =>
            hasClipSample(offsetSec, this.trims[i]?.duration ?? retainedBuffers[i]!.duration),
          );
      playing.onStop = active.length ? mix.music(active, options.loop, when) : undefined;
    }
    return batch;
  }

  setVolume(file: number, volume: number, seconds: number): void {
    this.playing?.volumes[file]?.moveTo(
      volume,
      this.ctx.currentTime,
      Math.max(seconds, DECLICK_SECONDS),
    );
  }

  pause(): void {
    const { playing } = this;
    if (!playing || playing.pausedAt !== undefined) return;
    playing.pausedAt = this.position;
    stopAndDisconnect(playing, this.ctx.currentTime);
    playing.sources = [];
  }

  resume(): void {
    const { playing } = this;
    if (!playing || playing.pausedAt === undefined || this.retainedBuffers.length === 0) return;
    const offsetSec = playing.pausedAt;
    const now = this.ctx.currentTime;
    playing.pausedAt = undefined;
    playing.startAt = now - offsetSec;
    playing.fade.moveTo(1, now, DECLICK_SECONDS);
    playing.sources = this.spawnSources(playing, now, offsetSec);
  }

  stop(fadeSeconds: number, delay: number): void {
    const { playing } = this;
    this.buffers = [];
    this.retainedBuffers = [];
    this.playing = undefined;
    if (!playing) return;
    if (playing.sources.length === 0) {
      for (const v of playing.volumeNodes) v.disconnect();
      playing.outputNode.disconnect();
      return;
    }
    const now = this.ctx.currentTime;
    let at = now + delay;
    let seconds = fadeSeconds;
    if (fadeSeconds < DECLICK_SECONDS) {
      // A clean cut is silent by then, or the beat it lands on would be heard from both sections.
      seconds = DECLICK_SECONDS;
      at = Math.max(now, at - seconds);
    }
    playing.fade.moveTo(0, at, seconds);
    const stopAt = at + seconds;
    let remaining = playing.sources.length;
    for (const source of playing.sources) {
      source.onended = () => {
        source.disconnect();
        if (--remaining > 0) return;
        for (const v of playing.volumeNodes) v.disconnect();
        playing.outputNode.disconnect();
      };
      source.stop(stopAt);
    }
    playing.onStop?.(stopAt);
  }

  seek(seconds: number): void {
    const { playing, retainedBuffers, ctx } = this;
    if (!playing || retainedBuffers.length === 0) return;
    const clamped = Math.max(0, seconds);
    if (playing.pausedAt !== undefined) {
      playing.pausedAt = clamped;
      return;
    }
    const now = ctx.currentTime;
    stopAndDisconnect(playing, now);
    playing.startAt = now - clamped;
    playing.sources = this.spawnSources(playing, now, clamped);
  }
}
