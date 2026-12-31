import { checkProfile, type AcousticProfile } from "./acoustics";
import type { AssetsApi } from "@takten/assets";
import { createRng, xxHash32Words } from "@takten/math";

import type { BusId } from "./buses";
import type { Elevation, Location } from "./spatial";
import type { VoiceId } from "./device";
import { LimitWindow, type SoundLimit } from "./limits";

interface Variation {
  /** Files that may play in its place. Each is as likely as the sound itself unless it has a `weight` (default 1). */
  readonly others?: readonly (string | { readonly path: string; readonly weight?: number })[];
  /** Lowest and highest factor for the pitch, e.g. `[0.95, 1.05]`. */
  readonly pitch?: readonly [number, number];
  /** Lowest and highest factor for the volume. */
  readonly volume?: readonly [number, number];
}

export interface SoundLayer extends Variation {
  readonly path: string;
  readonly delayMs?: number;
  readonly minDistance?: number;
  readonly maxDistance?: number;
  readonly bus?: BusId;
  readonly elevation?: Elevation;
  readonly occluded?: boolean;
}

/** How a sound varies and how often it may start. Explicit layers replace the implicit clip. */
export interface SoundConfig extends Variation {
  readonly acoustics?: AcousticProfile;
  readonly layers?: readonly SoundLayer[];
  /** Every sound has the default limit; `false` lifts it. Pieces of one file are counted apart. Loops do not count. */
  readonly limit?: SoundLimit | false;
  /** Minimum seconds between starts of this sound (`>= 0`). Loops do not count; throttled starts drop without boosting. */
  readonly cooldown?: number;
  /** Maximum number of simultaneous cues, each including all its layers (`>= 1`). */
  readonly maxConcurrent?: number;
  /** Shares the limit of that name with other sounds, on top of its own. */
  readonly group?: string;
  /** Starts close together climb in pitch, e.g. pickups in a row. Starts that the limit drops climb too. */
  readonly rise?: SoundRise;
}

/**
 * Each start within `within` seconds of the previous one in the same run plays `step` times higher than that one, up
 * to `steps` steps above the sound's own pitch; after a longer gap the run starts again. Runs are told apart by
 * `PlayOptions.run`, e.g. one per player.
 */
export interface SoundRise {
  readonly within: number;
  /** E.g. `2 ** (1 / 12)` for a semitone. */
  readonly step: number;
  readonly steps: number;
}

/** Where in the simulation a sound comes from; sounds that game code plays are only counted. */
export interface SoundOrigin {
  readonly step: number;
  /** Tells apart the sounds of one step. */
  readonly nth: number;
}

export interface Pick {
  readonly sound: number;
  readonly volume: number;
  readonly pitch: number;
}

interface Pool {
  readonly clips: readonly { readonly sound: number; readonly weight: number }[];
  readonly pitch: readonly [number, number];
  readonly volume: readonly [number, number];
  /** Heard last from the simulation and from game code; apart, so that the UI cannot change what a replay plays. */
  last: { simulation: number | undefined; code: number | undefined };
  plays: number;
}

const SAME = [1, 1] as const;

/** A sound is a file and a piece of it; everything else only changes how it is heard. */
export const soundKey = (sound: number, from: number, duration = 0): string =>
  `${sound} ${from} ${Math.max(0, duration)}`;

interface LayerPool {
  readonly layer: SoundLayer;
  readonly index: number;
  readonly pool: Pool;
}

function clipsFor(path: string, others: Variation["others"] = []) {
  return [path, ...others].map((clip) => {
    const { path: file, weight = 1 } = typeof clip === "string" ? { path: clip } : clip;
    if (!(Number.isFinite(weight) && weight > 0)) {
      throw new Error(`[audio] others of "${path}": "${file}" has weight ${weight}`);
    }
    return { file, weight };
  });
}

/** File dependencies of the same pools the mixer can select. No voice or asset handles. */
export function soundPoolPaths(path: string, config: SoundConfig = {}) {
  const { layers, others } = config;
  if (layers && (!layers.length || others?.length))
    throw new Error("[audio] " + path + ": supply nonempty layers with others on each layer");
  const clips = layers
    ? layers.flatMap((layer) => clipsFor(layer.path, layer.others))
    : clipsFor(path, others);
  return [...new Set(clips.map((clip) => clip.file))];
}

function makePool(
  assets: AssetsApi,
  path: string,
  { others = [], pitch = SAME, volume = SAME }: Variation,
  cue?: number,
): Pool {
  const [minPitch, maxPitch] = pitch;
  if (!(
    Number.isFinite(minPitch) &&
    Number.isFinite(maxPitch) &&
    minPitch > 0 &&
    maxPitch >= minPitch
  )) {
    throw new Error(
      `[audio] pitch of "${path}": must be [low, high] with 0 < low <= high, got [${minPitch}, ${maxPitch}]`,
    );
  }
  const [minVolume, maxVolume] = volume;
  if (!(
    Number.isFinite(minVolume) &&
    Number.isFinite(maxVolume) &&
    minVolume >= 0 &&
    maxVolume >= minVolume
  )) {
    throw new Error(
      `[audio] volume of "${path}": must be [low, high] with 0 <= low <= high, got [${minVolume}, ${maxVolume}]`,
    );
  }
  const clips = clipsFor(path, others).map(({ file, weight }) => ({
    sound: cue ?? assets.byPath("sound", file),
    weight,
  }));
  return {
    clips,
    pitch,
    volume,
    last: { simulation: undefined, code: undefined },
    plays: 0,
  };
}

export class SoundTable {
  readonly layers = new Map<number, LayerPool[]>();
  readonly conditional = new Set<number>();

  eligible(sound: number, location: Location, occluded: boolean) {
    return this.layers
      .get(sound)
      ?.filter(
        ({ layer }) =>
          location.distance >= (layer.minDistance ?? 0) &&
          location.distance < (layer.maxDistance ?? Infinity) &&
          (layer.elevation === undefined || layer.elevation === location.elevation) &&
          (layer.occluded === undefined || layer.occluded === occluded),
      );
  }

  readonly profiles = new Map<number, AcousticProfile>();
  private readonly pools = new Map<number, Pool>();
  private readonly limits = new Map<number, { own: SoundLimit | false; group?: LimitWindow }>();
  private readonly windows = new Map<string, LimitWindow>();
  private readonly cooldownSeconds = new Map<number, number>();
  private readonly lastStart = new Map<string, number>();
  private readonly concurrencyLimits = new Map<number, number>();
  private readonly activeVoices = new Map<string, VoiceId[]>();
  private readonly rises = new Map<
    number,
    { readonly rise: SoundRise; readonly runs: Map<number, { at: number; steps: number }> }
  >();

  constructor(
    assets: AssetsApi,
    sounds: Readonly<Record<string, SoundConfig>>,
    groups: Readonly<Record<string, SoundLimit>>,
    busCount: number,
  ) {
    const groupWindows = new Map(
      Object.entries(groups).map(([name, limit]) => [name, new LimitWindow(`"${name}"`, limit)]),
    );
    for (const [path, config] of Object.entries(sounds)) {
      const {
        others = [],
        pitch = SAME,
        volume = SAME,
        limit: own = {},
        cooldown,
        maxConcurrent,
        group,
        rise,
      } = config;
      const id = assets.declare("sound", path);
      if (config.acoustics) {
        checkProfile(path, config.acoustics);
        this.profiles.set(id, config.acoustics);
      }
      const shared = group === undefined ? undefined : groupWindows.get(group);
      if (group !== undefined && !shared) {
        throw new Error(`[audio] "${path}" is in the group "${group}", which is not in \`groups\``);
      }
      // Rejects bad config eagerly rather than when the sound is first played.
      if (own) new LimitWindow(`"${path}"`, own);
      this.limits.set(id, { own, ...(shared && { group: shared }) });
      if (cooldown !== undefined) {
        if (!(Number.isFinite(cooldown) && cooldown >= 0)) {
          throw new Error(
            `[audio] cooldown of "${path}": must be a finite number >= 0, got ${cooldown}`,
          );
        }
        if (cooldown > 0) this.cooldownSeconds.set(id, cooldown);
      }
      if (maxConcurrent !== undefined) {
        if (!(Number.isInteger(maxConcurrent) && maxConcurrent >= 1)) {
          throw new Error(
            `[audio] maxConcurrent of "${path}": must be a whole number of at least 1, got ${maxConcurrent}`,
          );
        }
        this.concurrencyLimits.set(id, maxConcurrent);
      }
      if (rise) {
        const { within, step, steps } = rise;
        if (!(within > 0 && step > 0 && Number.isInteger(steps) && steps >= 1)) {
          throw new Error(
            `[audio] rise of "${path}": within and step must be above 0 and steps a whole number of at least 1, got ${within}, ${step}, ${steps}`,
          );
        }
        this.rises.set(id, { rise, runs: new Map() });
      }
      if (config.layers) {
        if (!config.layers.length || others.length)
          throw new Error("[audio] " + path + ": supply nonempty layers with others on each layer");
        const layers = config.layers.map((layer, index) => {
          const { minDistance = 0, maxDistance = Infinity, delayMs = 0, bus } = layer;
          if (
            !layer.path ||
            !(
              minDistance >= 0 &&
              minDistance < maxDistance &&
              (layer.maxDistance === undefined || Number.isFinite(maxDistance)) &&
              delayMs >= 0 &&
              Number.isFinite(delayMs)
            ) ||
            (bus !== undefined && !(Number.isInteger(bus) && bus >= 0 && bus < busCount))
          )
            throw new RangeError(
              "[audio] " + path + " layer " + index + ": invalid path, distance, delayMs or bus",
            );
          return { layer, index, pool: makePool(assets, layer.path, layer) };
        });
        this.layers.set(id, layers);
        if (layers.some(({ layer }) => layer.occluded !== undefined)) this.conditional.add(id);
      }
      // A layered cue has a common pitch and volume, but only its layers can play.
      this.pools.set(
        id,
        makePool(assets, path, { others, pitch, volume }, config.layers ? id : undefined),
      );
    }
  }

  layerVariant(
    sound: number,
    origin: SoundOrigin | "audition" | undefined,
    layer: LayerPool,
    base: Pick,
  ) {
    const pick = this.pick(sound, origin, layer);
    return { sound: pick.sound, volume: pick.volume * base.volume, pitch: pick.pitch * base.pitch };
  }

  /** Inspect pool membership without advancing the variation sequence. */
  members(handle: number): readonly number[] {
    const layers = this.layers.get(handle);
    if (layers) {
      const out: number[] = [];
      for (const layer of layers) {
        for (const clip of layer.pool.clips) {
          if (!out.includes(clip.sound)) out.push(clip.sound);
        }
      }
      return out;
    }
    return this.pools.get(handle)?.clips.map((clip) => clip.sound) ?? [handle];
  }

  /** Whether a non-loop start is still within its configured minimum interval. */
  onCooldown(sound: number, from: number, duration: number | undefined, now: number): boolean {
    const seconds = this.cooldownSeconds.get(sound);
    if (seconds === undefined) return false;
    const last = this.lastStart.get(soundKey(sound, from, duration));
    return last !== undefined && now - last < seconds;
  }

  /** Whether this cue already has `maxConcurrent` active voices playing. */
  atConcurrencyCap(
    sound: number,
    from: number,
    duration: number | undefined,
    isPlaying: (voice: VoiceId) => boolean,
  ): boolean {
    const max = this.concurrencyLimits.get(sound);
    if (max === undefined) return false;
    const active = this.activeVoices.get(soundKey(sound, from, duration));
    if (!active) return false;
    let write = 0;
    for (let i = 0; i < active.length; i++) {
      const id = active[i]!;
      if (isPlaying(id)) active[write++] = id;
    }
    active.length = write;
    return write >= max;
  }

  /** Records a voice start for cooldown and concurrency tracking. */
  recordStart(
    sound: number,
    from: number,
    duration: number | undefined,
    now: number,
    voice: VoiceId,
    loop: boolean,
  ): void {
    const key = soundKey(sound, from, duration);
    if (!loop && this.cooldownSeconds.has(sound)) {
      this.lastStart.set(key, now);
    }
    if (this.concurrencyLimits.has(sound)) {
      let active = this.activeVoices.get(key);
      if (!active) this.activeVoices.set(key, (active = []));
      active.push(voice);
    }
  }

  /** The limits a sound counts against. */
  windowsOf(sound: number, from: number, duration: number | undefined): readonly LimitWindow[] {
    const { own, group } = this.limits.get(sound) ?? { own: {} };
    const shared = group ? [group] : [];
    if (!own) return shared;
    const key = soundKey(sound, from, duration);
    let window = this.windows.get(key);
    if (!window) this.windows.set(key, (window = new LimitWindow(key, own)));
    return [window, ...shared];
  }

  resetWindows(): void {
    for (const window of this.windows.values()) window.reset();
    for (const { group } of this.limits.values()) group?.reset();
    for (const { runs } of this.rises.values()) runs.clear();
    this.lastStart.clear();
    for (const layers of this.layers.values())
      for (const { pool } of layers) pool.last.simulation = undefined;
    for (const pool of this.pools.values()) pool.last.simulation = undefined;
  }

  /** The pitch factor of a start of `sound` in `run` at `now`; 1 for sounds that do not rise. */
  climb(sound: number, run: number, now: number): number {
    const rising = this.rises.get(sound);
    if (!rising) return 1;
    const { rise, runs } = rising;
    const last = runs.get(run);
    const steps = last && now - last.at <= rise.within ? Math.min(last.steps + 1, rise.steps) : 0;
    runs.set(run, { at: now, steps });
    return rise.step ** steps;
  }

  /**
   * Chooses by hash, so a replay sounds the same, and the World's random numbers are never touched. Never the file that
   * was heard last for this sound, if there is another.
   */
  pick(sound: number, origin: SoundOrigin | "audition" | undefined, layer?: LayerPool): Pick {
    const pool = layer?.pool ?? this.pools.get(sound);
    if (!pool) return { sound, volume: 1, pitch: 1 };
    const simulation = origin && origin !== "audition";
    const seed = simulation ? [sound, origin.step, origin.nth] : [sound, pool.plays];
    if (layer) seed.push(layer.index);
    if (origin === undefined) pool.plays++;
    const random = createRng(xxHash32Words(Uint32Array.from(seed)));
    const { clips } = pool;
    const from = simulation ? "simulation" : "code";
    const last = pool.last[from];
    const filtered = clips.length > 1 ? clips.filter((clip) => clip.sound !== last) : clips;
    const choices = filtered.length > 0 ? filtered : clips;
    let at = random() * choices.reduce((sum, clip) => sum + clip.weight, 0);
    const clip = choices.find((c) => (at -= c.weight) < 0) ?? choices.at(-1);
    const chosen = clip?.sound ?? sound;
    if (origin !== "audition") pool.last[from] = chosen;
    const between = ([low, high]: readonly [number, number]) => low + (high - low) * random();
    return { sound: chosen, pitch: between(pool.pitch), volume: between(pool.volume) };
  }
}
