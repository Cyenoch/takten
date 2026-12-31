import type { Assets } from "@takten/assets";
import { Read, type AnyDataComponentDef, type World } from "@takten/ecs";
import {
  FRAME_ORDER,
  ROLLBACK_WINDOW,
  type App,
  type AnyAppBuilder,
  type AppExecutionPhase,
  type Plugin,
} from "@takten/core";

import { DEFAULT_BUSES, layoutOf, type Buses } from "./buses";
import {
  AudioActivation2D,
  AudioListener2D,
  AudioSource2D,
  PlaySound,
  type sourceFields,
} from "./components";
import type { SoundLevels, VoiceId } from "./device";
import { AudioMixer, provideAudio, type AudioBackend } from "./layer";
import type { Mixer } from "./mixer";
import type { ObstructionOptions } from "./obstruction";
import type { spatialAudio3D } from "./spatial3d";
import { GLIDE_SECONDS } from "./sources";
import type { SoundLimit } from "./limits";
import { soundKey, soundPoolPaths, type SoundConfig } from "./sounds";

const configurations = new WeakMap<AnyAppBuilder, Readonly<Record<string, SoundConfig>>>();

/** Read the configured mixer pools without opening its output. */
export function configuredSoundPools(builder: AnyAppBuilder) {
  const sounds = configurations.get(builder);
  return (
    sounds &&
    Object.entries(sounds).map(([path, config]) => [path, soundPoolPaths(path, config)] as const)
  );
}

export interface AudioPluginOptions<E = never, R = never> {
  readonly spatial3D?: typeof spatialAudio3D;
  readonly obstruction?: ObstructionOptions;
  readonly backend: AudioBackend<E, R>;
  readonly buses?: Buses<string>;
  /** How many sounds play at once, default 32. Music and sounds that are fading out do not count. */
  readonly maxVoices?: number;
  /**
   * By sound file: `{ "sfx/hit1.mp3": { others: ["sfx/hit2.mp3"], pitch: [0.95, 1.05], group: "hits" } }`. Whenever that
   * sound is played, one file per eligible layer is chosen. All are loaded at the start.
   */
  readonly sounds?: Readonly<Record<string, SoundConfig>>;
  /** Makes the files equally loud: `sounds` from `@project/sounds`, which `@takten/media/audio` generates. */
  readonly levels?: SoundLevels;
  /** Limits that several sounds share, e.g. `{ hits: { count: 6 } }`. */
  readonly groups?: Readonly<Record<string, SoundLimit>>;
}

interface DueSound {
  readonly ev: Readonly<ReturnType<typeof PlaySound.factory>>;
  readonly step: number;
  readonly nth: number;
}

/** Fast linear de-click fade when entering `paused_idle` (`15 ms`). */
const PAUSE_FADE_SECONDS = 0.015;
/** Audition envelope window for following sources during `stepping_once` (`100 ms`). */
const STEP_AUDITION_SECONDS = 0.1;

export function audioPlugin<E = never, R = never>(
  options: AudioPluginOptions<E, R>,
): Plugin<E, Assets | R, AudioMixer> {
  const { backend, buses = DEFAULT_BUSES, maxVoices = 32 } = options;
  const { sounds = {}, groups = {}, levels = {} } = options;
  const layout = layoutOf(buses);
  if (!(Number.isSafeInteger(maxVoices) && maxVoices >= 1))
    throw new Error(`[audio] maxVoices must be at least 1 and a whole number, got ${maxVoices}`);
  return {
    name: "audio",
    requires: ["assets", "transform"],
    includes: options.spatial3D ? [options.spatial3D.registration] : [],
    build(b) {
      configurations.set(b, sounds);
      const mixerOf = (app: App) => app.get(AudioMixer) as Mixer;

      const b2 = provideAudio(
        b.component(AudioSource2D, AudioListener2D, AudioActivation2D).event(PlaySound),
        backend,
        layout,
        sounds,
        groups,
        levels,
        maxVoices,
        options.spatial3D,
        options.obstruction,
      );

      const track = (
        component: AnyDataComponentDef<typeof sourceFields>,
        activation: AnyDataComponentDef<typeof AudioActivation2D.schema>,
      ) => {
        b2.system("last", `audio.activation.${component.name}`, (app) => {
          const register = (world: World) => {
            const release = world.observe(
              component,
              {
                onAdd(w, entity) {
                  w.add(entity, activation);
                  w.mutate(entity, activation, (state) => {
                    state.ordinal = state.tick === w.tick ? state.ordinal + 1 : 1;
                    state.tick = w.tick;
                  });
                },
              },
              { immediate: true },
            );
            app.onDispose(release);
          };
          register(app.world);
          if (app.hasPresentation) register(app.presentation);
          const { world } = app;
          const query = world.query(Read(component), activation);
          return () =>
            query.each((_, source, state) => {
              if (source.playing && source.sound) return;
              // Reserve the next tick's first start, even when presented before its fixed step.
              state.tick = (world.tick + 1) >>> 0;
              state.ordinal = 0;
            });
        });
      };
      track(AudioSource2D, AudioActivation2D);
      if (options.spatial3D) track(options.spatial3D.source, options.spatial3D.activation);

      b2.presentationFrame(
        "audio.listeners",
        (app) => {
          const { listeners } = mixerOf(app);
          return ({ alpha }) => listeners.sample(alpha);
        },
        FRAME_ORDER.views + 2,
      );

      b2.presentationFrame(
        "audio",
        (app) => {
          const mixer = mixerOf(app);
          const { listeners, obstructions, sources } = mixer;
          app.onFrameStart((realDt) => {
            // Charge elapsed time before onceEvent handlers can start new fades or voices.
            mixer.advance(realDt);
            listeners.reset();
            obstructions.begin(sources.probeCount());
            mixer.lastObstruction = undefined;
          });
          const ending = createEndingSounds(app, mixer);
          let due: DueSound[] = [];
          let lastPhase = app.executionPhase;
          let stepAuditionRemaining = 0;
          // The device can keep playing independently after the host stops requesting frames.
          const suspend = (phase: AppExecutionPhase) => {
            sources.endAudition();
            if (phase === "playing") return;
            sources.pause(PAUSE_FADE_SECONDS);
            mixer.stopVoices(PAUSE_FADE_SECONDS);
            mixer.pauseTimelineMusic();
            if (phase !== "stepping_once") mixer.setTimelineSuspended(true);
            lastPhase = phase;
          };
          app.onExecutionPhaseChange(suspend);
          // Position, volume, pitch, bus, priority and end are not in the key: they only change how a sound is heard.
          app.onceEvent(
            PlaySound,
            (ev) => soundKey(ev.sound, ev.from, ev.duration),
            (ev, step, nth) => due.push({ ev, step, nth }),
          );
          if (options.spatial3D)
            app.onceEvent(
              options.spatial3D.event,
              (ev) => soundKey(ev.sound, ev.from, ev.duration),
              (ev, step, nth) => due.push({ ev, step, nth }),
            );
          app.onTimelineSeek((deltaSteps) => {
            sources.endAudition();
            listeners.reset();
            mixer.lastObstruction = undefined;
            mixer.resetSoundWindows();
            if (deltaSteps === 1 && app.executionPhase === "stepping_once") {
              stepAuditionRemaining = STEP_AUDITION_SECONDS;
              mixer.setTimelineSuspended(false);
              return;
            }
            due = [];
            stepAuditionRemaining = 0;
            ending.stopAll(PAUSE_FADE_SECONDS);
            sources.clear(PAUSE_FADE_SECONDS);
            mixer.stopVoices(PAUSE_FADE_SECONDS);
          });

          const playDue = () => {
            const batch = due;
            due = [];
            for (const { ev, step, nth } of batch) {
              if (ev.until?.()) continue;
              const {
                sound,
                bus,
                pitch,
                priority,
                run,
                from,
                volume,
                minDistance,
                maxDistance,
                obstruction,
              } = ev;
              const trim = ev.duration > 0 ? { from, duration: ev.duration } : { from };
              const play = { bus, pitch, priority, run, volume, ...trim };
              const voice = ev.spatial
                ? mixer.playPositioned(
                    "z" in ev ? "3d" : "2d",
                    sound,
                    ev,
                    { ...play, minDistance, maxDistance, obstruction },
                    { step, nth },
                  )
                : mixer.play(sound, play, { step, nth });
              if (ev.until && voice !== undefined) ending.add(voice, ev.until);
            }
          };

          return ({ realDt, alpha }) => {
            const phase = app.executionPhase;
            // The draw has now published the actual canvas and texture samples.
            listeners.sample(alpha);
            obstructions.releaseReservation();
            if (phase === "scrub_resim" && lastPhase !== phase) suspend(phase);
            if (phase === "paused_idle" || phase === "scrub_resim") {
              due = [];
              stepAuditionRemaining = 0;
              ending.stopAll(PAUSE_FADE_SECONDS);
              sources.update(alpha, PAUSE_FADE_SECONDS, false);
              if (phase === "paused_idle") mixer.updateAudition();
              return;
            }

            if (phase === "stepping_once") {
              if (due.length || stepAuditionRemaining > 0) mixer.setTimelineSuspended(false);
              if (stepAuditionRemaining > 0) {
                sources.update(alpha, PAUSE_FADE_SECONDS, true);
                stepAuditionRemaining = Math.max(
                  0,
                  stepAuditionRemaining - (realDt > 0 ? realDt : app.stepDt),
                );
              } else sources.pause(PAUSE_FADE_SECONDS);
              playDue();
              mixer.update();
              return;
            }

            if (lastPhase !== "playing") {
              mixer.setTimelineSuspended(false);
              mixer.resyncTimelineMusic(app.stepIndex, app.stepDt);
              lastPhase = "playing";
            }

            ending.update();
            sources.update(alpha, GLIDE_SECONDS, !app.isEditorPreview);
            if (!app.isEditorPreview) playDue();
            else due = [];
            mixer.update();
          };
        },
        FRAME_ORDER.draw + 1,
      );
    },
  };
}

/** Sounds that were emitted with `until`. */
function createEndingSounds(app: App, mixer: Mixer) {
  const playing = new Map<VoiceId, () => boolean>();
  let newestStep = 0;
  return {
    add: (voice: VoiceId, until: () => boolean) => void playing.set(voice, until),
    stopAll(fadeSeconds: number) {
      for (const voice of playing.keys()) mixer.stop(voice, fadeSeconds);
      playing.clear();
    },
    update() {
      // A frame in the middle of a correction: what the sound belongs to may not have begun again.
      const behind = newestStep - app.stepIndex;
      if (behind > 0 && behind <= ROLLBACK_WINDOW) return;
      newestStep = app.stepIndex;
      for (const [voice, until] of playing) {
        if (mixer.isPlaying(voice) && !until()) continue;
        mixer.stop(voice, GLIDE_SECONDS);
        playing.delete(voice);
      }
    },
  };
}
