import { bool, defineComponent, defineEvent, f32, i8, u32, u8, type World } from "@takten/ecs";
import { NO_ASSET } from "@takten/assets";

import { DEFAULT_BUSES, type BusId } from "./buses";

/** World units. Full volume up to `minDistance`, silent from `maxDistance` on. */
export const DEFAULT_MIN_DISTANCE = 100;
export const DEFAULT_MAX_DISTANCE = 1000;

/**
 * A sound that follows its entity (torch, engine hum). Needs a `GlobalTransform2D`; stops with the entity.
 * A source that does not loop plays once each time `playing` turns on. For one-off sounds, and for sounds that
 * must outlive the entity, use `emitSound`.
 */
export const AudioSource2D = defineComponent("AudioSource2D", {
  /** Handle from `assets.asset("sound", path)`; 0 plays nothing. */
  sound: u32(NO_ASSET),
  bus: u8(DEFAULT_BUSES.sfx),
  playing: bool(true),
  loop: bool(true),
  volume: f32(1),
  pitch: f32(1),
  /** See `PlayOptions.priority`. */
  priority: i8(0),
  minDistance: f32(DEFAULT_MIN_DISTANCE),
  maxDistance: f32(DEFAULT_MAX_DISTANCE),
});

/**
 * The ears. Needs a `GlobalTransform2D`; its rotation and scale are ignored, so right on screen stays right.
 * With several in the World (one per player), all active listeners aggregate by default, or use
 * `AudioMixer.listenTo` / `AudioMixer.listenToMany`.
 */
export const AudioListener2D = defineComponent("AudioListener2D", {
  /** Horizontal distance at which a sound is fully in one ear. */
  panDistance: f32(600),
  /** Normalized horizontal viewport center in `[0, 1]` used in `"viewport-pan"` mode. */
  viewportCenterX: f32(0.5),
});

/** Emit with `emitSound`. Consumed by the audio plugin, which runs after the `last` phase. */
export const PlaySound = defineEvent(
  "PlaySound",
  () => ({
    sound: NO_ASSET,
    bus: DEFAULT_BUSES.sfx,
    volume: 1,
    pitch: 1,
    priority: 0,
    run: 0,
    spatial: false,
    x: 0,
    y: 0,
    minDistance: DEFAULT_MIN_DISTANCE,
    maxDistance: DEFAULT_MAX_DISTANCE,
    from: 0,
    /** 0 is up to the end. */
    duration: 0,
    until: undefined as (() => boolean) | undefined,
  }),
  (ev) => {
    ev.sound = NO_ASSET;
    ev.bus = DEFAULT_BUSES.sfx;
    ev.volume = 1;
    ev.pitch = 1;
    ev.priority = 0;
    ev.run = 0;
    ev.spatial = false;
    ev.x = 0;
    ev.y = 0;
    ev.minDistance = DEFAULT_MIN_DISTANCE;
    ev.maxDistance = DEFAULT_MAX_DISTANCE;
    ev.from = 0;
    ev.duration = 0;
    ev.until = undefined;
  },
);

export interface EmitSoundOptions {
  readonly bus?: BusId;
  readonly volume?: number;
  readonly pitch?: number;
  /** See `PlayOptions.priority`. */
  readonly priority?: number;
  /** See `PlayOptions.run`. */
  readonly run?: number;
  /** World position; without it the sound plays centered at full volume. */
  readonly at?: { readonly x: number; readonly y: number };
  readonly minDistance?: number;
  readonly maxDistance?: number;
  /** Seconds into the file to start at. */
  readonly from?: number;
  /** Seconds of the file to play; without it up to the end. */
  readonly duration?: number;
  /**
   * Fades the sound out once this is true, e.g. when its entity is gone; one that is over before it is heard does not
   * start. Asked between steps, every frame, so it only reads the World, and by what is there now: a correction may have
   * moved the sound by a few steps. A sound that a limit merged into another one ends with that one.
   */
  readonly until?: () => boolean;
}

/**
 * Triggers a one-off sound from a simulation system. Never changes simulation state.
 * `sound` is a handle from `assets.asset("sound", path)`.
 */
export function emitSound(world: World, sound: number, options: EmitSoundOptions = {}): void {
  const ev = world.events.alloc(PlaySound);
  ev.sound = sound;
  if (options.bus !== undefined) ev.bus = options.bus;
  if (options.volume !== undefined) ev.volume = options.volume;
  if (options.pitch !== undefined) ev.pitch = options.pitch;
  if (options.priority !== undefined) ev.priority = options.priority;
  if (options.run !== undefined) ev.run = options.run;
  if (options.minDistance !== undefined) ev.minDistance = options.minDistance;
  if (options.maxDistance !== undefined) ev.maxDistance = options.maxDistance;
  if (options.from !== undefined) ev.from = options.from;
  if (options.duration !== undefined) ev.duration = options.duration;
  ev.until = options.until;
  if (options.at) {
    ev.spatial = true;
    ev.x = options.at.x;
    ev.y = options.at.y;
  }
}
