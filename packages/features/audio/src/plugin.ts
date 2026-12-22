import { Read, type EntityId, type World } from "@takten/ecs";
import type { Assets } from "@takten/assets";
import { ROLLBACK_WINDOW, type App, type AppExecutionPhase, type Plugin } from "@takten/core";
import { GlobalTransform2D } from "@takten/transform";

import { DEFAULT_BUSES, layoutOf, type BusId, type Buses } from "./buses";
import { AudioListener2D, AudioSource2D, PlaySound } from "./components";
import type { SoundLevels, VoiceId } from "./device";
import { AudioMixer, provideAudio, type AudioBackend } from "./layer";
import type { ListenersOf, Mixer } from "./mixer";
import { CENTERED, spatializeMany, type Listener, type LocatedListeners } from "./spatial";
import type { SoundLimit } from "./limits";
import { soundKey, type SoundConfig } from "./sounds";

export interface AudioPluginOptions<E = never, R = never> {
  readonly backend: AudioBackend<E, R>;
  readonly buses?: Buses<string>;
  /** How many sounds play at once, default 32. Music and sounds that are fading out do not count. */
  readonly maxVoices?: number;
  /**
   * By sound file: `{ "sfx/hit1.mp3": { others: ["sfx/hit2.mp3"], pitch: [0.95, 1.05], group: "hits" } }`. Whenever that
   * sound is played, one of the files is. All of them are loaded at the start.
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

/** Spatial changes glide over this time, so a moving source does not crackle at the frame rate. */
const GLIDE_SECONDS = 0.05;
/** Fast linear de-click fade when entering `paused_idle` (`15 ms`). */
const PAUSE_FADE_SECONDS = 0.015;
/** Audition envelope window for `AudioSource2D` during `stepping_once` (`100 ms`). */
const STEP_AUDITION_SECONDS = 0.1;

export function audioPlugin<E = never, R = never>(
  options: AudioPluginOptions<E, R>,
): Plugin<E, Assets | R, AudioMixer> {
  const { backend, buses = DEFAULT_BUSES, maxVoices = 32 } = options;
  const { sounds = {}, groups = {}, levels = {} } = options;
  const layout = layoutOf(buses);
  if (!(maxVoices >= 1)) throw new Error(`[audio] maxVoices must be at least 1, got ${maxVoices}`);
  return {
    name: "audio",
    requires: ["assets", "transform"],
    build(b) {
      const mixerOf = (app: App) => app.get(AudioMixer) as Mixer;

      const b2 = provideAudio(
        b.component(AudioSource2D, AudioListener2D).event(PlaySound),
        backend,
        layout,
        sounds,
        groups,
        levels,
        maxVoices,
      );

      b2.presentationFrame("audio", (app) => {
        const mixer = mixerOf(app);
        mixer.setTimelineProvider(() => ({
          step: app.stepIndex,
          epoch: app.timelineEpoch,
          phase: app.executionPhase,
        }));
        const locate = createListenerLocator(app, mixer);
        mixer.setPresentationProviders(() => app.time.scale, locate);
        app.onFrameStart(() => mixer.resetPositionedListeners());
        const sources = createSourceUpdater(app, mixer);
        const ending = createEndingSounds(app, mixer);
        let due: DueSound[] = [];
        let lastPhase = app.executionPhase;
        let stepAuditionRemaining = 0;
        // The device can keep playing independently after the host stops requesting frames.
        const suspend = (phase: AppExecutionPhase) => {
          if (phase === "playing") return;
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
        app.onTimelineSeek((deltaSteps) => {
          mixer.resetSoundWindows();
          if (deltaSteps === 1 && app.executionPhase === "stepping_once") {
            stepAuditionRemaining = STEP_AUDITION_SECONDS;
            mixer.setTimelineSuspended(false);
            return;
          }
          due = [];
          stepAuditionRemaining = 0;
          ending.stopAll(PAUSE_FADE_SECONDS);
          sources.stopAll(PAUSE_FADE_SECONDS);
        });

        const playDue = (heard: LocatedListeners | undefined) => {
          const batch = due;
          due = [];
          for (const { ev, step, nth } of batch) {
            if (ev.until?.()) continue;
            const { gain, pan } =
              ev.spatial && heard
                ? spatializeMany(
                    heard.listeners,
                    ev.x,
                    ev.y,
                    ev.minDistance,
                    ev.maxDistance,
                    heard.mode,
                  )
                : CENTERED;
            if (gain === 0) continue;
            const { sound, bus, pitch, priority, run, from } = ev;
            const trim = ev.duration > 0 ? { from, duration: ev.duration } : { from };
            const volume = ev.volume * gain;
            const playOpts = { bus, volume, pitch, pan, priority, run, ...trim };
            const voice = mixer.play(sound, playOpts, { step, nth });
            if (ev.until) ending.add(voice, ev.until);
          }
        };

        return ({ realDt }) => {
          const phase = app.executionPhase;
          if (phase !== "playing") suspend(phase);
          if (phase === "paused_idle" || phase === "scrub_resim") {
            due = [];
            stepAuditionRemaining = 0;
            ending.stopAll(PAUSE_FADE_SECONDS);
            sources.stopAll(PAUSE_FADE_SECONDS);
            return;
          }

          if (phase === "stepping_once") {
            const listener = locate();
            if (due.length > 0 || stepAuditionRemaining > 0) {
              mixer.setTimelineSuspended(false);
            }
            playDue(listener);
            if (stepAuditionRemaining > 0) {
              sources.update(listener, PAUSE_FADE_SECONDS);
              const dt = realDt > 0 ? realDt : app.stepDt;
              stepAuditionRemaining = Math.max(0, stepAuditionRemaining - dt);
            } else {
              sources.stopAll(PAUSE_FADE_SECONDS);
            }
            mixer.update();
            return;
          }

          if (lastPhase !== "playing") {
            mixer.setTimelineSuspended(false);
            mixer.resyncTimelineMusic(app.stepIndex, app.stepDt);
            lastPhase = "playing";
          }
          mixer.advance(realDt);
          ending.update();
          const listener = locate();
          playDue(listener);
          sources.update(listener, GLIDE_SECONDS);
          mixer.update();
        };
      });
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

/**
 * Returns where the World is heard from, or undefined until there has been a listener (sounds are then centered).
 * While `app.presentation` has listeners, the game is heard from those: a game that shows itself with entities of
 * its own also listens with them.
 */
function createListenerLocator(app: App, mixer: Mixer): () => LocatedListeners | undefined {
  const game = listenersOf(app.world, mixer, "game");
  if (!app.hasPresentation) return game;
  const shown = listenersOf(app.presentation, mixer, "presentation");
  const any = app.presentation.query(Read(AudioListener2D), Read(GlobalTransform2D));
  return () => (any.count() > 0 ? shown : game)();
}

function listenersOf(
  world: World,
  mixer: Mixer,
  of: ListenersOf,
): () => LocatedListeners | undefined {
  const listeners = world.query(Read(AudioListener2D), Read(GlobalTransform2D));
  const [ears, transform] = listeners.cursors;
  let last: LocatedListeners | undefined;
  let lastVersion = -1;
  const readListener = (): Listener => ({
    x: transform.tx,
    y: transform.ty,
    panDistance: ears.panDistance,
    viewportCenterX: ears.viewportCenterX,
  });
  return () => {
    const { selection, version } = mixer.listenerState(of);
    if (version !== lastVersion) {
      last = undefined;
      lastVersion = version;
    }
    const count = listeners.count();
    if (selection.kind === "single") {
      for (let i = 0; i < count; i++) {
        if (listeners.seek(i) !== selection.entity) continue;
        last = { listeners: [readListener()], mode: "nearest" };
        break;
      }
      return last;
    }

    if (selection.kind === "all") {
      if (count > 0) {
        const entries: { entity: EntityId; listener: Listener }[] = [];
        for (let i = 0; i < count; i++) {
          entries.push({ entity: listeners.seek(i), listener: readListener() });
        }
        if (entries.length > 1) entries.sort((a, b) => a.entity - b.entity);
        last = { listeners: entries.map((e) => e.listener), mode: selection.mode };
      }
      return last;
    }

    if (count > 0 && selection.targets.length > 0) {
      const byEntity = new Map<EntityId, Listener>();
      for (let i = 0; i < count; i++) byEntity.set(listeners.seek(i), readListener());
      const matched: Listener[] = [];
      for (const target of selection.targets) {
        const base = byEntity.get(target.entity);
        if (!base) continue;
        matched.push(
          target.viewportCenterX !== undefined
            ? { ...base, viewportCenterX: target.viewportCenterX }
            : base,
        );
      }
      if (matched.length > 0) last = { listeners: matched, mode: selection.mode };
    }
    return last;
  };
}

interface SourceVoice {
  readonly voice: VoiceId;
  readonly sound: number;
  readonly bus: number;
  readonly loop: boolean;
  frame: number;
}

/**
 * Makes the playing voices match the `AudioSource2D` components each frame. Driven by state rather than by
 * add/remove hooks, so after a restore the voices simply follow whatever the World now contains.
 */
function createSourceUpdater(
  app: App,
  mixer: Mixer,
): {
  update(heard: LocatedListeners | undefined, glideSeconds: number): void;
  stopAll(fadeSeconds: number): void;
} {
  const sources = app.world.query(Read(AudioSource2D), Read(GlobalTransform2D));
  const [source, transform] = sources.cursors;
  const active = new Map<EntityId, SourceVoice>();
  let frame = 0;
  return {
    stopAll(fadeSeconds: number) {
      for (const current of active.values()) {
        mixer.stop(current.voice, fadeSeconds);
      }
      active.clear();
    },
    update(heard, glideSeconds) {
      frame++;
      const toStart: {
        readonly entity: EntityId;
        readonly sound: number;
        readonly bus: number;
        readonly loop: boolean;
        readonly priority: number;
        readonly params: { readonly volume: number; readonly pitch: number; readonly pan: number };
      }[] = [];
      for (let i = 0, n = sources.count(); i < n; i++) {
        const entity = sources.seek(i);
        if (!source.playing || source.sound === 0) continue;
        const { gain, pan } = heard
          ? spatializeMany(
              heard.listeners,
              transform.tx,
              transform.ty,
              source.minDistance,
              source.maxDistance,
              heard.mode,
            )
          : CENTERED;
        // Loops out of earshot hold no voice. A one-shot keeps its voice, or it would start over on return.
        if (gain === 0 && source.loop) continue;

        const params = { volume: source.volume * gain, pitch: source.pitch, pan };
        const { sound, bus, loop } = source;
        const current = active.get(entity);
        if (current && current.sound === sound && current.bus === bus && current.loop === loop) {
          mixer.setVoice(current.voice, params, glideSeconds);
          current.frame = frame;
          continue;
        }
        if (current) {
          mixer.stop(current.voice, glideSeconds);
          active.delete(entity);
        }
        toStart.push({ entity, sound, bus, loop, priority: source.priority, params });
      }
      for (const [entity, current] of active) {
        if (current.frame === frame) continue;
        mixer.stop(current.voice, glideSeconds);
        active.delete(entity);
      }
      for (const item of toStart) {
        const { entity, sound, bus, loop, priority, params } = item;
        // A loop waits for a free voice instead of taking one from an equal, or the two would swap every frame.
        if (loop && !mixer.hasRoom(priority, sound)) continue;
        const voice = mixer.play(
          sound,
          { ...params, bus: bus as BusId, loop, priority },
          { step: app.stepIndex, nth: entity },
          // A loop comes back once there is room; a one-shot had its turn.
          loop ? () => active.delete(entity) : undefined,
        );
        active.set(entity, { voice, sound, bus, loop, frame });
      }
    },
  };
}
