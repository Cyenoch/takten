import type { App } from "@takten/core";
import type { Vec2, Vec3 } from "@takten/math";
import type { EntityId } from "@takten/ecs";
import type { Preparation, AssetsApi } from "@takten/assets";
import { logger, once } from "@takten/log";

import { OPEN_LOWPASS, response } from "./acoustics";
import { checkEffect, type AudioFeature, type BusEffect } from "./busEffects";
import { DEFAULT_BUSES, type BusId, type BusLayout } from "./buses";
import { BusGains, type DuckOptions, type SnapshotBus } from "./busGains";
import { DEFAULT_MAX_DISTANCE, DEFAULT_MIN_DISTANCE, type Obstruction } from "./components";
import type {
  VoiceAcoustics,
  SoundProof,
  AudioDevice,
  AudioOutput,
  SoundLevels,
  VoiceId,
  VoiceParams,
} from "./device";
import {
  MusicPlayer,
  type Music,
  type MusicOptions,
  type MusicSectionChange,
  type MusicSectionsOptions,
} from "./music";
import type { Pick as Variant, SoundTable, SoundOrigin } from "./sounds";
import {
  CENTERED,
  locate,
  type Location,
  type ListenMode,
  type ListenerPose2D,
  type ListenerPose3D,
  type Dimension,
  type ListenersOf,
  type Point,
} from "./spatial";
import { Listeners, type ListenerTarget } from "./listeners";
import type { ListeningView, spatialAudio3D } from "./spatial3d";
import { type Probe, type Measurement, Obstructions, type ObstructionOptions } from "./obstruction";
import { Sources, type SourceEvidence } from "./sources";

const log = logger("audio");

const MIN_TIME_RATE = 0.125;
const PITCH_GLIDE_SECONDS = 0.01;

export interface PlayOptions extends VoiceAcoustics {
  /** Default: `sfx`. */
  readonly bus?: BusId;
  /** Linear gain, default 1. */
  readonly volume?: number;
  /** Playback rate, default 1. */
  readonly pitch?: number;
  /** -1 left .. 1 right, default 0. */
  readonly pan?: number;
  readonly loop?: boolean;
  /** Seconds into the file to start at, default 0. */
  readonly from?: number;
  /** Seconds of the file to play, default up to its end. Not used with `loop`. */
  readonly duration?: number;
  /**
   * Who gives way when `maxVoices` sounds are playing, default 0. A new sound takes the voice of the lowest priority
   * that is not above its own: one-shots before loops, then the oldest. If all are above it, it is not played.
   */
  readonly priority?: number;
  /** Which run of a sound with `rise` this start continues, e.g. the player's seat; default 0. */
  readonly run?: number;
}

export interface MixerSnapshot {
  /** Takes the snapshot back over `seconds`, default 0.25. The second time does nothing. */
  leave(seconds?: number): void;
}

export interface PositionedPlayOptions extends Omit<PlayOptions, "pan"> {
  readonly obstruction?: Obstruction;
  /** World units. Full volume at this distance or closer, default 100. */
  readonly minDistance?: number;
  /** World units. Silent at this distance or farther, default 1000. */
  readonly maxDistance?: number;
}

/**
 * Presentation side: call it from UI and `app.frame` callbacks. Simulation systems use `emitSound` instead, or a
 * rollback would repeat the sound.
 */
export interface AudioMixerApi {
  prepareSounds(handles: readonly number[]): Preparation<readonly SoundProof[]>;
  readonly output: AudioOutput;
  /** Whether the current output accepts one-shots. Check the asset separately. */
  readonly outputReady: boolean;
  readonly lastObstruction: Measurement | undefined;
  /** Read-only snapshots of following emitters in both Worlds. */
  inspectSources(): readonly SourceEvidence[];
  /** Returns a disposer while waiting for output or playing. Either state ends with onEnded. */
  audition(
    source: EntityId,
    dimension: Dimension,
    world?: ListenersOf,
    onEnded?: () => void,
  ): (() => void) | undefined;
  playAt3D(sound: number, at: Readonly<Vec3>, options?: PositionedPlayOptions): VoiceId | undefined;
  listenTo3D(
    targets: readonly (EntityId | ListenerTarget)[] | null,
    mode?: ListenMode,
    of?: ListenersOf,
  ): void;
  listenToViews(targets: readonly ListeningView[] | null, mode?: ListenMode): void;
  setListenerPoses(poses: readonly ListenerPose2D[] | null, mode?: ListenMode): void;
  setListenerPoses3D(poses: readonly ListenerPose3D[] | null, mode?: ListenMode): void;
  /**
   * `sound` is a handle from `assets.asset("sound", path)`; `assets.whenLoaded()` waits for it to be ready.
   * At the voice limit the sound may not play, or end early; `isPlaying` tells.
   */
  play(sound: number, options?: PlayOptions): VoiceId;
  /** Plays from a fixed world position through the active listeners. Returns undefined outside their range. */
  playAt(
    sound: number,
    at: { readonly x: number; readonly y: number },
    options?: PositionedPlayOptions,
  ): VoiceId | undefined;
  /** Stopping or changing a voice that already ended does nothing. */
  stop(voice: VoiceId, fadeSeconds?: number): void;
  fade(voice: VoiceId, volume: number, seconds: number): void;
  isPlaying(voice: VoiceId): boolean;

  setVolume(bus: BusId, volume: number): void;
  getVolume(bus: BusId): number;
  /** Volume for a slider, 0 to 1: half way sounds about half as loud. The same volume as `setVolume(bus, level ** 2)`. */
  setLevel(bus: BusId, level: number): void;
  getLevel(bus: BusId): number;
  setMuted(bus: BusId, muted: boolean): void;
  isMuted(bus: BusId): boolean;
  /** While any bus is solo, only those, the buses that feed them and the ones they feed are heard. For debugging. */
  setSolo(bus: BusId, solo: boolean): void;
  isSolo(bus: BusId): boolean;
  /**
   * Changes the rate of active and new voices on this bus and its descendants. Rates multiply along the bus path.
   * With `followTimeScale`, also multiplies by `App.time.scale` once along the path (minimum 0.125).
   * Scheduled `playMusic` tracks use their own transport. Pass 1 without options to restore the default.
   */
  setPlaybackRate(bus: BusId, rate: number, options?: { readonly followTimeScale?: boolean }): void;
  /**
   * Turns `bus` down while a sound plays on `by` or a bus that feeds it, e.g. music under speech. Goes by what plays,
   * not by how loud it is; music does not count. Null ends it.
   */
  setDucking(bus: BusId, by: BusId, options?: DuckOptions | null): void;
  /**
   * Changes how the game sounds until it is left, on top of the volumes the player chose:
   * `enter({ music: { volume: 0.35, lowpass: 900 } })` for a pause. Buses go by name. Of several at once the volumes
   * multiply and the lowest low-pass counts.
   */
  enter(snapshot: Readonly<Record<string, SnapshotBus>>, seconds?: number): MixerSnapshot;
  /**
   * Replaces the effects of a bus. The same kinds in the same order glide to their new values over `seconds`; another
   * list starts at once, which may click, so keep a filter that comes and goes in the list and move its frequency.
   * Effects the host cannot play are left out; see `supports`.
   */
  setEffects(bus: BusId, effects: readonly BusEffect[], seconds?: number): void;
  /** Whether this host can do it. */
  supports(feature: AudioFeature): boolean;

  /**
   * Crossfades to a track on the `music` bus. The old track keeps playing until the new one is loaded. Asking for the
   * current track again changes nothing. Resolves once the track started or a later call replaced it; rejects when
   * it cannot be loaded.
   */
  playMusic(path: string, options?: MusicOptions): Promise<void>;
  playMusic(music: Music, options?: MusicSectionsOptions): Promise<void>;
  stopMusic(fadeSeconds?: number): void;
  /** The last requested track, also while it loads. */
  readonly currentMusic: string | Music | undefined;
  /**
   * Goes to another section of the current `Music`, by default on the next bar. Resolves once it starts or a later call
   * replaced it; rejects when it cannot be loaded, and the old section plays on. Throws without a current `Music`.
   */
  setMusicSection(section: string, change?: MusicSectionChange): Promise<void>;
  /** The last requested section, also while it waits for its bar. */
  readonly musicSection: string | undefined;
  /**
   * Fades a layer of the current `Music`, default 1 second. Kept for the sections that follow. A host without
   * `musicLayers` plays only the first layer of each section.
   */
  setMusicLayer(layer: string, volume: number, seconds?: number): void;

  /**
   * Hear the World from this entity; null returns to all active `AudioListener2D` entities in `"nearest"` mode.
   * If the entity dies, sounds are heard from where it was.
   */
  listenTo(entity: EntityId | null, of?: ListenersOf): void;
  /**
   * Hear the World from multiple listeners (e.g. local split-screen), taking max gain without double-volume summation.
   * In `"viewport-pan"` mode, blends local panning with the dominant listener's `viewportCenterX`.
   */
  listenToMany(
    entities: readonly (EntityId | ListenerTarget)[],
    mode?: ListenMode,
    of?: ListenersOf,
  ): void;
}

interface Voice {
  readonly cue: VoiceId;
  readonly onset: number;
  readonly from: number;
  readonly duration?: number;
  state: "waiting" | "submitted";
  readonly sound: number;
  params: VoiceParams;
  /** What the file chosen for it adds, and the sounds that were merged into it. */
  scale: Pick<VoiceParams, "volume" | "pitch">;
  /** Volume of `scale` before merging. */
  readonly variantVolume: number;
  readonly bus: BusId;
  /** Effective bus playback multiplier last applied to the voice. */
  rate: number;
  readonly priority: number;
  readonly clock?: LoopClock;
}

/** Accumulates playable seconds even without a device voice. */
export class LoopClock {
  layers?: Map<number, LoopClock>;
  private left = 0;
  private target: number;
  constructor(
    readonly owner: "source" | "mixer",
    readonly variant: Variant,
    private rate: number,
    public duration?: number,
    private elapsed = 0,
    public delay = 0,
    readonly bus?: BusId,
  ) {
    this.target = rate;
  }
  get offset() {
    return this.duration ? this.elapsed % this.duration : this.elapsed;
  }
  change(rate: number, seconds: number) {
    if (rate === this.target && (seconds > 0 || !this.left)) return;
    this.left = seconds;
    this.target = rate;
    if (!seconds) this.rate = rate;
  }
  advance(seconds: number) {
    if (this.layers) for (const child of this.layers.values()) child.advance(seconds);
    const waiting = Math.min(seconds, this.delay);
    this.delay -= waiting;
    seconds -= waiting;
    const glide = Math.min(this.left, seconds);
    if (glide > 0) {
      const next = this.rate + ((this.target - this.rate) * glide) / this.left;
      this.elapsed += (glide * (this.rate + next)) / 2;
      this.left -= glide;
      this.rate = next;
    }
    this.elapsed += (seconds - glide) * this.rate;
  }
}

export class Mixer implements AudioMixerApi {
  readonly listeners: Listeners;
  readonly obstructions: Obstructions;
  readonly sources: Sources;
  lastObstruction: Measurement | undefined;
  prepareSounds(handles: readonly number[]): Preparation<readonly SoundProof[]> {
    return this.preparePool([...new Set(handles.flatMap((handle) => this.sounds.members(handle)))]);
  }

  get output() {
    return this.device.output;
  }
  get outputReady() {
    return this.device.outputReady ?? !this.device.hostSuspended;
  }
  inspectSources() {
    return this.sources.inspect();
  }
  audition(
    entity: EntityId,
    dimension: Dimension,
    world: ListenersOf = "game",
    onEnded?: () => void,
  ) {
    if (this.device.hostSuspended) return;
    return this.sources.audition(entity, dimension, world, onEnded);
  }
  private readonly device: AudioDevice;
  private readonly assets: AssetsApi;
  private readonly paths = new Map<number, string>();
  private readonly gains: BusGains;
  private readonly busNames: readonly string[];
  private readonly busParents: readonly BusId[];
  private readonly busRates: number[];
  private readonly timeBuses: boolean[];
  private readonly inheritedTimeBuses: boolean[];
  private readonly inheritedRates: number[];
  private get canPitch() {
    return this.output.rate;
  }
  private followsTime = false;

  /** By bus id, without the low-pass of the snapshots. */
  private readonly effects: (readonly BusEffect[])[];
  private readonly music: MusicPlayer;
  private readonly sounds: SoundTable;
  private readonly levels: SoundLevels;
  /** Seconds of real time, as of the last frame. */
  private now = 0;
  /** Output time also advances during single-step and paused auditions. */
  private outputTime = 0;
  /** Became louder since the last frame. */
  private readonly merged = new Set<VoiceId>();
  private readonly activeBuses = new Set<BusId>();
  private get maxVoices() {
    return Math.min(this.voiceLimit, this.device.maxVoices ?? Infinity);
  }
  /** Oldest first. */
  private readonly voices = new Map<VoiceId, Voice>();
  /** A composite stays live until its last physical voice ends, including pending delays. */
  private readonly groups = new Map<VoiceId, Set<VoiceId>>();
  private nextVoice = 1;
  private timelineSuspended = false;

  constructor(
    device: AudioDevice,
    assets: AssetsApi,
    { names, parents, effects }: BusLayout,
    sounds: SoundTable,
    private readonly preparePool: NonNullable<AudioDevice["prepareSounds"]>,
    levels: SoundLevels,
    private readonly voiceLimit: number,
    private readonly app: App,
    spatial?: typeof spatialAudio3D,
    obstruction?: ObstructionOptions,
  ) {
    this.assets = assets;
    this.device = device;
    this.gains = new BusGains(
      parents,
      () => this.now,
      (bus, gain, seconds) => this.device.setBusGain(bus, gain, seconds),
    );
    this.music = new MusicPlayer(this.device, levels, app.isEditorPreview);
    this.music.setTimelineProvider(() => ({
      step: app.stepIndex,
      epoch: app.timelineEpoch,
      phase: app.executionPhase,
    }));
    this.listeners = new Listeners(app, spatial);
    this.obstructions = new Obstructions(app, obstruction, spatial);
    this.sources = new Sources(app, this, spatial);
    this.sounds = sounds;
    this.levels = levels;
    this.busNames = names;
    this.busParents = parents;
    this.busRates = parents.map(() => 1);
    this.inheritedRates = parents.map(() => 1);
    this.timeBuses = parents.map(() => false);
    this.inheritedTimeBuses = parents.map(() => false);

    this.effects = effects.map(() => []);
    effects.forEach((list, bus) => this.setEffects(bus as BusId, list));
  }

  voiceEnded(voice: VoiceId): void {
    const playing = this.voices.get(voice);
    if (!playing) return;
    this.voices.delete(voice);
    const group = this.groups.get(playing.cue);
    group?.delete(voice);
    if (group?.size) return;
    this.groups.delete(playing.cue);
    this.sources.endAudition(playing.cue);
  }

  voiceMix(voice: VoiceId) {
    const playing = this.voices.get(this.first(voice));
    if (!playing) return;
    const { volume, pitch } = this.voiceParams(playing.params, playing.scale, playing.rate);
    return { gain: volume * this.gains.effective(playing.bus), rate: pitch };
  }

  loop(sound: number, origin: SoundOrigin, bus: BusId, pitch: number) {
    const variant = this.sounds.pick(sound, origin);
    const clock = new LoopClock(
      "source",
      variant,
      this.effectivePitch(bus, pitch * variant.pitch),
      this.levels[this.pathOf(variant.sound)]?.duration,
    );
    const layers = this.sounds.layers.get(sound);
    if (layers) {
      clock.layers = new Map();
      for (const layer of layers) {
        const child = this.sounds.layerVariant(sound, origin, layer, variant);
        const output = layer.layer.bus ?? bus;
        clock.layers.set(
          layer.index,
          new LoopClock(
            "source",
            child,
            this.effectivePitch(output, pitch * child.pitch),
            this.levels[this.pathOf(child.sound)]?.duration,
            0,
            (layer.layer.delayMs ?? 0) / 1000,
            output,
          ),
        );
      }
    }
    return clock;
  }

  sourceAudible(sound: number, bus: BusId, clock?: LoopClock) {
    const layers = this.sounds.layers.get(sound);
    if (!layers) return this.gain(bus, 1, clock?.variant.sound ?? sound) > 0;
    return layers.some(({ layer }) => this.gains.effective(layer.bus ?? bus) > 0);
  }

  gain(bus: BusId, volume: number, sound: number) {
    return volume * this.gains.effective(bus) * (this.levels[this.pathOf(sound)]?.gain ?? 1);
  }

  effectivePitch(bus: BusId, pitch: number) {
    return this.playbackPitch(pitch * this.rateOf(bus, this.timeRate()));
  }

  private playbackPitch(pitch: number) {
    if (!this.canPitch) return 1;
    return this.device.clampRate?.(pitch) ?? pitch;
  }

  loopPosition(id: VoiceId, duration: number) {
    const clock = this.voices.get(id)?.clock;
    if (!clock) return;
    if (duration > 0 && Number.isFinite(duration)) clock.duration = duration;
    return clock.offset;
  }

  /** Origin and clock belong to the presentation reconciler. */
  play(
    sound: number,
    options: PlayOptions = {},
    origin?: SoundOrigin | "audition",
    clock?: LoopClock,
    location: Location = CENTERED,
    measurement?: Measurement,
  ): VoiceId {
    this.pathOf(sound);
    const bus = options.bus ?? DEFAULT_BUSES.sfx;
    this.gains.check(bus);
    const voice = this.nextVoice++ as VoiceId;
    if (this.app.executionPhase === "scrub_resim" || (this.device.hostSuspended && !options.loop))
      return voice;
    const { lowpassHz, highpassHz, reverbSend, relative } = options;
    if (lowpassHz !== undefined && !(lowpassHz > 0 && lowpassHz <= 24000))
      throw new RangeError("[audio] invalid lowpassHz");
    if (highpassHz !== undefined && !(highpassHz > 0 && highpassHz <= 24000))
      throw new RangeError("[audio] invalid highpassHz");
    if (reverbSend !== undefined && !(reverbSend >= 0 && reverbSend <= 1))
      throw new RangeError("[audio] invalid reverbSend");
    if (relative && !Number.isFinite(relative.x + relative.y + relative.z))
      throw new RangeError("[audio] invalid relative position");
    const params = {
      ...(lowpassHz !== undefined && { lowpassHz }),
      ...(highpassHz !== undefined && { highpassHz }),
      ...(reverbSend !== undefined && { reverbSend }),
      ...(relative && { relative }),
      volume: options.volume ?? 1,
      pitch: options.pitch ?? 1,
      pan: options.pan ?? 0,
    };
    const { loop = false, priority = 0, from = 0, duration } = options;
    const layers = this.sounds.eligible(sound, location, measurement?.obstacle !== undefined);
    if (layers && !layers.length) return voice;
    // Before the limit: a start that is dropped still climbs.
    const audition = origin === "audition";
    const limited = !loop && !audition;
    const climb = limited ? this.sounds.climb(sound, options.run ?? 0, this.now) : 1;
    if (limited && this.sounds.onCooldown(sound, from, duration, this.now)) return voice;
    if (this.sounds.atConcurrencyCap(sound, from, duration, (v) => this.isPlaying(v))) {
      return voice;
    }
    const windows = limited ? this.sounds.windowsOf(sound, from, duration) : [];
    // Before stealing: a sound that is merged needs no voice.
    const full = windows.find((window) => window.isFull(this.now));
    if (full) {
      this.raise(full.merge(params.volume));
      return voice;
    }
    const count = Math.min(layers?.length ?? 1, this.maxVoices);
    // A virtual loop waits for its full allocation. Never alternate equal-priority
    // emitters or restart half a group while a higher priority cue owns the rest.
    if (clock && !audition && this.voices.size + count > this.maxVoices) {
      let available = this.maxVoices - this.voices.size;
      for (const playing of this.voices.values()) if (playing.priority < priority) available++;
      if (available < count) return voice;
    }
    while (this.voices.size + count > this.maxVoices) {
      if (!this.steal(priority)) break;
    }
    const admitted = Math.min(count, this.maxVoices - this.voices.size);
    if (admitted <= 0) return voice;
    for (const window of windows) window.started(this.now, voice, params.volume);
    if (!audition) this.sounds.recordStart(sound, from, duration, this.now, voice, loop);
    const base = clock?.variant ?? this.sounds.pick(sound, origin);
    const group = layers ? new Set<VoiceId>() : undefined;
    if (group) this.groups.set(voice, group);
    for (let i = 0; i < admitted; i++) {
      const layer = layers?.[i];
      const id = i === 0 ? voice : (this.nextVoice++ as VoiceId);
      group?.add(id);
      const output = layer?.layer.bus ?? bus;
      let transport = layer ? clock?.layers?.get(layer.index) : clock;
      const variant =
        transport?.variant ?? (layer ? this.sounds.layerVariant(sound, origin, layer, base) : base);
      const path = this.pathOf(variant.sound);
      const variantVolume = variant.volume * (this.levels[path]?.gain ?? 1);
      const scale = { pitch: variant.pitch * climb, volume: variantVolume };
      const rate = this.rateOf(output, this.timeRate());
      const delay = (layer?.layer.delayMs ?? 0) / 1000;
      if (loop && (!transport || audition)) {
        transport = new LoopClock(
          "mixer",
          variant,
          this.effectivePitch(output, params.pitch * variant.pitch),
          transport?.duration ?? this.levels[path]?.duration,
          transport?.offset ?? from,
          transport?.delay ?? delay,
          output,
        );
      }
      this.voices.set(id, {
        cue: voice,
        onset: this.outputTime + (transport?.delay ?? delay),
        state: "waiting",
        from,
        duration,
        sound: variant.sound,
        params,
        scale,
        variantVolume,
        bus: output,
        rate,
        priority,
        clock: transport,
      });
    }
    // A device may synchronously end the first clip inside startVoice.
    try {
      if (group) {
        for (const id of group) this.startVoice(id, this.voices.get(id)!);
      } else this.startVoice(voice, this.voices.get(voice)!);
    } catch (error) {
      this.stop(voice);
      throw error;
    }
    return voice;
  }

  private startVoice(id: VoiceId, voice: Voice) {
    const { sound, bus, clock, params, scale, rate, from, duration } = voice;
    const delay = Math.max(0, voice.onset - this.outputTime);
    if (delay && !this.supports("voiceDelay")) {
      voice.state = "waiting";
      return;
    }
    voice.state = "submitted";
    this.device.startVoice(id, {
      sound,
      path: this.pathOf(sound),
      bus,
      loop: clock !== undefined,
      from: clock && this.output.recovery !== "restart" ? clock.offset : from,
      duration,
      ...(delay && { delay }),
      ...this.voiceParams(params, scale, rate),
    });
  }

  outputChanged(): void {
    this.effects.forEach((_, bus) => this.sendEffects(bus as BusId, 0));
    for (const [id, voice] of this.voices) {
      if (!voice.clock) this.voiceEnded(id);
    }
    while (this.voices.size > this.maxVoices) this.steal(Infinity);
    for (const [id, voice] of this.voices) {
      voice.rate = this.rateOf(voice.bus, this.timeRate());
      voice.clock?.change(this.voiceParams(voice.params, voice.scale, voice.rate).pitch, 0);
      this.startVoice(id, voice);
    }
    this.sources.refreshVirtualRates();
  }

  playAt(sound: number, at: Readonly<Vec2>, options?: PositionedPlayOptions) {
    return this.playPositioned("2d", sound, at, options);
  }

  playAt3D(sound: number, at: Readonly<Vec3>, options?: PositionedPlayOptions) {
    return this.playPositioned("3d", sound, at, options);
  }

  locate(
    sound: number,
    dimension: Dimension,
    at: Point,
    min: number,
    max: number,
    where?: string,
  ): Location {
    const profile = this.sounds.profiles.get(sound);
    return locate(
      this.listeners.get(dimension),
      at,
      min,
      max,
      where,
      profile?.aboveThreshold,
      profile?.belowThreshold,
    );
  }

  needsObstruction(sound: number, dimension: Dimension) {
    return this.sounds.conditional.has(sound) && this.obstructions.available(dimension);
  }

  measure(probe: Probe) {
    return this.obstructions.measure(probe, this.now);
  }

  response(
    sound: number,
    location: Location,
    at: Point,
    measurement: Measurement,
    volume: number,
    pitch: number,
  ) {
    return response(
      location,
      at,
      measurement,
      volume,
      pitch,
      this.sounds.profiles.get(sound),
      location.relative ? this.listeners.zones() : [],
    );
  }

  playPositioned(
    dimension: Dimension,
    sound: number,
    at: Point,
    options: PositionedPlayOptions = {},
    origin?: SoundOrigin,
  ) {
    const {
      minDistance = dimension === "2d" ? DEFAULT_MIN_DISTANCE : 1,
      maxDistance = dimension === "2d" ? DEFAULT_MAX_DISTANCE : 10,
      obstruction,
      ...play
    } = options;
    const location = this.locate(sound, dimension, at, minDistance, maxDistance);
    const conditional = this.needsObstruction(sound, dimension);
    const probe =
      obstruction &&
      (obstruction.occludedGain !== 1 || obstruction.occludedLowpassHz || conditional)
        ? obstruction
        : conditional
          ? { occludedGain: 1 }
          : undefined;
    const measurement = this.measure({ location, at, dimension, obstruction: probe });
    this.lastObstruction = measurement;
    const params = this.response(
      sound,
      location,
      at,
      measurement,
      play.volume ?? 1,
      play.pitch ?? 1,
    );
    if (!params.volume) return;
    return this.play(sound, { ...play, ...params }, origin, undefined, location, measurement);
  }

  private raise(to: { readonly voice: VoiceId; readonly volume: number } | undefined): void {
    if (!to) return;
    for (const id of this.groups.get(to.voice) ?? [to.voice]) {
      const voice = this.voices.get(id);
      if (!voice || voice.params.volume <= 0) continue;
      const volume = (voice.variantVolume * to.volume) / voice.params.volume;
      voice.scale = { ...voice.scale, volume };
      this.merged.add(id);
    }
  }

  /** @internal A voice is free (or held by something less important) and within per-cue concurrency. */
  hasRoom(priority: number, sound?: number): boolean {
    if (
      sound !== undefined &&
      this.sounds.atConcurrencyCap(sound, 0, undefined, (v) => this.isPlaying(v))
    ) {
      return false;
    }
    if (this.voices.size < this.maxVoices) return true;
    for (const voice of this.voices.values()) if (voice.priority < priority) return true;
    return false;
  }

  private steal(priority: number): boolean {
    let victim: VoiceId | undefined;
    let found: Voice | undefined;
    for (const [id, voice] of this.voices) {
      if (voice.priority > priority) continue;
      if (
        !found ||
        voice.priority < found.priority ||
        (voice.priority === found.priority && found.clock && !voice.clock)
      ) {
        victim = id;
        found = voice;
      }
    }
    if (victim === undefined) return false;
    this.stop(this.voices.get(victim)!.cue);

    return true;
  }

  stop(voice: VoiceId, fadeSeconds = 0): void {
    for (const id of this.groups.get(voice) ?? [voice]) {
      const member = this.voices.get(id);
      if (!member) continue;
      this.voiceEnded(id);
      if (member.state === "submitted") this.device.stopVoice(id, fadeSeconds);
    }
  }

  private first(voice: VoiceId): VoiceId {
    return this.groups.get(voice)?.values().next().value ?? voice;
  }

  fade(voice: VoiceId, volume: number, seconds: number): void {
    const params = this.voices.get(this.first(voice))?.params;
    if (params) this.setVoice(voice, { ...params, volume }, seconds);
  }

  /** @internal Spatial sources move their voice every frame. */
  setVoice(voice: VoiceId, params: VoiceParams, seconds: number): void {
    const group = this.groups.get(voice);
    if (group) for (const id of group) this.updateMember(id, params, seconds);
    else this.updateMember(voice, params, seconds);
  }

  private updateMember(voice: VoiceId, params: VoiceParams, seconds: number) {
    const playing = this.voices.get(voice);
    if (!playing) return;
    const old = playing.params;
    if (
      old.volume === params.volume &&
      old.pitch === params.pitch &&
      old.pan === params.pan &&
      old.lowpassHz === params.lowpassHz &&
      old.highpassHz === params.highpassHz &&
      old.reverbSend === params.reverbSend &&
      old.relative?.x === params.relative?.x &&
      old.relative?.y === params.relative?.y &&
      old.relative?.z === params.relative?.z
    )
      return;
    playing.params = params;
    playing.rate = this.rateOf(playing.bus, this.timeRate());
    const effective = this.voiceParams(params, playing.scale, playing.rate);
    playing.clock?.change(effective.pitch, seconds);
    if (playing.state === "submitted") this.device.setVoice(voice, effective, seconds);
  }

  isPlaying(voice: VoiceId): boolean {
    return this.groups.has(voice) || this.voices.has(voice);
  }

  setVolume(bus: BusId, volume: number): void {
    this.gains.setVolume(bus, volume);
  }

  getVolume(bus: BusId): number {
    return this.gains.volume(bus);
  }

  setLevel(bus: BusId, level: number): void {
    if (!(level >= 0 && level <= 1)) {
      throw new Error(`[audio] a level must be between 0 and 1, got ${level}`);
    }
    this.setVolume(bus, level ** 2);
  }

  getLevel(bus: BusId): number {
    return Math.sqrt(this.getVolume(bus));
  }

  setMuted(bus: BusId, muted: boolean): void {
    this.gains.setMuted(bus, muted);
  }

  isMuted(bus: BusId): boolean {
    return this.gains.muted(bus);
  }

  setSolo(bus: BusId, solo: boolean): void {
    this.gains.setSolo(bus, solo);
  }

  isSolo(bus: BusId): boolean {
    return this.gains.solo(bus);
  }

  setPlaybackRate(bus: BusId, rate: number, { followTimeScale = false } = {}): void {
    this.gains.check(bus);
    if (!(rate > 0 && Number.isFinite(rate))) {
      throw new RangeError(
        `[audio] playback rate for ${this.busNames[bus]} must be finite and positive, got ${rate}`,
      );
    }
    this.busRates[bus] = rate;
    this.timeBuses[bus] = followTimeScale;
    this.inheritedRates[0] = this.busRates[0]!;
    this.inheritedTimeBuses[0] = this.timeBuses[0]!;
    for (let i = 1; i < this.busParents.length; i++) {
      const parent = this.busParents[i]!;
      this.inheritedRates[i] = this.busRates[i]! * this.inheritedRates[parent]!;
      this.inheritedTimeBuses[i] = this.timeBuses[i]! || this.inheritedTimeBuses[parent]!;
    }
    this.followsTime = this.timeBuses.includes(true);
    const timeRate = this.timeRate();
    for (const [id, voice] of this.voices) this.updateVoiceRate(id, voice, timeRate);
    this.sources.refreshVirtualRates();
  }

  private timeRate(): number {
    return this.followsTime ? Math.max(MIN_TIME_RATE, this.app.time.scale) : 1;
  }

  private rateOf(bus: BusId, timeRate: number): number {
    if (!this.canPitch) return 1;
    return this.inheritedRates[bus]! * (this.inheritedTimeBuses[bus] ? timeRate : 1);
  }

  private voiceParams(params: VoiceParams, scale: Voice["scale"], rate: number): VoiceParams {
    return {
      ...(params.lowpassHz !== undefined &&
        this.supports("voiceFilter") && { lowpassHz: params.lowpassHz }),
      ...(params.highpassHz !== undefined &&
        this.supports("voiceFilter") && { highpassHz: params.highpassHz }),
      ...(params.reverbSend !== undefined &&
        this.supports("voiceSend") && { reverbSend: params.reverbSend }),
      ...(params.relative && this.supports("hrtf") && { relative: params.relative }),
      volume: params.volume * scale.volume,
      pan: params.pan,
      pitch: this.playbackPitch(params.pitch * scale.pitch * rate),
    };
  }

  private updateVoiceRate(id: VoiceId, voice: Voice, timeRate: number): void {
    const rate = this.rateOf(voice.bus, timeRate);
    if (rate === voice.rate) return;
    voice.rate = rate;
    voice.clock?.change(
      this.voiceParams(voice.params, voice.scale, rate).pitch,
      PITCH_GLIDE_SECONDS,
    );
    if (voice.state === "waiting") return;
    this.device.setVoice(
      id,
      this.voiceParams(voice.params, voice.scale, rate),
      PITCH_GLIDE_SECONDS,
    );
  }

  setDucking(bus: BusId, by: BusId, options: DuckOptions | null = {}): void {
    this.gains.setDucking(bus, by, options);
  }

  setEffects(bus: BusId, effects: readonly BusEffect[], seconds = 0): void {
    this.gains.check(bus);
    effects.forEach(checkEffect);
    if (bus === DEFAULT_BUSES.music && effects.length > 0) this.warnWithout("musicEffects");
    this.effects[bus] = effects;
    this.sendEffects(bus, seconds);
  }

  enter(snapshot: Readonly<Record<string, SnapshotBus>>, seconds = 0.25): MixerSnapshot {
    const buses = new Map<BusId, SnapshotBus>();
    for (const [name, change] of Object.entries(snapshot)) {
      const bus = this.busNames.indexOf(name) as BusId;
      if (bus < 0) {
        throw new Error(
          `[audio] no bus is called "${name}"; there are ${this.busNames.join(", ")}`,
        );
      }
      if (change.lowpass !== undefined) {
        checkEffect({ type: "lowpass", frequency: change.lowpass });
      }
      buses.set(bus, change);
    }
    const filtered = [...buses].flatMap(([bus, { lowpass }]) =>
      lowpass === undefined ? [] : [bus],
    );
    this.gains.enter(buses, seconds);
    for (const bus of filtered) this.sendEffects(bus, seconds);
    let active = true;
    return {
      leave: (leaveSeconds = 0.25) => {
        if (!active) return;
        active = false;
        this.gains.leave(buses, leaveSeconds);
        for (const bus of filtered) this.sendEffects(bus, leaveSeconds);
      },
    };
  }

  /** Every bus has a low-pass for the snapshots from the start: adding one to a bus that plays may click. */
  private sendEffects(bus: BusId, seconds: number): void {
    const effects = this.effects[bus]?.filter(({ type }) => this.warnWithout(type)) ?? [];
    const cutoff = this.gains.lowpass(bus);
    const requested = cutoff !== Infinity;
    if (requested ? this.warnWithout("lowpass") : this.device.supports("lowpass")) {
      if (requested && bus === DEFAULT_BUSES.music) this.warnWithout("musicEffects");
      effects.push({ type: "lowpass", frequency: Math.min(OPEN_LOWPASS, cutoff) });
    }
    this.device.setBusEffects(bus, effects, seconds);
  }

  supports(feature: AudioFeature): boolean {
    return this.device.supports(feature);
  }

  playMusic(
    source: string | Music,
    options: MusicOptions & MusicSectionsOptions = {},
  ): Promise<void> {
    return this.music.play(source, options);
  }

  stopMusic(fadeSeconds = 1): void {
    this.music.stop(fadeSeconds);
  }

  get currentMusic(): string | Music | undefined {
    return this.music.current;
  }

  setMusicSection(section: string, change: MusicSectionChange = {}): Promise<void> {
    return this.music.setSection(section, change);
  }

  get musicSection(): string | undefined {
    return this.music.section;
  }

  setMusicLayer(layer: string, volume: number, seconds = 1): void {
    this.warnWithout("musicLayers");
    this.music.setLayer(layer, volume, seconds);
  }

  /** @internal */
  setStepProvider(stepOf: () => number): void {
    this.music.setStepProvider(stepOf);
  }

  setTimelineSuspended(suspended: boolean): void | Promise<boolean> {
    if (this.timelineSuspended === suspended) return;
    this.timelineSuspended = suspended;
    return this.device.setTimelineSuspended?.(suspended);
  }

  /** @internal */
  pauseTimelineMusic(): void {
    this.music.pauseTimeline();
  }

  /** @internal */
  resyncTimelineMusic(step: number, stepDt: number): void {
    this.music.resyncAndResume(step, stepDt);
  }

  /** @internal Clears rate-limit merge windows across timeline seeks and single-steps. */
  resetSoundWindows(): void {
    this.sounds.resetWindows();
    this.merged.clear();
  }

  /** @internal At the start of a frame. */
  advance(realSeconds: number): void {
    if (
      realSeconds > 0 &&
      (this.app.executionPhase === "playing" || !this.timelineSuspended) &&
      !this.device.hostSuspended
    )
      this.outputTime += realSeconds;
    if (realSeconds <= 0 || this.app.executionPhase !== "playing" || this.device.hostSuspended)
      return;
    this.now += realSeconds;
    this.sources.advance(realSeconds);
    for (const { clock } of this.voices.values()) {
      if (clock?.owner === "mixer") clock.advance(realSeconds);
    }
  }

  updateAudition() {
    for (const [id, voice] of this.voices) {
      if (voice.state === "waiting" && voice.onset <= this.outputTime) this.startVoice(id, voice);
    }
  }

  /** @internal At the end of a frame. */
  update(): void {
    const timeRate = this.timeRate();
    this.activeBuses.clear();
    this.voices.forEach((voice, id) => {
      if (voice.state === "waiting") {
        if (this.followsTime) this.updateVoiceRate(id, voice, timeRate);
        if (voice.onset > this.outputTime) return;
        this.startVoice(id, voice);
      } else if (this.merged.has(id)) {
        voice.rate = this.rateOf(voice.bus, timeRate);
        this.device.setVoice(id, this.voiceParams(voice.params, voice.scale, voice.rate), 0);
      } else if (this.followsTime) {
        this.updateVoiceRate(id, voice, timeRate);
      }
      if (voice.onset <= this.outputTime) this.activeBuses.add(voice.bus);
    });
    this.merged.clear();
    this.gains.updateDucking(this.activeBuses);
    this.music.update();
  }

  setListenerPoses(poses: readonly ListenerPose2D[] | null, mode: ListenMode = "nearest") {
    this.listeners.submit("2d", poses, mode);
  }
  setListenerPoses3D(poses: readonly ListenerPose3D[] | null, mode: ListenMode = "nearest") {
    this.listeners.submit("3d", poses, mode);
  }
  listenToViews(targets: readonly ListeningView[] | null, mode: ListenMode = "nearest") {
    this.listeners.views(targets, mode);
  }
  listenTo3D(
    targets: readonly (EntityId | ListenerTarget)[] | null,
    mode: ListenMode = "nearest",
    of: ListenersOf = "game",
  ) {
    this.listeners.actors("3d", targets, mode, of);
  }
  listenTo(entity: EntityId | null, of: ListenersOf = "game") {
    this.listeners.actors("2d", entity === null ? null : [entity], "nearest", of);
  }
  listenToMany(
    targets: readonly (EntityId | ListenerTarget)[],
    mode: ListenMode = "nearest",
    of: ListenersOf = "game",
  ) {
    this.listeners.actors("2d", targets, mode, of);
  }

  stopVoices(fade = 0): void {
    for (const voice of this.voices.values()) this.stop(voice.cue, fade);
  }

  dispose(): void {
    // A track that is still loading must not start on a closed device.
    this.music.stop(0);
    this.sources.clear(0);
    this.stopVoices();
  }

  /** Returns whether the host can do it, and says once if not. */
  private warnWithout(feature: AudioFeature): boolean {
    const supported = this.device.supports(feature);
    if (!supported && once(log, feature)) log.warn("this host cannot play {feature}", { feature });
    return supported;
  }

  private pathOf(sound: number): string {
    let path = this.paths.get(sound);
    if (path === undefined) {
      path = this.assets.nameOf(sound);
      if (this.assets.byPath("sound", path) !== sound) {
        throw new Error(
          `[audio] "${path}" is not a sound; get its handle from assets.asset("sound", path)`,
        );
      }
      this.paths.set(sound, path);
    }
    return path;
  }
}
