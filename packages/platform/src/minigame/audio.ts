import { Emitter } from "../emitter";
import type { AudioStreamEvent, PlatformAudioContext, PlatformAudioStream } from "../types";
import type { HostAudioContext, HostInnerAudio } from "./api";
import { localPath } from "./files";

/**
 * Adapts the host's Web Audio context, or returns undefined when it lacks a member effects need. Douyin's
 * typings leave out `destination`, `currentTime`, `state`, `suspend` and `resume`, so they are checked here.
 */
export function adaptAudioContext(
  raw: Partial<HostAudioContext> | undefined,
): (PlatformAudioContext & { close(): Promise<void> }) | undefined {
  if (
    !raw ||
    typeof raw.currentTime !== "number" ||
    typeof raw.state !== "string" ||
    !raw.destination ||
    typeof raw.createGain !== "function" ||
    typeof raw.createBufferSource !== "function" ||
    typeof raw.decodeAudioData !== "function" ||
    typeof raw.suspend !== "function" ||
    typeof raw.resume !== "function"
  ) {
    return undefined;
  }
  const ctx = raw as HostAudioContext;
  const panner = ctx.createStereoPanner?.bind(ctx);
  const compressor = ctx.createDynamicsCompressor?.bind(ctx);
  const filter = ctx.createBiquadFilter?.bind(ctx);
  const delay = ctx.createDelay?.bind(ctx);
  const splitter = ctx.createChannelSplitter?.bind(ctx);
  const merger = ctx.createChannelMerger?.bind(ctx);
  return {
    get currentTime() {
      return ctx.currentTime;
    },
    get state() {
      return ctx.state;
    },
    destination: ctx.destination,
    createGain: () => ctx.createGain(),
    createBufferSource: () => ctx.createBufferSource(),
    ...(panner && { createStereoPanner: panner }),
    ...(compressor && { createDynamicsCompressor: compressor }),
    ...(filter && { createBiquadFilter: filter }),
    ...(delay && { createDelay: delay }),
    ...(splitter && { createChannelSplitter: splitter }),
    ...(merger && { createChannelMerger: merger }),
    // WeChat documents callbacks, Douyin a promise; either may come first, the other is ignored.
    decodeAudioData: (data) =>
      new Promise((resolve, reject) => {
        const fail = (cause: unknown) => reject(new Error("decodeAudioData failed", { cause }));
        const result = ctx.decodeAudioData(data, resolve, fail);
        if (result && typeof result.then === "function") result.then(resolve, fail);
      }),
    suspend: async () => {
      await ctx.suspend();
    },
    resume: async () => {
      await ctx.resume();
    },
    close: async () => {
      await (ctx.close ?? ctx.suspend).call(ctx);
    },
  };
}

export function adaptAudioStream(raw: HostInnerAudio): PlatformAudioStream {
  const events = new Emitter<AudioStreamEvent>();
  const canplay = () => events.emit({ type: "canplay" });
  const ended = () => events.emit({ type: "ended" });
  const error = (e: { readonly errMsg?: string; readonly errCode?: number }) =>
    events.emit({ type: "error", message: e.errMsg ?? `code ${e.errCode}` });
  raw.onCanplay(canplay);
  raw.onEnded(ended);
  raw.onError(error);
  return {
    get src() {
      return raw.src;
    },
    set src(value) {
      raw.src = localPath(value);
    },
    get volume() {
      return raw.volume;
    },
    set volume(value) {
      raw.volume = Math.min(1, Math.max(0, value));
    },
    get loop() {
      return raw.loop;
    },
    set loop(value) {
      raw.loop = value;
    },
    get currentTime() {
      return raw.currentTime;
    },
    get duration() {
      return raw.duration || 0;
    },
    play: () => raw.play(),
    pause: () => raw.pause(),
    stop: () => raw.stop(),
    seek: (seconds) => raw.seek(seconds),
    onEvent: (listener) => events.on(listener),
    destroy() {
      raw.offCanplay(canplay);
      raw.offEnded(ended);
      raw.offError(error);
      events.clear();
      raw.destroy();
    },
  };
}
