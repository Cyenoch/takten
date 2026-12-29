import { soundTrim } from "@takten/audio";
import {
  prepared,
  prepareScoped,
  PreparationFailure,
  type Preparation,
  type AssetsApi,
  type LoaderBinding,
} from "@takten/assets";
import type {
  SoundProof,
  AudioDevice,
  AudioDeviceHost,
  AudioFeature,
  BusEffect,
  BusId,
  VoiceId,
  VoiceParams,
  VoiceStart,
} from "@takten/audio";
import { logger } from "@takten/log";
import { downloadErrorIn, PlatformError, type DownloadError } from "@takten/platform";
import { Deferred, Effect, Exit, type Fiber, FiberSet, Semaphore, type Scope } from "effect";

import { supportsEffect } from "./busEffects";
import { BusGraph, type BusGain } from "./buses";
import type { EffectsContext } from "./context";
import { DECLICK_SECONDS } from "./music";
import { hasClipSample, type MixStop } from "./offline";
import { canPan, createPanner, type Panner } from "./pan";
import { VoiceEffects, VoiceRoute } from "./voiceEffects";
import { Ramp } from "./ramp";

const log = logger("audio");

export type LoadBytes = (
  path: string,
) => Effect.Effect<Uint8Array<ArrayBuffer>, DownloadError | PlatformError>;

export interface EffectsOptions {
  /** Named in error messages. */
  readonly name: string;
  readonly context: EffectsContext;
  readonly host: AudioDeviceHost;
  readonly onStart?: (id: VoiceId, start: VoiceStart, onset: number) => MixStop | void;
  /** Current stream gains and remaining fades, sampled when constructing each graph. */
  readonly busGains?: readonly BusGain[];
  readonly assets: AssetsApi;
  readonly loadBytes: LoadBytes;
  /** Milliseconds. */
  readonly now: () => number;
  /**
   * Bytes of decoded effects to keep, default unlimited. Beyond it the ones unused for longest are dropped and decoded
   * again when played. Sounds that are playing are never dropped, and files being decoded come on top.
   */
  readonly maxDecodedBytes?: number;
  /** Maximum concurrent `decodeAudioData` calls, default 8. */
  readonly maxConcurrentDecodes?: number;
}

/** A one-shot whose file took longer than this to load is dropped: it no longer matches what is on screen. */
const MAX_LATE_SECONDS = 0.2;

type SoundDecodeError = DownloadError | PlatformError;

interface SoundWaiter {
  onDecoded(buffer: AudioBuffer): void;
  onFailed(error: unknown): void;
}

interface Sound {
  readonly path: string;
  buffer: AudioBuffer | undefined;
  /** Active decode waiting for an AudioBuffer across possible context replacements. */
  deferred: Deferred.Deferred<AudioBuffer, SoundDecodeError> | undefined;
  /** Context currently running the active decode for `deferred`. */
  decodingOn: EffectsContext | undefined;
  readonly waiters: Set<SoundWaiter>;
  /** Voices that play it now. */
  users: number;
  pins: number;
  revision: number;
}

interface ContextDecodes {
  readonly semaphore: Semaphore.Semaphore;
  readonly fibers: Set<Fiber.Fiber<unknown, unknown>>;
}

interface Playing {
  readonly source: AudioBufferSourceNode;
  onStop?: MixStop;
  readonly route: VoiceRoute;
  readonly gain: Ramp;
  /** Factor for the volume. */
  readonly boost: number;
  readonly pan: Panner | undefined;
  readonly pitch: Ramp;
  readonly trim: { readonly gain: Ramp; remaining: number; since: number } | undefined;
}

interface Voice {
  readonly start: VoiceStart;
  readonly onset: number;
  params: VoiceParams;
  waiter?: SoundWaiter;
  /** Undefined while the file is loading. */
  playing: Playing | undefined;
}

const bytesOf = (buffer: AudioBuffer) => buffer.length * buffer.numberOfChannels * 4;

/**
 * Sound effects as decoded buffers on a Web Audio graph, and the loader for assets of kind "sound". Knows nothing about
 * when the output may run: its owner suspends and resumes the context.
 */
export class Effects implements Pick<
  AudioDevice,
  "startVoice" | "setVoice" | "stopVoice" | "setBusGain" | "setBusEffects"
> {
  private readonly options: EffectsOptions;
  private readonly loader: LoaderBinding<Sound>;
  private readonly maxConcurrentDecodes: number;
  private readonly decodes = new WeakMap<EffectsContext, ContextDecodes>();
  private readonly fork: <A, E>(effect: Effect.Effect<A, E>) => void;
  /** The first is the one unused for longest. */
  private readonly sounds = new Map<string, Sound>();
  private readonly voices = new Map<VoiceId, Voice>();
  private decodedBytes = 0;
  private generation = 1;
  private availability = 0;

  suspendPreparation() {
    this.availability++;
  }
  private ctx: EffectsContext;
  private graph: BusGraph;
  private routes: VoiceEffects;
  /** Includes fading voices that have already left the logical voice set. */
  private readonly connected = new Map<AudioBufferSourceNode, () => void>();

  static make(options: EffectsOptions): Effect.Effect<Effects, never, Scope.Scope> {
    return Effect.gen(function* () {
      const fibers = yield* FiberSet.make();
      const runFork = yield* FiberSet.runtime(fibers)<never>();
      const effects = new Effects(options, (effect) => {
        runFork(effect);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => effects.dispose()));
      return effects;
    });
  }

  private constructor(options: EffectsOptions, fork: <A, E>(effect: Effect.Effect<A, E>) => void) {
    this.options = options;
    this.maxConcurrentDecodes = options.maxConcurrentDecodes ?? 8;
    this.fork = fork;
    this.ctx = options.context;
    this.graph = new BusGraph(this.ctx, options.host.busParents, options.busGains);
    this.routes = new VoiceEffects(this.ctx, this.graph);
    this.loader = options.assets.setLoader<Sound, SoundDecodeError>("sound", {
      load: (path) =>
        Effect.gen({ self: this }, function* () {
          const sound = this.ensureSound(path);
          const buffer = yield* Deferred.await(this.load(sound));
          // Loops that were started while the network was gone.
          for (const [id, voice] of this.voices) {
            if (voice.start.path !== path || !voice.start.loop || voice.playing) continue;
            this.begin(id, voice, sound, buffer);
          }
          this.trim();
          return sound;
        }),
      unload: (sound) => {
        this.sounds.delete(sound.path);
        this.free(sound);
      },
      inUse: (sound) => sound.pins > 0 || sound.users > 0 || sound.deferred !== undefined,
    });
  }

  private ensureSound(path: string): Sound {
    let sound = this.sounds.get(path);
    if (!sound) {
      sound = {
        path,
        buffer: undefined,
        deferred: undefined,
        decodingOn: undefined,
        waiters: new Set(),
        users: 0,
        pins: 0,
        revision: 0,
      };
      this.sounds.set(path, sound);
    }
    return sound;
  }

  prepareSounds(
    handles: readonly number[],
    output: "web" | "mini-context",
    active: () => boolean,
  ): Preparation<readonly SoundProof[]> {
    return prepareScoped(
      "sound pool",
      Effect.gen({ self: this }, function* () {
        const generation = this.generation;
        const availability = this.availability;
        const scope = yield* Effect.scope;
        const available = () => active() && this.ctx.state === "running";
        if (!available())
          return yield* new PreparationFailure({
            subject: output,
            reason: "blocked",
            detail: "Audio output needs a running context",
          });
        const { assets, maxDecodedBytes = Infinity } = this.options;
        const sounds = handles.map((handle) => this.ensureSound(assets.nameOf(handle)));
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            for (const sound of sounds) sound.pins++;
          }),
          () =>
            Effect.sync(() => {
              if (this.generation !== generation) return;
              for (const sound of sounds) sound.pins--;
              this.trim();
            }),
        );
        const files = yield* assets.prefetch({
          id: "sound pool",
          revision: String(generation),
          roots: sounds.map((sound) => ({ asset: "sound", path: sound.path })),
        });
        const proofs: SoundProof[] = [];
        for (const [i, sound] of sounds.entries()) {
          if (!sound.buffer)
            yield* Deferred.await(this.load(sound)).pipe(
              Effect.mapError(
                (cause) =>
                  new PreparationFailure({
                    subject: sound.path,
                    reason: "execution",
                    detail: "Sound decode failed",
                    cause,
                  }),
              ),
            );
          if (this.decodedBytes > maxDecodedBytes)
            return yield* new PreparationFailure({
              subject: sound.path,
              reason: "capacity",
              detail: this.decodedBytes + " decoded bytes require more than " + maxDecodedBytes,
            });
          proofs.push({
            kind: "sound",
            handle: handles[i]!,
            output,
            outputGeneration: generation,
            revision: String(sound.revision),
          });
        }
        return prepared(proofs, () => {
          if (scope.state._tag === "Closed") return "scope closed";
          if (this.generation !== generation || this.availability !== availability || !available())
            return "audio output changed";
          const source = files.inspect();
          if (source.kind === "invalidated") return source.reason;
          if (
            sounds.some(
              (sound, i) => !sound.buffer || String(sound.revision) !== proofs[i]!.revision,
            )
          )
            return "decoded buffer changed";
          return undefined;
        });
      }),
    );
  }

  startVoice(id: VoiceId, start: VoiceStart): void {
    // Loads it again if it was released.
    this.loader.get(start.sound);
    if (this.options.assets.byPath("sound", start.path) !== start.sound) {
      throw new Error(`[${this.options.name}] "${start.path}" was never requested as a sound`);
    }
    const sound = this.ensureSound(start.path);
    if (!start.loop && this.ctx.state !== "running") {
      this.options.host.voiceEnded(id);
      return;
    }
    const voice: Voice = {
      start,
      params: start,
      playing: undefined,
      onset: this.ctx.currentTime + (start.delay ?? 0),
    };
    this.voices.set(id, voice);
    if (sound.buffer) this.begin(id, voice, sound, sound.buffer);
    else this.beginWhenLoaded(id, voice, sound);
  }

  setVoice(id: VoiceId, params: VoiceParams, seconds: number): void {
    const voice = this.voices.get(id);
    if (!voice) return;
    const old = voice.params;
    voice.params = params;
    if (!voice.playing) return;
    const now = this.ctx.currentTime;
    const { gain, boost, pan, pitch, trim } = voice.playing;
    if (old.volume !== params.volume) gain.moveTo(params.volume * boost, now, seconds);
    if (old.pan !== params.pan || old.relative !== params.relative)
      pan?.moveTo(params.pan, now, seconds, params.relative);
    voice.playing.route.update(params, old, now, seconds);
    if (old.pitch !== params.pitch) {
      if (trim && now > trim.since) {
        trim.remaining -= pitch.area(trim.since, now);
        trim.since = now;
      }
      pitch.moveTo(params.pitch, now, seconds);
      if (trim) trim.gain.endBy(pitch.timeFor(trim.remaining, trim.since), now, DECLICK_SECONDS);
    }
  }

  stopVoice(id: VoiceId, fadeSeconds: number): void {
    const voice = this.voices.get(id);
    const playing = voice?.playing;
    this.voices.delete(id);
    if (!playing) {
      if (voice?.waiter) this.sounds.get(voice.start.path)?.waiters.delete(voice.waiter);
      return;
    }
    const now = this.ctx.currentTime;
    let stopAt = now;
    if (voice.onset <= now) {
      const fade = Math.max(fadeSeconds, DECLICK_SECONDS);
      playing.gain.moveTo(0, now, fade);
      stopAt += fade;
    }
    playing.source.stop(stopAt);
    playing.onStop?.(stopAt);
  }

  setBusGain(bus: BusId, gain: number, seconds: number): void {
    this.graph.setGain(bus, gain, seconds);
  }

  setBusEffects(bus: BusId, effects: readonly BusEffect[], seconds: number): void {
    this.graph.setEffects(bus, effects, seconds);
  }

  get panMethod(): "stereo" | "split" | "gain-only" {
    return this.ctx.createStereoPanner ? "stereo" : canPan(this.ctx) ? "split" : "gain-only";
  }

  /** Whether the context can play it on voices. */
  supports(feature: Exclude<AudioFeature, "musicEffects" | "musicLayers">): boolean {
    if (feature === "pitch" || feature === "voiceDelay") return true;
    if (feature === "voiceFilter") return !!this.ctx.createBiquadFilter;
    if (feature === "voiceSend") return supportsEffect(this.ctx, "reverb");
    if (feature === "hrtf") return !!this.ctx.createPanner;
    return feature === "pan" ? canPan(this.ctx) : supportsEffect(this.ctx, feature);
  }

  /** The input of a bus, for sounds that do not go through voices. */
  busNode(bus: BusId): AudioNode {
    return this.graph.input(bus);
  }

  /** Decodes a file without keeping it, bounded per context by a decode `Semaphore`. */
  decode(path: string, ctx?: EffectsContext): Effect.Effect<AudioBuffer, SoundDecodeError> {
    return Effect.withFiber((fiber) => {
      const target = ctx ?? this.ctx;
      const state = this.decodesOf(target);
      state.fibers.add(fiber);
      return this.options.loadBytes(path).pipe(
        Effect.flatMap((bytes) =>
          state.semaphore.withPermits(1)(
            Effect.tryPromise({
              // Decoding detaches the buffer it is given, which may be the caller's cache.
              try: () => target.decodeAudioData(bytes.slice().buffer),
              catch: (cause) =>
                new PlatformError({
                  detail: `[${this.options.name}] failed to decode "${path}": ${cause instanceof Error ? cause.message : String(cause)}`,
                  cause,
                }),
            }),
          ),
        ),
        Effect.ensuring(Effect.sync(() => void state.fibers.delete(fiber))),
      );
    });
  }

  /**
   * Keep pending asset requests alive across context loss. The mixer will restore supported
   * effects and surviving loops after the backend publishes the new output.
   */
  replaceContext(context: EffectsContext): void {
    if (context === this.ctx) return;
    const old = this.ctx;
    this.generation++;
    this.ctx = context;
    this.interruptDecodes(old);
    this.disconnectGraph();
    this.graph = new BusGraph(context, this.options.host.busParents, this.options.busGains);
    this.routes = new VoiceEffects(context, this.graph);
    const wanted = new Set<Sound>();
    for (const voice of this.voices.values()) {
      const sound = this.sounds.get(voice.start.path);
      if (voice.start.loop && sound) wanted.add(sound);
    }
    this.voices.clear();
    this.decodedBytes = 0;
    for (const sound of this.sounds.values()) {
      sound.users = 0;
      sound.pins = 0;
      sound.waiters.clear();
      if (sound.buffer || sound.deferred) wanted.add(sound);
      sound.buffer = undefined;
    }
    // Give active loops first use of the new context's decode slots.
    for (const sound of wanted) this.preload(sound);
  }

  dispose(): void {
    this.generation++;
    this.interruptDecodes(this.ctx);
    this.disconnectGraph();
    this.voices.clear();
    this.loader.release();
    this.sounds.clear();
  }

  private disconnectGraph() {
    for (const [source, release] of this.connected) {
      source.stop();
      release();
    }
    this.graph.dispose();
  }

  private decodesOf(ctx: EffectsContext): ContextDecodes {
    let state = this.decodes.get(ctx);
    if (!state) {
      state = {
        semaphore: Semaphore.makeUnsafe(this.maxConcurrentDecodes),
        fibers: new Set(),
      };
      this.decodes.set(ctx, state);
    }
    return state;
  }

  private interruptDecodes(ctx: EffectsContext): void {
    const state = this.decodes.get(ctx);
    if (!state) return;
    this.decodes.delete(ctx);
    for (const fiber of Array.from(state.fibers)) {
      fiber.interruptUnsafe();
    }
  }

  private beginWhenLoaded(id: VoiceId, voice: Voice, sound: Sound): void {
    const { now, assets } = this.options;
    const requestedAt = now();
    const waiter: SoundWaiter = {
      onDecoded: (buffer) => {
        sound.waiters.delete(waiter);
        if (this.voices.get(id) !== voice || voice.playing) return;
        const late = now() - requestedAt > (MAX_LATE_SECONDS + (voice.start.delay ?? 0)) * 1000;
        if (!voice.start.loop && (late || this.ctx.state !== "running")) this.end(id);
        else this.begin(id, voice, sound, buffer);
      },
      // Whoever started the load reports the error.
      onFailed: (error) => {
        // The assets try again, and a loop still makes sense then.
        if (voice.start.loop && downloadErrorIn(error)?.passing) return;
        sound.waiters.delete(waiter);
        if (this.voices.get(id) === voice) this.end(id);
      },
    };
    voice.waiter = waiter;
    sound.waiters.add(waiter);
    // If Assets already considers this handle loaded (its buffer was trimmed for memory), decode outside Assets.
    if (!sound.deferred && assets.status(voice.start.sound).state !== "pending") {
      this.preload(sound);
    }
  }

  private begin(id: VoiceId, voice: Voice, sound: Sound, buffer: AudioBuffer): void {
    try {
      this.connect(id, voice, sound, buffer);
    } catch (error) {
      try {
        if (voice.playing) this.connected.get(voice.playing.source)?.();
      } finally {
        this.end(id);
      }
      throw error;
    }
  }

  private connect(id: VoiceId, voice: Voice, sound: Sound, buffer: AudioBuffer): void {
    const { ctx } = this;
    const { volume, pan, pitch } = voice.params;
    const { from, loop, path } = voice.start;
    const trim = soundTrim(this.options.host.levels[path], buffer.duration);
    const duration = loop ? undefined : voice.start.duration;
    const playable = trim?.duration ?? buffer.duration;
    const position = loop
      ? (this.options.host.loopPosition?.(id, playable) ?? from) % playable
      : from;
    const offset = position + (trim?.start ?? 0);
    const rest = trim && !loop ? Math.max(0, trim.duration - from) : undefined;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    const gainNode = ctx.createGain();
    const panner = createPanner(ctx, gainNode, buffer.numberOfChannels, pan, voice.params.relative);
    // Panning takes 3 dB off a mono sound in the centre. It is to be as loud there as a stereo one.
    const boost =
      panner && !voice.params.relative && buffer.numberOfChannels === 1 ? Math.SQRT2 : 1;
    const now = ctx.currentTime;
    const onset = Math.max(now, voice.onset);
    const trimNode = duration === undefined ? undefined : ctx.createGain();
    const rate = new Ramp(source.playbackRate, pitch);
    const envelope =
      trimNode && duration !== undefined
        ? {
            gain: new Ramp(trimNode.gain, 1),
            remaining: Math.max(0, Math.min(duration, buffer.duration - offset)),
            since: onset,
          }
        : undefined;
    const route = new VoiceRoute(
      this.routes,
      panner?.output ?? gainNode,
      voice.start.bus,
      voice.params,
    );
    voice.playing = {
      route,
      source,
      gain: new Ramp(gainNode.gain, volume * boost),
      boost,
      pan: panner,
      pitch: rate,
      trim: envelope,
    };
    voice.waiter = undefined;
    this.touch(sound);
    sound.users++;
    const release = () => {
      this.connected.delete(source);
      sound.users--;
      source.onended = null;
      source.disconnect();
      trimNode?.disconnect();
      if (panner) gainNode.disconnect();
      route.disconnect();
    };
    this.connected.set(source, release);
    if (trimNode) {
      source.connect(trimNode);
      trimNode.connect(gainNode);
    } else source.connect(gainNode);
    source.onended = () => {
      if (!this.connected.has(source)) return;
      release();
      this.trim();
      if (this.voices.get(id) === voice) this.end(id);
    };
    if (trim) {
      source.loopStart = trim.start;
      source.loopEnd = trim.start + trim.duration;
    }
    // Without a piece it ends by itself, but not only after the silence behind it.
    const span = duration ?? rest;
    source.start(onset, offset, span);
    if (
      this.options.onStart &&
      span !== 0 &&
      (loop || hasClipSample(offset, buffer.duration, pitch))
    ) {
      const onStop = this.options.onStart(id, voice.start, onset);
      if (onStop) voice.playing.onStop = onStop;
    }
    if (envelope)
      envelope.gain.endBy(rate.timeFor(envelope.remaining, onset), now, DECLICK_SECONDS);
  }

  private end(id: VoiceId): void {
    this.voices.delete(id);
    this.options.host.voiceEnded(id);
  }

  /** Resolves once the sound is decoded, also if the context is replaced meanwhile. */
  private load(sound: Sound): Deferred.Deferred<AudioBuffer, SoundDecodeError> {
    const deferred = (sound.deferred ??= Deferred.makeUnsafe());
    const { ctx } = this;
    if (sound.decodingOn === ctx) return deferred;
    sound.decodingOn = ctx;
    this.fork(
      this.decode(sound.path, ctx).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (this.ctx !== ctx) return;
            sound.decodingOn = undefined;
            sound.deferred = undefined;
            try {
              if (Exit.isSuccess(exit)) {
                const buffer = exit.value;
                sound.revision++;
                sound.buffer = buffer;
                this.decodedBytes += bytesOf(buffer);
                this.touch(sound);
                this.notify(sound, (waiter) => waiter.onDecoded(buffer));
                // Waiting voices must claim the buffer before it can be evicted.
                this.trim();
              } else {
                const failure = Exit.findErrorOption(exit);
                const cause = failure._tag === "Some" ? failure.value : exit.cause;
                this.notify(sound, (waiter) => waiter.onFailed(cause));
              }
            } finally {
              Deferred.doneUnsafe(deferred, exit);
            }
          }),
        ),
      ),
    );
    return deferred;
  }

  private notify(sound: Sound, deliver: (waiter: SoundWaiter) => void) {
    for (const waiter of Array.from(sound.waiters)) {
      try {
        deliver(waiter);
      } catch (error) {
        log.error("cannot settle a voice for {path}", { path: sound.path, error });
      }
    }
  }

  /** Loads a sound outside the asset registry, which reports only the first load. */
  private preload(sound: Sound): Deferred.Deferred<AudioBuffer, SoundDecodeError> {
    const reported = sound.deferred !== undefined;
    const deferred = this.load(sound);
    if (!reported) {
      this.fork(
        Deferred.await(deferred).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              log.error("cannot decode {path} again", { path: sound.path, error });
            }),
          ),
        ),
      );
    }
    return deferred;
  }

  private touch(sound: Sound): void {
    if (this.sounds.delete(sound.path)) this.sounds.set(sound.path, sound);
  }

  private free(sound: Sound): void {
    if (sound.buffer) this.decodedBytes -= bytesOf(sound.buffer);
    sound.buffer = undefined;
  }

  private trim(): void {
    const { maxDecodedBytes = Infinity } = this.options;
    if (this.decodedBytes <= maxDecodedBytes) return;
    for (const sound of this.sounds.values()) {
      if (!sound.buffer || sound.users > 0 || sound.pins > 0) continue;
      this.free(sound);
      if (this.decodedBytes <= maxDecodedBytes) return;
    }
  }
}
