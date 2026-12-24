import { audio, type surfaces, weapons } from "@project/tables";
import type { AssetsApi } from "@takten/assets";
import type {
  AcousticProfile,
  AudioMixerApi,
  ListenerPose3D,
  SoundConfig,
  SoundLayer,
} from "@takten/audio";
import { AudioPortal3D, AudioZone3D } from "@takten/audio/spatial3d";
import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import { detCos, detHypot, detSin, type Vec3 } from "@takten/math";
import { CharacterController3D, Collider3D, type Physics3DApi } from "@takten/physics3d";
import { Tables } from "@takten/tables";
import { addTransform3D } from "@takten/transform";
import { coverLayer } from "../hits";
import { mix } from "../mix";
import { AcousticFloor } from "../state";
import { Member } from "./match";

export type AcousticSurface = "snow" | "ice" | "wood" | "metal" | "stone";
export type AcousticRelation = "self" | "ally" | "enemy" | "neutral";
export type SlideSurfaceId = (typeof surfaces.ids)[number];
export type StepCueId = "step-snow" | "step-wood" | "step-metal";
export type WeaponId = (typeof weapons.ids)[number];

/**
 * Numeric `u16` surface tags stored in `Collider3D.surface` and published on
 * `CharacterController3D.groundSurface`. Zero denotes an untagged collider.
 * Bit 8 (`0x0100`) optionally marks an indoor collider directly on its tag.
 */
export const SURFACE_TAG_INDOOR_BIT = 0x0100;
const SURFACE_TAG_MATERIAL_MASK = 0x00ff;

export const SURFACE_TAGS = {
  snow: 1,
  ice: 2,
  wood: 3,
  metal: 4,
  stone: 5,
} as const satisfies Record<AcousticSurface, number>;

export interface SurfaceAcousticInfo {
  readonly material: AcousticSurface;
  readonly indoor: boolean;
  readonly step: StepCueId;
  readonly surface: SlideSurfaceId;
  readonly pitch: number;
  readonly gain: number;
  readonly tag: number;
}

const SURFACE_PROFILES: Readonly<
  Record<
    AcousticSurface,
    {
      readonly step: StepCueId;
      readonly surface: SlideSurfaceId;
      readonly pitch: number;
      readonly gain: number;
    }
  >
> = {
  snow: { step: "step-snow", surface: "snow", pitch: 1, gain: 1 },
  ice: { step: "step-snow", surface: "ice", pitch: 1.16, gain: 0.94 },
  wood: { step: "step-wood", surface: "hard", pitch: 1, gain: 1 },
  metal: { step: "step-metal", surface: "hard", pitch: 1, gain: 1.05 },
  stone: { step: "step-metal", surface: "hard", pitch: 0.82, gain: 0.98 },
};

export function materialTagForSurface(surface: AcousticSurface, indoor = false): number {
  return SURFACE_TAGS[surface] | (indoor ? SURFACE_TAG_INDOOR_BIT : 0);
}

export function surfaceFromMaterialTag(tag: number): {
  readonly material: AcousticSurface;
  readonly indoor: boolean;
  readonly tagged: boolean;
} {
  const code = tag & SURFACE_TAG_MATERIAL_MASK;
  const indoor = (tag & SURFACE_TAG_INDOOR_BIT) !== 0;
  switch (code) {
    case SURFACE_TAGS.snow:
      return { material: "snow", indoor, tagged: true };
    case SURFACE_TAGS.ice:
      return { material: "ice", indoor, tagged: true };
    case SURFACE_TAGS.wood:
      return { material: "wood", indoor, tagged: true };
    case SURFACE_TAGS.metal:
      return { material: "metal", indoor, tagged: true };
    case SURFACE_TAGS.stone:
      return { material: "stone", indoor, tagged: true };
    default:
      return { material: "snow", indoor, tagged: false };
  }
}

export function surfaceProfile(material: AcousticSurface) {
  return SURFACE_PROFILES[material];
}

/**
 * Elevation thresholds aligned to Frostline's 3.2 m station storey height (`valley.ts:storey`).
 * Same-floor deltas stay level; upstairs (> +1.8 m) and downstairs (< -1.8 m) separate cleanly.
 */
export const ELEVATION_BANDS = {
  aboveThreshold: 1.8,
  belowThreshold: 1.8,
} as const;

export const STEP_ACOUSTICS: AcousticProfile = {
  ...ELEVATION_BANDS,
  // Upstairs footsteps sound slightly heavier and darker through the ceiling slab.
  above: { gain: 0.92, pitch: 0.91, lowpassHz: 2400 },
  // Downstairs footsteps lose sub-thud and sound tighter/brighter.
  below: { gain: 0.86, pitch: 1.07, highpassHz: 420, lowpassHz: 5200 },
  airAbsorptionHz: 4200,
  hrtf: true,
};

export const WEAPON_ACOUSTICS: AcousticProfile = {
  ...ELEVATION_BANDS,
  above: { gain: 0.94, pitch: 0.96, lowpassHz: 4800 },
  below: { gain: 0.9, pitch: 1.04, highpassHz: 280, lowpassHz: 6800 },
  airAbsorptionHz: 2800,
  hrtf: true,
};

export const RELOAD_ACOUSTICS: AcousticProfile = {
  ...ELEVATION_BANDS,
  above: { gain: 0.9, pitch: 0.94, lowpassHz: 3200 },
  below: { gain: 0.88, pitch: 1.06, highpassHz: 340, lowpassHz: 5600 },
  airAbsorptionHz: 3800,
  hrtf: true,
};

export const BLAST_ACOUSTICS: AcousticProfile = {
  ...ELEVATION_BANDS,
  above: { gain: 0.95, pitch: 0.95, lowpassHz: 4200 },
  below: { gain: 0.92, pitch: 1.03, highpassHz: 220 },
  airAbsorptionHz: 2200,
  hrtf: true,
};

/**
 * Competitive listener-local mix hierarchy:
 * - Enemy threats (footsteps, reloads, shots) stay clearest and highest spatial priority.
 * - Ally cues are gently attenuated and softened so squadmates never mask enemy flanks.
 * - Self cues stay crisp and grounded without drowning enemy footsteps or critical alerts.
 * - Dry critical feedback alerts (headshot, shield break, knock, Evo, storm) hold top priority.
 */
export const MIX_HIERARCHY = {
  step: {
    enemy: {
      volume: 0.44,
      priority: 4,
      minDistance: 3,
      maxDistance: 18,
      occludedGain: 0.48,
      occludedLowpassHz: 940,
      occlusionSmooth: 0.08,
    },
    ally: {
      volume: 0.22,
      pitch: 0.96,
      priority: 1,
      minDistance: 2.5,
      maxDistance: 12,
      occludedGain: 0.36,
      occludedLowpassHz: 800,
      occlusionSmooth: 0.08,
    },
    self: {
      volume: 0.135,
      priority: 1,
    },
  },
  shot: {
    enemy: {
      volume: 0.46,
      priority: 3,
      minDistance: 3.5,
      maxDistance: 55,
      occludedGain: 0.34,
      occludedLowpassHz: 1450,
      occlusionSmooth: 0.06,
    },
    ally: {
      volume: 0.31,
      pitch: 0.97,
      priority: 2,
      minDistance: 3,
      maxDistance: 38,
      occludedGain: 0.3,
      occludedLowpassHz: 1250,
      occlusionSmooth: 0.06,
    },
    self: {
      volume: 0.54,
      priority: 3,
      minDistance: 3,
      maxDistance: 28,
    },
  },
  reload: {
    enemy: {
      volume: 0.36,
      priority: 3,
      minDistance: 2.5,
      maxDistance: 16,
      occludedGain: 0.42,
      occludedLowpassHz: 1200,
      occlusionSmooth: 0.07,
    },
    ally: {
      volume: 0.2,
      pitch: 0.97,
      priority: 1,
      minDistance: 2,
      maxDistance: 10,
      occludedGain: 0.34,
      occludedLowpassHz: 960,
      occlusionSmooth: 0.07,
    },
    self: {
      volume: 0.3,
      priority: 2,
    },
  },
  alerts: {
    headshot: { volume: 0.86, priority: 7 },
    shieldBreak: { volume: 0.88, priority: 7 },
    shieldCrack: { volume: 0.68, priority: 6 },
    knock: { volume: 0.84, priority: 7 },
    elimination: { volume: 0.86, priority: 7 },
    evoUp: { volume: 0.82, priority: 6 },
    ringTick: { volume: 0.68, priority: 6 },
    hit: { volume: 0.6, priority: 5 },
    stormHum: { volume: 0.32, priority: 5 },
  },
} as const;

function weaponMechanicalLayer(id: string): SoundLayer {
  if (id === "breacher-shot") {
    return {
      path: "pump.wav",
      delayMs: 110,
      maxDistance: 14,
      occluded: false,
      pitch: [0.97, 1.03],
      volume: [0.42, 0.5],
      bus: mix.weapons,
    };
  }
  if (id === "summit-bolt-shot") {
    return {
      path: "bolt.wav",
      delayMs: 130,
      maxDistance: 16,
      occluded: false,
      pitch: [0.97, 1.03],
      volume: [0.44, 0.52],
      bus: mix.weapons,
    };
  }
  return {
    path: "dry-fire.wav",
    delayMs: 18,
    maxDistance: 10,
    occluded: false,
    pitch: [1.08, 1.15],
    volume: [0.16, 0.22],
    bus: mix.weapons,
  };
}

/**
 * AudioPlugin builds its pools before the App's table rows are available.
 * Baked `indoor-tail.wav` is never statically layered onto shots or blasts; it is reserved
 * strictly for `roomMix.reflect()` on hosts without live reverb (`!mixer.supports("reverb")`).
 */
export function soundBank(ids: readonly string[]) {
  const sounds: Record<string, SoundConfig> = {
    "indoor-tail.wav": { cooldown: 0.12, maxConcurrent: 2 },
    "swap.wav": { maxConcurrent: 1, cooldown: 0.09 },
    "pickup.wav": { cooldown: 0.14 },
    "wound.wav": { cooldown: 0.14 },
    "hit.wav": { maxConcurrent: 3 },
    "headshot.wav": {
      cooldown: 0.05,
      maxConcurrent: 2,
      layers: [
        { path: "headshot.wav", volume: [0.96, 1], bus: mix.feedback },
        {
          path: "hit.wav",
          delayMs: 12,
          volume: [0.34, 0.42],
          pitch: [1.18, 1.24],
          bus: mix.feedback,
        },
      ],
    },
    "shield-break.wav": {
      cooldown: 0.06,
      maxConcurrent: 2,
      layers: [
        { path: "shield-break.wav", volume: [0.96, 1], bus: mix.feedback },
        {
          path: "shield-crack.wav",
          delayMs: 24,
          volume: [0.44, 0.54],
          pitch: [0.92, 0.98],
          bus: mix.feedback,
        },
      ],
    },
    "shield-crack.wav": { cooldown: 0.05, maxConcurrent: 2 },
    "knock.wav": { cooldown: 0.06, maxConcurrent: 2 },
    "elimination.wav": { cooldown: 0.06, maxConcurrent: 2 },
    "evo-up.wav": { cooldown: 0.08, maxConcurrent: 2 },
    "ring-tick.wav": { cooldown: 0.25, maxConcurrent: 1 },
    "frag-blast.wav": { maxConcurrent: 3, acoustics: BLAST_ACOUSTICS },
    "cryo-blast.wav": { maxConcurrent: 3, acoustics: BLAST_ACOUSTICS },
    "thermite-blast.wav": { maxConcurrent: 3, acoustics: BLAST_ACOUSTICS },
  };
  for (const id of ids) {
    if (id.endsWith("-shot")) {
      sounds[id + "-a.wav"] = {
        acoustics: WEAPON_ACOUSTICS,
        group: "reports",
        maxConcurrent: 6,
        layers: [
          {
            path: id + "-a.wav",
            others: [id + "-b.wav", id + "-c.wav"],
            pitch: [0.985, 1.015],
            volume: [0.94, 1],
          },
          weaponMechanicalLayer(id),
        ],
      };
      continue;
    }
    if (id.endsWith("-reload")) {
      sounds[id + "-a.wav"] = { acoustics: RELOAD_ACOUSTICS, maxConcurrent: 3 };
      sounds[id + "-b.wav"] = { acoustics: RELOAD_ACOUSTICS, maxConcurrent: 3 };
      continue;
    }
    if (id.startsWith("step-")) {
      sounds[id + "-a.wav"] = {
        others: [id + "-b.wav", id + "-c.wav"],
        pitch: [0.985, 1.015],
        volume: [0.94, 1],
        group: "steps",
        maxConcurrent: 6,
        acoustics: STEP_ACOUSTICS,
      };
    }
  }
  return {
    sounds,
    maxVoices: 32,
    groups: {
      reports: { count: 6, seconds: 0.05, boost: 1.12 },
      steps: { count: 6, seconds: 0.06, boost: 1.08 },
    },
  };
}

export const relayGuns = { rifle: "carbine", scatter: "breacher", marksman: "marksman" } as const;

export function reloadSounds(app: App, assets: AssetsApi) {
  const tables = app.get(Tables);
  const takes = (id: (typeof relayGuns)[keyof typeof relayGuns]) => {
    const gun = tables.get(weapons, id);
    return tables.get(audio, gun.reloadCue).files.map((file) => assets.byPath("sound", file));
  };
  return {
    rifle: takes(relayGuns.rifle),
    scatter: takes(relayGuns.scatter),
    marksman: takes(relayGuns.marksman),
  };
}

/**
 * Resolves full 5-material surface acoustics from Rapier 3D `CharacterController3D.groundSurface`,
 * falling back to `Collider3D.surface` on `support`, then `AcousticFloor` for legacy Relay entities.
 */
export function surfaceAt(world: World, support: EntityId, actor?: EntityId): SurfaceAcousticInfo {
  let tag = 0;
  if (actor && world.isAlive(actor) && world.has(actor, CharacterController3D)) {
    tag = world.getField(actor, CharacterController3D, "groundSurface");
  }
  if (!tag && support && world.isAlive(support) && world.has(support, Collider3D)) {
    tag = world.getField(support, Collider3D, "surface");
  }
  if (tag) {
    const decoded = surfaceFromMaterialTag(tag);
    if (decoded.tagged) {
      const profile = SURFACE_PROFILES[decoded.material];
      const floorIndoor =
        !!support &&
        world.isAlive(support) &&
        world.has(support, AcousticFloor) &&
        world.getField(support, AcousticFloor, "indoor");
      return {
        material: decoded.material,
        indoor: decoded.indoor || floorIndoor,
        step: profile.step,
        surface: profile.surface,
        pitch: profile.pitch,
        gain: profile.gain,
        tag,
      };
    }
  }
  const tagged = !!support && world.isAlive(support) && world.has(support, AcousticFloor);
  const material: AcousticSurface = tagged
    ? world.getField(support, AcousticFloor, "material")
    : "snow";
  const profile = SURFACE_PROFILES[material];
  return {
    material,
    indoor: tagged && world.getField(support, AcousticFloor, "indoor"),
    step: profile.step,
    surface: profile.surface,
    pitch: profile.pitch,
    gain: profile.gain,
    tag: 0,
  };
}

export function floorAt(world: World, support: EntityId) {
  const resolved = surfaceAt(world, support);
  return {
    indoor: resolved.indoor,
    step: resolved.step,
    surface: resolved.surface,
  } as const;
}

/**
 * Builds a right-handed orthonormal `ListenerPose3D` using Frostline Royale's canonical
 * `Motion.yaw` convention (`0 = -Z`, forward `(-sin(yaw), 0, -cos(yaw))`, right `(cos(yaw), 0, -sin(yaw))`,
 * up `(0, 1, 0)`), pitched downward by `pitch` radians about local `+X`.
 */
export function listenerBasisFromYawPitch(
  position: Readonly<Vec3>,
  yaw: number,
  pitch = 0,
  seat = 0,
  body?: EntityId,
): ListenerPose3D {
  const cy = detCos(yaw);
  const sy = detSin(yaw);
  const cp = detCos(pitch);
  const sp = detSin(pitch);
  return {
    seat,
    ...(body !== undefined && { body }),
    x: position.x,
    y: position.y,
    z: position.z,
    right: { x: cy, y: 0, z: -sy },
    up: { x: -sy * sp, y: cp, z: -cy * sp },
    forward: { x: -sy * cp, y: -sp, z: -cy * cp },
  };
}

export interface StationAcousticZoneOptions {
  readonly radius?: number;
  readonly blend?: number;
  readonly priority?: number;
  readonly reverbSend?: number;
  readonly lowpassHz?: number;
}

/** Spawns a spherical `AudioZone3D` for a Frostline station interior (wet-only per-voice reverbSend + room tint). */
export function spawnStationAcousticZone(
  world: World,
  center: Readonly<Vec3>,
  options: StationAcousticZoneOptions = {},
): EntityId {
  const entity = world.spawn();
  addTransform3D(world, entity, { x: center.x, y: center.y, z: center.z });
  world.add(entity, AudioZone3D, {
    radius: options.radius ?? 14,
    blend: options.blend ?? 2.5,
    priority: options.priority ?? 1,
    reverbSend: options.reverbSend ?? 0.34,
    lowpassHz: options.lowpassHz ?? 14500,
  });
  return entity;
}

/** Marks a solid doorway/window/partition collider with `AudioPortal3D` partial sound transmission. */
export function attachAcousticPortal(world: World, collider: EntityId, transmission: number): void {
  if (!(transmission >= 0 && transmission <= 1)) {
    throw new RangeError(`[frostline.audio] invalid portal transmission: ${transmission}`);
  }
  if (world.has(collider, AudioPortal3D)) {
    world.setField(collider, AudioPortal3D, "transmission", transmission);
  } else {
    world.add(collider, AudioPortal3D, { transmission });
  }
}

/** Classifies an emitter entity relative to the listener actor for competitive mix priority. */
export function relationOf(
  world: World,
  listenerActor: EntityId,
  emitterActor: EntityId,
): AcousticRelation {
  if (!emitterActor || !world.isAlive(emitterActor)) return "neutral";
  if (emitterActor === listenerActor) return "self";
  if (
    listenerActor &&
    world.isAlive(listenerActor) &&
    world.has(listenerActor, Member) &&
    world.has(emitterActor, Member)
  ) {
    const listenerSquad = world.getField(listenerActor, Member, "squad");
    const emitterSquad = world.getField(emitterActor, Member, "squad");
    if (listenerSquad && listenerSquad === emitterSquad) return "ally";
  }
  return "enemy";
}

/** Room effects sit above weapons and movement. A muted wet path can glide back in. */
export function roomMix(mixer: AudioMixerApi, tail: number) {
  let state: "dry" | "wet" | "baked" | "off" | undefined;
  return {
    get mode() {
      return state;
    },
    enter(indoor: boolean) {
      const live = mixer.supports("reverb");
      const next = live ? (indoor ? "wet" : "dry") : indoor ? "baked" : "off";
      if (state === next) return;
      state = next;
      if (!live) mixer.setEffects(mix.room, []);
      else
        mixer.setEffects(
          mix.room,
          [{ type: "reverb", seconds: 0.58, damping: 3100, wet: indoor ? 0.24 : 0 }],
          0.16,
        );
    },
    reflect(at: Vec3, volume: number, maxDistance: number) {
      if (state !== "baked") return;
      mixer.playAt3D(tail, at, {
        bus: mix.room,
        volume: volume * 0.22,
        priority: -2,
        minDistance: 2,
        maxDistance,
      });
    },
  };
}

/** The mixer's built-in obstruction applies gain only on reduced hosts. Route blocked sources through filtered buses when needed. */
export function acousticPath(physics: Physics3DApi, ear: Vec3, at: Vec3, movement: boolean) {
  const direction = { x: at.x - ear.x, y: at.y - ear.y, z: at.z - ear.z };
  const distance = detHypot(detHypot(direction.x, direction.z), direction.y);
  const blocked =
    physics.stepIndex !== undefined &&
    distance > 0.01 &&
    physics.occluded(ear, direction, distance, coverLayer);
  if (movement)
    return blocked ? { bus: mix.muffledSteps, gain: 0.48 } : { bus: mix.movement, gain: 1 };
  return blocked ? { bus: mix.muffledWeapons, gain: 0.32 } : { bus: mix.weapons, gain: 1 };
}
