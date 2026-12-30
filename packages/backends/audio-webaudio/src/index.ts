import { Assets } from "@takten/assets";
import {
  DEFAULT_BUSES,
  soundTrim,
  type AudioBackend,
  type AudioDevice,
  type AudioFeature,
  type BusEffect,
  type BusId,
  type MusicTrack,
  type SoundLevels,
  type VoiceId,
  type VoiceParams,
  type VoiceStart,
} from "@takten/audio";
import { logger } from "@takten/log";
import { listenScoped, Platform, retryDownload, type RetrySignals } from "@takten/platform";
import { Effect, FiberSet, Option, SubscriptionRef } from "effect";

import { Effects, type LoadBytes } from "./effects";
import { DecodedMusic } from "./music";
import { OfflineAudio, type OfflineMix } from "./offline";
import type { EffectsContext } from "./context";

export type { EffectsContext } from "./context";
export { OfflineAudio, OfflineMix, MIX_RATE, type MixOnset } from "./offline";
export { Effects, type EffectsOptions, type LoadBytes } from "./effects";

const log = logger("audio");

export interface WebAudioOptions {
  /** Reads a sound file; defaults to `Platform.fetchBytes` from Context. */
  readonly loadBytes?: LoadBytes;
  /** Default: `new AudioContext()`. */
  readonly createContext?: () => AudioContext;
  /** Where user gestures arrive. Default: `window`. */
  readonly gestures?: EventTarget;
  /** Tells whether the page is hidden. Default: `document`. */
  readonly page?: EventTarget & { readonly hidden: boolean };
  /** Maximum concurrent `decodeAudioData` calls, default 8. */
  readonly maxConcurrentDecodes?: number;
}

const GESTURES = ["pointerdown", "pointerup", "touchend", "keydown"] as const;

const listenEventTarget = (
  target: EventTarget,
  type: string,
  listener: () => void,
  options?: AddEventListenerOptions,
) =>
  listenScoped((cb) => {
    target.addEventListener(type, cb, options);
    return () => target.removeEventListener(type, cb, options);
  }, listener);

/**
 * Web Audio output.
 *
 * - Effects are decoded once and kept. Music is decoded too, because only buffer sources loop without a gap at exact loop
 *   points; its buffer is freed when the track stops. A minute of stereo music takes about 22 MB while it plays, which
 *   suits browsers. Mini games stream it instead: `@takten/audio-minigame`.
 * - Browsers keep audio locked until the user touches the page. The first gesture unlocks it, and later ones resume it
 *   after a phone call. While nothing can be heard, one-shot sounds are dropped (they would all play at once on
 *   resume); loops and music start and become audible on resume.
 * - A hidden page suspends all output and resumes where it was.
 */
export function webAudio(
  options: WebAudioOptions & { readonly loadBytes: LoadBytes },
): AudioBackend<never, Assets>;
export function webAudio(options?: WebAudioOptions): AudioBackend<never, Assets | Platform>;
export function webAudio(options: WebAudioOptions = {}): AudioBackend<never, Assets | Platform> {
  return {
    name: "webaudio",
    capabilities: { deterministic: false, rollback: false, presentationOnly: true },
    create: (host) =>
      Effect.gen(function* () {
        const assets = yield* Assets;
        const maybePlatform = yield* Effect.serviceOption(Platform);
        const platform = Option.getOrUndefined(maybePlatform);
        const loadBytes = options.loadBytes ?? platform?.fetchBytes;
        if (!loadBytes) {
          return yield* Effect.die(
            new Error("[audio-webaudio] needs Platform in Context or options.loadBytes"),
          );
        }
        const mix = Option.getOrUndefined(yield* Effect.serviceOption(OfflineAudio));
        const makeEffects = (context: EffectsContext) =>
          Effects.make({
            name: "audio-webaudio",
            context,
            host,
            assets,
            loadBytes:
              platform?.prepareAsset && !options.loadBytes
                ? (path) => platform.prepareAsset!(path).pipe(Effect.andThen(() => loadBytes(path)))
                : loadBytes,
            now: mix ? () => mix.seconds * 1000 : () => performance.now(),
            ...(mix && {
              onStart: (id: VoiceId, start: VoiceStart, at: number) => mix.sound(id, start, at),
            }),
            ...(options.maxConcurrentDecodes !== undefined && {
              maxConcurrentDecodes: options.maxConcurrentDecodes,
            }),
          });
        if (mix) {
          const context = mix.open();
          const effects = yield* makeEffects(context);
          const runMusic = yield* FiberSet.makeRuntimePromise();
          return new WebAudioDevice(context, effects, host.levels, runMusic, { mix });
        }

        const gestures = options.gestures ?? window;
        const page = options.page ?? document;
        let closed = false;
        const ctx = yield* Effect.acquireRelease(
          Effect.sync(() => options.createContext?.() ?? new AudioContext()),
          (audioCtx) =>
            Effect.suspend(() => {
              closed = true;
              return Effect.promise(() => audioCtx.close()).pipe(
                Effect.catch((error) => Effect.sync(() => logStateError(error))),
              );
            }),
        );
        const effects = yield* makeEffects(ctx);
        const hiddenRef = yield* SubscriptionRef.make(page.hidden);
        const onlineRef = platform?.online ?? (yield* SubscriptionRef.make(true));
        const signals: RetrySignals = {
          hidden: platform?.hidden ?? hiddenRef,
          online: onlineRef,
        };
        const musicFibers = yield* FiberSet.make();
        const runFork = yield* FiberSet.runtime(musicFibers)<never>();
        const runMusic = yield* FiberSet.runtimePromise(musicFibers)<never>();

        let unlocked = false;
        let timelineSuspended = false;
        let pendingResume: Promise<boolean> | undefined;
        const syncRunning = (resumeAfterSuspend = false) => {
          if (closed) return Promise.resolve(false);
          // A context that already runs needed no gesture (the browser trusts the site).
          if (ctx.state === "running") unlocked = true;
          if (page.hidden || timelineSuspended) {
            pendingResume = undefined;
            effects.suspendPreparation();
            ctx.suspend().catch(logStateError);
            return Promise.resolve(false);
          }
          if (!unlocked) return Promise.resolve(false);
          if (pendingResume) return pendingResume;
          // A queued suspend may still report "running" when the user auditions again.
          if (!resumeAfterSuspend && ctx.state === "running") return Promise.resolve(true);
          const resume: Promise<boolean> = ctx.resume().then(
            () => {
              if (pendingResume !== resume) return false;
              pendingResume = undefined;
              return !closed && !page.hidden && !timelineSuspended && ctx.state === "running";
            },
            (error) => {
              if (pendingResume === resume) pendingResume = undefined;
              logStateError(error);
              return false;
            },
          );
          pendingResume = resume;
          return resume;
        };
        const unlock = () => {
          if (closed) return;
          unlocked = true;
          if (!page.hidden && !timelineSuspended) syncRunning();
        };

        for (const type of GESTURES) {
          yield* listenEventTarget(gestures, type, unlock, { capture: true, passive: true });
        }
        yield* listenEventTarget(page, "visibilitychange", () => {
          runFork(SubscriptionRef.set(hiddenRef, page.hidden));
          syncRunning(!page.hidden);
        });
        syncRunning();

        return new WebAudioDevice(ctx, effects, host.levels, runMusic, {
          page,
          signals,
          setTimelineSuspended(suspended) {
            timelineSuspended = suspended;
            return syncRunning(!suspended);
          },
        });
      }),
  };
}

type Output =
  | { readonly mix: OfflineMix }
  | {
      readonly page: { readonly hidden: boolean };
      readonly signals: RetrySignals;
      setTimelineSuspended(suspended: boolean): Promise<boolean>;
    };

class WebAudioDevice implements AudioDevice {
  get hostSuspended() {
    return "page" in this.target && this.target.page.hidden;
  }

  get outputReady() {
    return !this.hostSuspended && this.ctx.state === "running";
  }

  setTimelineSuspended(suspended: boolean) {
    if ("page" in this.target) return this.target.setTimelineSuspended(suspended);
    return undefined;
  }

  get output() {
    return { path: "web", pan: this.effects.panMethod, rate: true, recovery: "seek" } as const;
  }
  /** Long enough to outlast a slow frame; `DecodedMusic` starts exactly on time. */
  readonly musicLookahead = 0.2;

  constructor(
    private readonly ctx: EffectsContext,
    private readonly effects: Effects,
    private readonly levels: SoundLevels,
    private readonly runMusic: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
    private readonly target: Output,
  ) {}

  prepareSounds(handles: readonly number[]) {
    return this.effects.prepareSounds(handles, "web", () => !this.hostSuspended);
  }

  startVoice(voice: VoiceId, start: VoiceStart): void {
    this.effects.startVoice(voice, start);
  }

  setVoice(voice: VoiceId, params: VoiceParams, seconds: number): void {
    this.effects.setVoice(voice, params, seconds);
  }

  stopVoice(voice: VoiceId, fadeSeconds: number): void {
    this.effects.stopVoice(voice, fadeSeconds);
  }

  setBusGain(bus: BusId, gain: number, seconds: number): void {
    this.effects.setBusGain(bus, gain, seconds);
  }

  setBusEffects(bus: BusId, effects: readonly BusEffect[], seconds: number): void {
    this.effects.setBusEffects(bus, effects, seconds);
  }

  supports(feature: AudioFeature): boolean {
    if (feature === "musicEffects" || feature === "musicLayers") return true;
    return this.effects.supports(feature);
  }

  openMusic(paths: readonly string[]): Promise<MusicTrack> {
    const { target } = this;
    const opened = this.runMusic(
      Effect.forEach(
        paths,
        (path) => {
          const decode = this.effects.decode(path);
          const load =
            "mix" in target ? decode : retryDownload(decode, { signals: target.signals });
          return load.pipe(
            Effect.mapError(
              (cause) =>
                new Error(`[audio-webaudio] cannot load music "${path}": ${String(cause)}`, {
                  cause,
                }),
            ),
          );
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map((buffers) => {
          const trims = buffers.map((buffer, i) =>
            soundTrim(this.levels[paths[i] ?? ""], buffer.duration),
          );
          return new DecodedMusic(
            this.ctx,
            this.effects.busNode(DEFAULT_BUSES.music),
            buffers,
            trims,
            "mix" in target ? { mix: target.mix, paths } : undefined,
          );
        }),
      ),
    );
    if ("mix" in target) target.mix.loading(opened);
    return opened;
  }
}

function logStateError(error: unknown): void {
  log.error("the AudioContext could not change state", { error });
}
