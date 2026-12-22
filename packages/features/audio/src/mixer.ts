import type { EntityId } from "@takten/ecs";
import type { AssetsApi } from "@takten/assets";
import { logger, once } from "@takten/log";

import { checkEffect, type AudioFeature, type BusEffect } from "./busEffects";
import { DEFAULT_BUSES, type BusId, type BusLayout } from "./buses";
import { BusGains, type DuckOptions, type SnapshotBus } from "./busGains";
import { DEFAULT_MAX_DISTANCE, DEFAULT_MIN_DISTANCE } from "./components";
import type { AudioDevice, SoundLevels, VoiceId, VoiceParams } from "./device";
import {
  MusicPlayer,
  type Music,
  type MusicOptions,
  type MusicSectionChange,
  type MusicSectionsOptions,
  type TimelineMusicContext,
} from "./music";
import type { SoundTable, SoundOrigin } from "./sounds";
import { CENTERED, spatializeMany, type ListenMode, type LocatedListeners } from "./spatial";

/** Listener entity binding with an optional presentation-side viewport center override in `[0, 1]`. */
export interface ListenerTarget {
  readonly entity: EntityId;
  readonly viewportCenterX?: number;
}

/**
 * Which listeners a choice is among: those of the game, or those that are entities of `app.presentation`. An entity
 * id says nothing outside of its World.
 */
export type ListenersOf = "game" | "presentation";

export type ListenerSelection =
  | { readonly kind: "all"; readonly mode: "nearest" }
  | { readonly kind: "single"; readonly entity: EntityId }
  | {
      readonly kind: "many";
      readonly targets: readonly ListenerTarget[];
      readonly mode: ListenMode;
    };

const log = logger("audio");

/** Hz. A low-pass there changes nothing that can be heard; more than half of 44.1 kHz would be out of range. */
const OPEN_LOWPASS = 22050;
const MIN_TIME_RATE = 0.125;
const PITCH_GLIDE_SECONDS = 0.01;

export interface PlayOptions {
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
  params: VoiceParams;
  /** What the file chosen for it adds, and the sounds that were merged into it. */
  scale: Pick<VoiceParams, "volume" | "pitch">;
  /** Volume of `scale` before merging. */
  readonly variantVolume: number;
  readonly bus: BusId;
  /** Effective bus playback multiplier last applied to the voice. */
  rate: number;
  readonly priority: number;
  readonly loop: boolean;
  readonly onStolen: (() => void) | undefined;
}

export class Mixer implements AudioMixerApi {
  private readonly selections: Record<ListenersOf, ListenerSelection> = {
    game: { kind: "all", mode: "nearest" },
    presentation: { kind: "all", mode: "nearest" },
  };
  private selectionVersion = 0;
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
  private readonly canPitch: boolean;
  private followsTime = false;
  private timeScaleOf = () => 1;
  private locateListeners: () => LocatedListeners | undefined = () => undefined;
  /** Undefined before sampling, null when no listener was available. */
  private positionedListeners: LocatedListeners | null | undefined;
  /** By bus id, without the low-pass of the snapshots. */
  private readonly effects: (readonly BusEffect[])[];
  private readonly music: MusicPlayer;
  private readonly sounds: SoundTable;
  private readonly levels: SoundLevels;
  /** Seconds of real time, as of the last frame. */
  private now = 0;
  /** Became louder since the last frame. */
  private readonly merged = new Set<VoiceId>();
  private readonly activeBuses = new Set<BusId>();
  private readonly maxVoices: number;
  /** Oldest first. */
  private readonly voices = new Map<VoiceId, Voice>();
  private nextVoice = 1;
  private timelineSuspended = false;

  constructor(
    device: AudioDevice,
    onVoiceEnded: (cb: (voice: VoiceId) => void) => void,
    assets: AssetsApi,
    { names, parents, effects }: BusLayout,
    sounds: SoundTable,
    levels: SoundLevels,
    maxVoices: number,
    isEditorPreview: boolean,
  ) {
    this.assets = assets;
    this.device = device;
    onVoiceEnded((voice) => this.voices.delete(voice));
    this.maxVoices = Math.min(maxVoices, this.device.maxVoices ?? Infinity);
    this.gains = new BusGains(parents, (bus, gain, seconds) =>
      this.device.setBusGain(bus, gain, seconds),
    );
    this.music = new MusicPlayer(this.device, levels, isEditorPreview);
    this.sounds = sounds;
    this.levels = levels;
    this.busNames = names;
    this.busParents = parents;
    this.busRates = parents.map(() => 1);
    this.inheritedRates = parents.map(() => 1);
    this.timeBuses = parents.map(() => false);
    this.inheritedTimeBuses = parents.map(() => false);
    this.canPitch = device.supports("pitch");
    this.effects = effects.map(() => []);
    effects.forEach((list, bus) => this.setEffects(bus as BusId, list));
  }

  /** `origin` and `onStolen` are internal; the latter is called when a more important sound takes the voice. */
  play(
    sound: number,
    options: PlayOptions = {},
    origin?: SoundOrigin,
    onStolen?: () => void,
  ): VoiceId {
    this.pathOf(sound);
    const bus = options.bus ?? DEFAULT_BUSES.sfx;
    this.gains.check(bus);
    const voice = this.nextVoice++ as VoiceId;
    const params = {
      volume: options.volume ?? 1,
      pitch: options.pitch ?? 1,
      pan: options.pan ?? 0,
    };
    const { loop = false, priority = 0, from = 0, duration } = options;
    // Before the limit: a start that is dropped still climbs.
    const climb = loop ? 1 : this.sounds.climb(sound, options.run ?? 0, this.now);
    if (!loop && this.sounds.onCooldown(sound, from, duration, this.now)) return voice;
    if (this.sounds.atConcurrencyCap(sound, from, duration, (v) => this.voices.has(v))) {
      return voice;
    }
    const windows = loop ? [] : this.sounds.windowsOf(sound, from, duration);
    // Before stealing: a sound that is merged needs no voice.
    const full = windows.find((window) => window.isFull(this.now));
    if (full) {
      this.raise(full.merge(params.volume));
      return voice;
    }
    if (this.voices.size >= this.maxVoices && !this.steal(priority)) return voice;
    for (const window of windows) window.started(this.now, voice, params.volume);
    this.sounds.recordStart(sound, from, duration, this.now, voice, loop);
    const { sound: chosen, pitch, volume } = this.sounds.pick(sound, origin);
    const path = this.pathOf(chosen);
    const variantVolume = volume * (this.levels[path]?.gain ?? 1);
    const scale = { pitch: pitch * climb, volume: variantVolume };
    const rate = this.rateOf(bus, this.timeRate());
    this.voices.set(voice, { params, scale, variantVolume, bus, rate, priority, loop, onStolen });
    this.device.startVoice(voice, {
      sound: chosen,
      path,
      bus,
      loop,
      from,
      duration,
      ...this.voiceParams(params, scale, rate),
    });
    return voice;
  }

  playAt(
    sound: number,
    { x, y }: { readonly x: number; readonly y: number },
    {
      minDistance = DEFAULT_MIN_DISTANCE,
      maxDistance = DEFAULT_MAX_DISTANCE,
      ...options
    }: PositionedPlayOptions = {},
  ): VoiceId | undefined {
    if (this.positionedListeners === undefined) {
      this.positionedListeners = this.locateListeners() ?? null;
    }
    const heard = this.positionedListeners;
    const { gain, pan } = heard
      ? spatializeMany(heard.listeners, x, y, minDistance, maxDistance, heard.mode)
      : CENTERED;
    if (gain === 0) return undefined;
    return this.play(sound, { ...options, volume: (options.volume ?? 1) * gain, pan });
  }

  private raise(to: { readonly voice: VoiceId; readonly volume: number } | undefined): void {
    const voice = to && this.voices.get(to.voice);
    if (!to || !voice || voice.params.volume <= 0) return;
    const volume = (voice.variantVolume * to.volume) / voice.params.volume;
    voice.scale = { ...voice.scale, volume };
    // Told once per frame, however many sounds it stands for.
    this.merged.add(to.voice);
  }

  /** @internal A voice is free (or held by something less important) and within per-cue concurrency. */
  hasRoom(priority: number, sound?: number): boolean {
    if (
      sound !== undefined &&
      this.sounds.atConcurrencyCap(sound, 0, undefined, (v) => this.voices.has(v))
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
        (voice.priority === found.priority && found.loop && !voice.loop)
      ) {
        victim = id;
        found = voice;
      }
    }
    if (victim === undefined) return false;
    this.stop(victim);
    found?.onStolen?.();
    return true;
  }

  stop(voice: VoiceId, fadeSeconds = 0): void {
    if (this.voices.delete(voice)) this.device.stopVoice(voice, fadeSeconds);
  }

  fade(voice: VoiceId, volume: number, seconds: number): void {
    const params = this.voices.get(voice)?.params;
    if (params) this.setVoice(voice, { ...params, volume }, seconds);
  }

  /** @internal Spatial sources move their voice every frame. */
  setVoice(voice: VoiceId, params: VoiceParams, seconds: number): void {
    const playing = this.voices.get(voice);
    if (!playing) return;
    const old = playing.params;
    if (old.volume === params.volume && old.pitch === params.pitch && old.pan === params.pan)
      return;
    playing.params = params;
    playing.rate = this.rateOf(playing.bus, this.timeRate());
    this.device.setVoice(voice, this.voiceParams(params, playing.scale, playing.rate), seconds);
  }

  isPlaying(voice: VoiceId): boolean {
    return this.voices.has(voice);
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
    if (!this.canPitch) return;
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
  }

  private timeRate(): number {
    return this.followsTime ? Math.max(MIN_TIME_RATE, this.timeScaleOf()) : 1;
  }

  private rateOf(bus: BusId, timeRate: number): number {
    return this.inheritedRates[bus]! * (this.inheritedTimeBuses[bus] ? timeRate : 1);
  }

  private voiceParams(params: VoiceParams, scale: Voice["scale"], rate: number): VoiceParams {
    return {
      volume: params.volume * scale.volume,
      pan: params.pan,
      pitch: this.canPitch ? params.pitch * scale.pitch * rate : 1,
    };
  }

  private updateVoiceRate(id: VoiceId, voice: Voice, timeRate: number): void {
    const rate = this.rateOf(voice.bus, timeRate);
    if (rate === voice.rate) return;
    voice.rate = rate;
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
    this.effects[bus] = effects.filter(({ type }) => this.warnWithout(type));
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
        if (this.warnWithout("lowpass") && bus === DEFAULT_BUSES.music) {
          this.warnWithout("musicEffects");
        }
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
    const effects = this.effects[bus] ?? [];
    const frequency = Math.min(OPEN_LOWPASS, this.gains.lowpass(bus));
    const lowpass = this.device.supports("lowpass")
      ? [{ type: "lowpass", frequency } as const]
      : [];
    this.device.setBusEffects(bus, [...effects, ...lowpass], seconds);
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

  /** @internal */
  setTimelineProvider(timelineOf: () => TimelineMusicContext): void {
    this.music.setTimelineProvider(timelineOf);
  }

  /** @internal */
  setPresentationProviders(
    timeScaleOf: () => number,
    locateListeners: () => LocatedListeners | undefined,
  ): void {
    this.timeScaleOf = timeScaleOf;
    this.locateListeners = locateListeners;
  }

  /** @internal Sample positions on the first positioned play of each frame. */
  resetPositionedListeners(): void {
    this.positionedListeners = undefined;
  }

  /** @internal */
  setTimelineSuspended(suspended: boolean): void {
    if (this.timelineSuspended === suspended) return;
    this.timelineSuspended = suspended;
    this.device.setTimelineSuspended?.(suspended);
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
    if (realSeconds > 0) this.now += realSeconds;
  }

  /** @internal At the end of a frame. */
  update(): void {
    const timeRate = this.timeRate();
    this.activeBuses.clear();
    this.voices.forEach((voice, id) => {
      if (this.merged.has(id)) {
        voice.rate = this.rateOf(voice.bus, timeRate);
        this.device.setVoice(id, this.voiceParams(voice.params, voice.scale, voice.rate), 0);
      } else if (this.followsTime) {
        this.updateVoiceRate(id, voice, timeRate);
      }
      this.activeBuses.add(voice.bus);
    });
    this.merged.clear();
    this.gains.updateDucking(this.activeBuses);
    this.music.update();
  }

  /** @internal */
  listenerState(of: ListenersOf): {
    readonly selection: ListenerSelection;
    readonly version: number;
  } {
    return { selection: this.selections[of], version: this.selectionVersion };
  }

  private choose(of: ListenersOf, next: ListenerSelection): void {
    if (sameSelection(this.selections[of], next)) return;
    this.selections[of] = next;
    this.selectionVersion++;
    this.resetPositionedListeners();
  }

  listenTo(entity: EntityId | null, of: ListenersOf = "game"): void {
    this.choose(
      of,
      entity === null ? { kind: "all", mode: "nearest" } : { kind: "single", entity },
    );
  }

  listenToMany(
    entities: readonly (EntityId | ListenerTarget)[],
    mode: ListenMode = "nearest",
    of: ListenersOf = "game",
  ): void {
    if (entities.length === 0) {
      throw new Error(
        "[audio] listenToMany([]) needs at least one listener; call listenTo(null) to hear all active listeners",
      );
    }
    if (mode !== "nearest" && mode !== "viewport-pan") {
      throw new Error(`[audio] invalid listenToMany mode "${String(mode)}"`);
    }
    const targets: ListenerTarget[] = entities.map((item) => {
      const target: ListenerTarget =
        typeof item === "object"
          ? { entity: item.entity, viewportCenterX: item.viewportCenterX }
          : { entity: item };
      if (
        target.viewportCenterX !== undefined &&
        (!Number.isFinite(target.viewportCenterX) ||
          target.viewportCenterX < 0 ||
          target.viewportCenterX > 1)
      ) {
        throw new Error(
          `[audio] viewportCenterX must be between 0 and 1, got ${target.viewportCenterX}`,
        );
      }
      return target;
    });
    this.choose(of, { kind: "many", targets, mode });
  }

  dispose(): void {
    // A track that is still loading must not start on a closed device.
    this.music.stop(0);
    this.voices.clear();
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

function sameSelection(a: ListenerSelection, b: ListenerSelection): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "all") return true;
  if (a.kind === "single" && b.kind === "single") return a.entity === b.entity;
  if (a.kind === "many" && b.kind === "many") {
    if (a.mode !== b.mode || a.targets.length !== b.targets.length) return false;
    for (let i = 0; i < a.targets.length; i++) {
      const ta = a.targets[i]!;
      const tb = b.targets[i]!;
      if (ta.entity !== tb.entity || ta.viewportCenterX !== tb.viewportCenterX) return false;
    }
    return true;
  }
  return false;
}
