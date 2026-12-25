import { audio, surfaces, weapons } from "@project/tables";
import type { AssetsApi } from "@takten/assets";
import { AudioMixer, type ListenerPose3D, type VoiceId } from "@takten/audio";
import { AudioSource3D, AudioZone3D } from "@takten/audio/spatial3d";
import { ROLLBACK_WINDOW, type App, type FrameInfo } from "@takten/core";
import { NULL_ENTITY, Read, type ComponentInit, type EntityId } from "@takten/ecs";
import { detHypot, type Vec3 } from "@takten/math";
import { CharacterMotor3D, Physics3D } from "@takten/physics3d";
import type { SceneContext } from "@takten/scene/runtime";
import { Tables, type TablesApi } from "@takten/tables";
import { addTransform3D, sampleTransform3D, Transform3D } from "@takten/transform";
import { coverLayer } from "../hits";
import { mix } from "../mix";
import {
  acousticPath,
  listenerBasisFromYawPitch,
  MIX_HIERARCHY,
  relationOf,
  roomMix,
  surfaceAt,
  type SlideSurfaceId,
  type WeaponId,
} from "./acoustics";
import { Footstep, Touchdown } from "./contact";
import { Action, Aim, Motion } from "./control";
import { Damage, Detonation, Outcome } from "./events";
import { Inventory } from "./items";
import { Member, Ring } from "./match";

export {
  acousticPath,
  attachAcousticPortal,
  BLAST_ACOUSTICS,
  ELEVATION_BANDS,
  floorAt,
  listenerBasisFromYawPitch,
  materialTagForSurface,
  MIX_HIERARCHY,
  RELOAD_ACOUSTICS,
  relationOf,
  roomMix,
  soundBank,
  spawnStationAcousticZone,
  STEP_ACOUSTICS,
  SURFACE_TAG_INDOOR_BIT,
  SURFACE_TAGS,
  surfaceAt,
  surfaceFromMaterialTag,
  surfaceProfile,
  WEAPON_ACOUSTICS,
  type AcousticRelation,
  type AcousticSurface,
  type SlideSurfaceId,
  type StationAcousticZoneOptions,
  type StepCueId,
  type SurfaceAcousticInfo,
  type WeaponId,
} from "./acoustics";

export interface RoyaleSoundscapeOptions {
  readonly assets: AssetsApi;
  readonly listener: EntityId;
  readonly tables?: TablesApi;
  readonly seat?: number;
  readonly listenerYaw?: number;
  readonly listenerPitch?: number;
  readonly indoorCheck?: (position: Readonly<Vec3>) => boolean;
}

export interface RoyaleShotCue {
  readonly weapon: WeaponId;
  readonly shooter: EntityId;
  readonly at: Readonly<Vec3>;
  readonly range?: number;
}

export interface RoyaleFootstepCue {
  readonly actor: EntityId;
  readonly support: EntityId;
  readonly surface?: SlideSurfaceId;
  readonly tag?: number;
  readonly at: Readonly<Vec3>;
  readonly weight?: number;
}

export interface RoyaleReloadCue {
  readonly weapon: WeaponId;
  readonly actor: EntityId;
  readonly at: Readonly<Vec3>;
  readonly empty?: boolean;
}

export interface RoyaleClimbCue {
  readonly actor: EntityId;
  readonly kind: "grab" | "scramble" | "mantle";
  readonly at: Readonly<Vec3>;
  readonly support?: EntityId;
}

export interface RoyaleSoundscape {
  readonly room: ReturnType<typeof roomMix>;
  setListener(actor: EntityId, yaw?: number, pitch?: number): void;
  update(frame: FrameInfo, earOverride?: ListenerPose3D): void;
  playShot(cue: RoyaleShotCue): VoiceId | undefined;
  playFootstep(cue: RoyaleFootstepCue): VoiceId | undefined;
  playReload(cue: RoyaleReloadCue): VoiceId | undefined;
  playClimb(cue: RoyaleClimbCue): VoiceId | undefined;
  playAlert(kind: keyof typeof MIX_HIERARCHY.alerts): VoiceId | undefined;
  dispose(): void;
}

type RoyaleDamageEvent = ReturnType<typeof Damage.factory>;
type RoyaleOutcomeEvent = ReturnType<typeof Outcome.factory>;
type RoyaleBlastEvent = ReturnType<typeof Detonation.factory>;
type RoyaleTouchdownEvent = ReturnType<typeof Touchdown.factory>;

const correctionWindow = { tolerance: ROLLBACK_WINDOW - 1 } as const;

function royaleEventKey(e: RoyaleDamageEvent | RoyaleOutcomeEvent | RoyaleBlastEvent): string {
  return [e.match, e.actor, e.life, e.generation, e.sequence].join("/");
}

interface CoalescedDamage {
  evoLevel?: string;
  shieldBroken: boolean;
  shieldHit: boolean;
  headshot: boolean;
  bodyHit: boolean;
}

/**
 * Full Suncrest Royale presentation acoustics composer (`9.8`):
 * - Submits full 3D orthonormal listener basis (`Motion.yaw` canonical `0 = -Z`)
 * - Uses per-voice `obstruction` (`lowpassHz` + `AudioPortal3D` transmission) & `AudioZone3D` wet-only `reverbSend`
 * - Avoids double reverb stacking when `AudioZone3D` + `voiceSend` drive indoor reflections
 * - Falls back automatically to baked `indoor-tail.wav` on hosts without live reverb (`!mixer.supports("reverb")`)
 * - Maps numeric `u16` Rapier `groundSurface` / `Collider3D.surface` tags across earth/water/wood/metal/stone
 * - Enforces listener-local `self / ally / enemy` mix hierarchy and rollback-safe coalesced event deduplication
 */
export function createRoyaleSoundscape(
  app: App,
  context: SceneContext | undefined,
  options: RoyaleSoundscapeOptions,
): RoyaleSoundscape {
  const { world } = app;
  const mixer = app.get(AudioMixer);
  const voices = new Set<VoiceId>();
  function track(voice: VoiceId | undefined) {
    if (voice !== undefined) voices.add(voice);
    return voice;
  }
  function play(...args: Parameters<typeof mixer.play>) {
    return track(mixer.play(...args));
  }
  function playAt(...args: Parameters<typeof mixer.playAt3D>) {
    return track(mixer.playAt3D(...args));
  }
  const physics = app.get(Physics3D);
  const tables = options.tables ?? app.get(Tables);
  const { assets } = options;
  const seat = options.seat ?? 0;
  const presentation = app.hasPresentation ? app.presentation : world;

  const clip = (id: (typeof audio.ids)[number]) =>
    assets.byPath("sound", tables.get(audio, id).files[0]!);
  const clipTakes = (id: (typeof audio.ids)[number]) =>
    tables.get(audio, id).files.map((file) => assets.byPath("sound", file));

  const weaponClips = new Map<
    WeaponId,
    { readonly shot: number; readonly reloads: readonly number[]; readonly range: number }
  >(
    tables.all(weapons).map((gun) => [
      gun.id,
      {
        shot: clip(gun.shotCue),
        reloads: clipTakes(gun.reloadCue),
        range: gun.range,
      },
    ]),
  );

  const slideTable = new Map<SlideSurfaceId, { readonly sound: number; readonly gain: number }>(
    tables.all(surfaces).map((row) => [
      row.id,
      {
        sound: clip(row.slide),
        gain: 0.11 + row.friction * 0.025,
      },
    ]),
  );

  const alerts = {
    headshot: clip("headshot"),
    shieldBreak: clip("shield-break"),
    shieldCrack: clip("shield-crack"),
    knock: clip("knock"),
    elimination: clip("elimination"),
    evoUp: clip("evo-up"),
    ringTick: clip("ring-tick"),
    hit: clip("hit"),
    stormHum: clip("ring-hum"),
  } as const;

  const climbClips = {
    grab: clip("climb-grab"),
    mantle: clip("climb-mantle"),
    equip: clip("equip"),
    touchdown: clip("touchdown"),
  } as const;

  const handheldClips = {
    swap: clip("swap"),
    equip: clip("equip"),
    ads: clip("ui-lock"),
    fragPin: clip("frag-pin"),
    cryoPin: clip("cryo-pin"),
    thermitePin: clip("thermite-pin"),
  } as const;

  const blasts = new Map<string, number>([
    ["frag", clip("frag-blast")],
    ["cryo-arc", clip("cryo-blast")],
    ["thermite", clip("thermite-blast")],
  ]);

  const room = roomMix(mixer, clip("indoor-tail"));

  const spawnLoop = (init: ComponentInit<typeof AudioSource3D.schema>) => {
    const id = presentation.spawn();
    addTransform3D(presentation, id);
    presentation.add(id, AudioSource3D, init);
    return id;
  };

  const ringSource = spawnLoop({
    sound: alerts.stormHum,
    bus: mix.storm,
    playing: false,
    volume: MIX_HIERARCHY.alerts.stormHum.volume,
    minDistance: 2,
    maxDistance: 24,
    priority: MIX_HIERARCHY.alerts.stormHum.priority,
    layers: coverLayer.layers,
    occludedGain: 0.62,
    occludedLowpassHz: 1800,
    occlusionSmooth: 0.12,
  });

  const slideSource = spawnLoop({
    sound: slideTable.get("earth")!.sound,
    bus: mix.movement,
    playing: false,
    priority: 2,
  });

  let listenerActor = options.listener;
  let listenerYaw = options.listenerYaw ?? 0;
  let listenerPitch = options.listenerPitch ?? 0;
  let lastEar: Vec3 = { x: 0, y: 0, z: 0 };
  let disposed = false;

  const pendingDamage: RoyaleDamageEvent[] = [];
  const pendingOutcomes: RoyaleOutcomeEvent[] = [];
  const pendingBlasts: RoyaleBlastEvent[] = [];
  const pendingTouchdowns: RoyaleTouchdownEvent[] = [];
  const pendingSteps: ReturnType<typeof Footstep.factory>[] = [];
  const shown = new Map<string, number>();
  const lastMotion = new Map<EntityId, { phase: string; climbTick: number }>();
  const lastHandheld = new Map<EntityId, { active: string; action: string }>();
  const lastAds = new Map<EntityId, boolean>();

  const cleanups: (() => void)[] = [
    app.onceEvent(
      Damage,
      (e) => [royaleEventKey(e), e.victim, e.victimLife, e.pellet, e.cause].join("/"),
      (e) => pendingDamage.push(e),
      correctionWindow,
    ),
    app.onceEvent(
      Outcome,
      (e) => [royaleEventKey(e), e.kind, e.target, e.targetLife].join("/"),
      (e) => pendingOutcomes.push(e),
      correctionWindow,
    ),
    app.onceEvent(Detonation, royaleEventKey, (e) => pendingBlasts.push(e), correctionWindow),
    app.onceEvent(
      Touchdown,
      (e) => [e.actor, e.life, e.launch].join("/"),
      (e) => pendingTouchdowns.push(e),
      correctionWindow,
    ),
    // Footsteps keep the default 3-tick tolerance so normal stride cadence is never suppressed.
    app.onceEvent(
      Footstep,
      (e) => e.actor,
      (e) => pendingSteps.push(e),
    ),
  ];

  function resetQueues() {
    pendingDamage.length = 0;
    pendingOutcomes.length = 0;
    pendingBlasts.length = 0;
    pendingTouchdowns.length = 0;
    pendingSteps.length = 0;
    shown.clear();
    lastMotion.clear();
    lastHandheld.clear();
    lastAds.clear();
    for (const voice of voices) mixer.stop(voice);
    voices.clear();
    room.enter(false);
  }

  cleanups.push(
    app.onTimelineSeek((delta) => {
      if (delta === 1 && app.executionPhase === "stepping_once") return;
      resetQueues();
    }),
  );

  function firstReceipt(key: string): boolean {
    if (shown.has(key)) return false;
    shown.set(key, world.tick);
    return true;
  }

  const hasMember = app.components.has(Member.name);
  const hasMotor = app.components.has(CharacterMotor3D.name);
  const hasMotion = app.components.has(Motion.name);
  const hasAction = app.components.has(Action.name);
  const hasAim = app.components.has(Aim.name);
  const memberQuery = hasMember ? world.query(Read(Member)) : undefined;
  const motionQuery = hasMotion ? world.query(Read(Motion), Read(Transform3D)) : undefined;
  const handheldQuery =
    hasAction && app.components.has(Inventory.name)
      ? world.query(Read(Inventory), Read(Action), Read(Transform3D))
      : undefined;
  const aimQuery = hasAim ? world.query(Read(Aim)) : undefined;
  const actorById = new Map<number, EntityId>();
  const ringQuery = app.components.has(Ring.name) ? world.query(Read(Ring)) : undefined;
  const gameZoneQuery = app.components.has(AudioZone3D.name)
    ? world.query(Read(AudioZone3D))
    : undefined;
  const presentationZoneQuery =
    app.hasPresentation && app.presentationComponents.has(AudioZone3D.name)
      ? app.presentation.query(Read(AudioZone3D))
      : undefined;

  function hasAcousticZones(): boolean {
    return (gameZoneQuery?.count() ?? 0) > 0 || (presentationZoneQuery?.count() ?? 0) > 0;
  }

  function findActor(actorId: number): EntityId | undefined {
    const id = actorById.get(actorId);
    return id && world.isAlive(id) ? id : undefined;
  }

  function setListener(actor: EntityId, yaw?: number, pitch?: number) {
    listenerActor = actor;
    if (yaw !== undefined) listenerYaw = yaw;
    if (pitch !== undefined) listenerPitch = pitch;
  }

  function playAlert(kind: keyof typeof MIX_HIERARCHY.alerts): VoiceId | undefined {
    if (disposed) return undefined;
    const cfg = MIX_HIERARCHY.alerts[kind];
    return play(alerts[kind], {
      bus: mix.feedback,
      volume: cfg.volume,
      priority: cfg.priority,
    });
  }

  function playShot(cue: RoyaleShotCue): VoiceId | undefined {
    if (disposed) return undefined;
    const gun = weaponClips.get(cue.weapon);
    if (!gun) return undefined;
    const relation = relationOf(world, listenerActor, cue.shooter);
    const tier =
      relation === "self"
        ? MIX_HIERARCHY.shot.self
        : relation === "ally"
          ? MIX_HIERARCHY.shot.ally
          : MIX_HIERARCHY.shot.enemy;
    const range = cue.range ?? Math.max(tier.maxDistance, gun.range * 0.85);
    const dist = detHypot(
      detHypot(cue.at.x - lastEar.x, cue.at.z - lastEar.z),
      cue.at.y - lastEar.y,
    );
    if (relation !== "self" && dist >= range) return undefined;

    let voice: VoiceId | undefined;
    let effectiveGain = tier.volume;
    if (relation === "self") {
      voice = playAt(gun.shot, cue.at, {
        bus: mix.weapons,
        volume: tier.volume,
        minDistance: tier.minDistance,
        maxDistance: range,
        priority: tier.priority,
        obstruction: {
          occludedGain: 1,
          layers: coverLayer.layers,
          body: cue.shooter,
        },
      });
    } else if (mixer.supports("voiceFilter")) {
      const cfg = relation === "ally" ? MIX_HIERARCHY.shot.ally : MIX_HIERARCHY.shot.enemy;
      voice = playAt(gun.shot, cue.at, {
        bus: mix.weapons,
        volume: cfg.volume,
        ...("pitch" in cfg ? { pitch: cfg.pitch } : {}),
        minDistance: cfg.minDistance,
        maxDistance: range,
        priority: cfg.priority,
        obstruction: {
          occludedGain: cfg.occludedGain,
          occludedLowpassHz: cfg.occludedLowpassHz,
          occlusionSmooth: cfg.occlusionSmooth,
          layers: coverLayer.layers,
          body: cue.shooter,
        },
      });
    } else {
      const cfg = relation === "ally" ? MIX_HIERARCHY.shot.ally : MIX_HIERARCHY.shot.enemy;
      const path = acousticPath(physics, lastEar, cue.at, false);
      effectiveGain = cfg.volume * path.gain;
      voice = playAt(gun.shot, cue.at, {
        bus: path.bus,
        volume: effectiveGain,
        ...("pitch" in cfg ? { pitch: cfg.pitch } : {}),
        minDistance: cfg.minDistance,
        maxDistance: range,
        priority: cfg.priority,
        // Exclude shooter capsule and scope conditional-layer probes to coverLayer without double-attenuating gain.
        obstruction: {
          occludedGain: 1,
          layers: coverLayer.layers,
          body: cue.shooter,
        },
      });
    }
    if (voice !== undefined && mixer.isPlaying(voice)) {
      track(room.reflect(cue.at, effectiveGain, range));
    }
    return voice;
  }

  function playFootstep(cue: RoyaleFootstepCue): VoiceId | undefined {
    if (disposed) return undefined;
    const weight = cue.weight ?? 1;
    const surface = surfaceAt(world, cue.support, cue.actor, cue.surface, cue.tag);
    const sound = clip(surface.step);
    const relation = relationOf(world, listenerActor, cue.actor);
    if (relation === "self") {
      return play(sound, {
        bus: mix.movement,
        volume: MIX_HIERARCHY.step.self.volume * weight * surface.gain,
        pitch: surface.pitch,
        priority: MIX_HIERARCHY.step.self.priority,
      });
    }
    const cfg = relation === "ally" ? MIX_HIERARCHY.step.ally : MIX_HIERARCHY.step.enemy;
    const pitchScale = "pitch" in cfg ? cfg.pitch : 1;
    if (mixer.supports("voiceFilter")) {
      return playAt(sound, cue.at, {
        bus: mix.movement,
        volume: cfg.volume * weight * surface.gain,
        pitch: surface.pitch * pitchScale,
        minDistance: cfg.minDistance,
        maxDistance: cfg.maxDistance,
        priority: cfg.priority,
        obstruction: {
          occludedGain: cfg.occludedGain,
          occludedLowpassHz: cfg.occludedLowpassHz,
          occlusionSmooth: cfg.occlusionSmooth,
          layers: coverLayer.layers,
          body: cue.actor,
        },
      });
    }
    const path = acousticPath(physics, lastEar, cue.at, true);
    return playAt(sound, cue.at, {
      bus: path.bus,
      volume: cfg.volume * weight * surface.gain * path.gain,
      pitch: surface.pitch * pitchScale,
      minDistance: cfg.minDistance,
      maxDistance: cfg.maxDistance,
      priority: cfg.priority,
    });
  }

  function playReload(cue: RoyaleReloadCue): VoiceId | undefined {
    if (disposed) return undefined;
    const gun = weaponClips.get(cue.weapon);
    if (!gun) return undefined;
    const sound = gun.reloads[cue.empty ? 1 : 0] ?? gun.reloads[0]!;
    const relation = relationOf(world, listenerActor, cue.actor);
    if (relation === "self") {
      return play(sound, {
        bus: mix.weapons,
        volume: MIX_HIERARCHY.reload.self.volume,
        priority: MIX_HIERARCHY.reload.self.priority,
      });
    }
    const cfg = relation === "ally" ? MIX_HIERARCHY.reload.ally : MIX_HIERARCHY.reload.enemy;
    if (mixer.supports("voiceFilter")) {
      return playAt(sound, cue.at, {
        bus: mix.weapons,
        volume: cfg.volume,
        ...("pitch" in cfg ? { pitch: cfg.pitch } : {}),
        minDistance: cfg.minDistance,
        maxDistance: cfg.maxDistance,
        priority: cfg.priority,
        obstruction: {
          occludedGain: cfg.occludedGain,
          occludedLowpassHz: cfg.occludedLowpassHz,
          occlusionSmooth: cfg.occlusionSmooth,
          layers: coverLayer.layers,
          body: cue.actor,
        },
      });
    }
    const path = acousticPath(physics, lastEar, cue.at, false);
    return playAt(sound, cue.at, {
      bus: path.bus,
      volume: cfg.volume * path.gain,
      ...("pitch" in cfg ? { pitch: cfg.pitch } : {}),
      minDistance: cfg.minDistance,
      maxDistance: cfg.maxDistance,
      priority: cfg.priority,
    });
  }

  function playClimb(cue: RoyaleClimbCue): VoiceId | undefined {
    if (disposed) return undefined;
    const relation = relationOf(world, listenerActor, cue.actor);
    const surface = surfaceAt(world, cue.support ?? NULL_ENTITY, cue.actor);
    const primary =
      cue.kind === "scramble"
        ? clip(surface.step)
        : cue.kind === "grab"
          ? climbClips.grab
          : climbClips.mantle;
    const pitch = cue.kind === "scramble" ? 1.18 * surface.pitch : 1;
    const gainScale = cue.kind === "scramble" ? 0.68 : cue.kind === "mantle" ? 1.05 : 0.95;

    const emitLayer = (sound: number, volScale: number, layerPitch: number) => {
      if (relation === "self") {
        return play(sound, {
          bus: mix.movement,
          volume: MIX_HIERARCHY.climb.self.volume * volScale,
          pitch: layerPitch,
          priority: MIX_HIERARCHY.climb.self.priority,
        });
      }
      const cfg = relation === "ally" ? MIX_HIERARCHY.climb.ally : MIX_HIERARCHY.climb.enemy;
      const pitchScale = "pitch" in cfg ? cfg.pitch : 1;
      if (mixer.supports("voiceFilter")) {
        return playAt(sound, cue.at, {
          bus: mix.movement,
          volume: cfg.volume * volScale,
          pitch: layerPitch * pitchScale,
          minDistance: cfg.minDistance,
          maxDistance: cfg.maxDistance,
          priority: cfg.priority,
          obstruction: {
            occludedGain: cfg.occludedGain,
            occludedLowpassHz: cfg.occludedLowpassHz,
            occlusionSmooth: cfg.occlusionSmooth,
            layers: coverLayer.layers,
            body: cue.actor,
          },
        });
      }
      const path = acousticPath(physics, lastEar, cue.at, true);
      return playAt(sound, cue.at, {
        bus: path.bus,
        volume: cfg.volume * volScale * path.gain,
        pitch: layerPitch * pitchScale,
        minDistance: cfg.minDistance,
        maxDistance: cfg.maxDistance,
        priority: cfg.priority,
      });
    };

    const voice = emitLayer(primary, gainScale, pitch);
    if (cue.kind === "grab") {
      emitLayer(climbClips.equip, 0.45, 1.15);
    } else if (cue.kind === "mantle") {
      emitLayer(climbClips.touchdown, 0.36, 1.14);
    }
    return voice;
  }

  const coalescedHits = new Map<string, CoalescedDamage>();

  function update(frame: FrameInfo, earOverride?: ListenerPose3D) {
    if (disposed) return;
    if (app.isEditorPreview) {
      resetQueues();
      return;
    }
    if (app.executionPhase === "paused_idle" || app.executionPhase === "scrub_resim") return;

    for (const voice of voices) if (!mixer.isPlaying(voice)) voices.delete(voice);

    // 1. Submit full 3D orthonormal listener basis.
    let earPose: ListenerPose3D;
    if (earOverride) {
      earPose = earOverride;
    } else if (
      listenerActor &&
      world.isAlive(listenerActor) &&
      world.has(listenerActor, Transform3D)
    ) {
      const sampled = sampleTransform3D(world, listenerActor, frame.alpha);
      const yaw =
        hasMotion && world.has(listenerActor, Motion)
          ? world.getField(listenerActor, Motion, "yaw")
          : listenerYaw;
      earPose = listenerBasisFromYawPitch(
        { x: sampled.m03, y: sampled.m13 + 1.5, z: sampled.m23 },
        yaw,
        listenerPitch,
        seat,
        listenerActor,
      );
    } else {
      earPose = listenerBasisFromYawPitch(lastEar, listenerYaw, listenerPitch, seat);
    }
    lastEar = { x: earPose.x, y: earPose.y, z: earPose.z };
    mixer.setListenerPoses3D([earPose], "nearest");

    // 2. Update indoor room reverb fallback & surface-tagged slide loop.
    // When live per-voice sends and AudioZone3D entities drive indoor acoustics, keep bus-level
    // room reverb dry to prevent stacking two feedback delay networks.
    const zonesDriveReverb =
      mixer.supports("reverb") && mixer.supports("voiceSend") && hasAcousticZones();
    if (listenerActor && world.isAlive(listenerActor)) {
      const support =
        hasMotor && world.has(listenerActor, CharacterMotor3D)
          ? world.getField(listenerActor, CharacterMotor3D, "support")
          : NULL_ENTITY;
      const surface = surfaceAt(world, support, listenerActor);
      const indoor = surface.indoor || (options.indoorCheck ? options.indoorCheck(lastEar) : false);
      room.enter(zonesDriveReverb ? false : indoor);

      const sliding =
        hasMotion &&
        world.has(listenerActor, Motion) &&
        world.getField(listenerActor, Motion, "phase") === "sliding";
      presentation.setField(slideSource, AudioSource3D, "playing", sliding);
      if (sliding) {
        const speed = world.getField(listenerActor, Motion, "tangentSpeed");
        const entry = slideTable.get(surface.surface)!;
        presentation.set(slideSource, Transform3D, lastEar);
        presentation.set(slideSource, AudioSource3D, {
          sound: entry.sound,
          volume: Math.min(1, Math.max(0.25, speed / 12)) * entry.gain,
          pitch: surface.pitch,
        });
      }
    } else {
      room.enter(false);
      presentation.setField(slideSource, AudioSource3D, "playing", false);
    }

    // 3. Position storm boundary hum loop if Royale Ring is present.
    if (ringQuery) {
      const ringEntity = ringQuery.first();
      if (ringEntity) {
        world.read(ringEntity, Ring, (ring) => {
          const active = ring.phase !== "pending" && ring.radius > 0;
          const dx = lastEar.x - ring.centerX;
          const dz = lastEar.z - ring.centerZ;
          const distance = detHypot(dx, dz);
          presentation.set(ringSource, Transform3D, {
            x: ring.centerX + (distance ? dx / distance : 1) * ring.radius,
            y: lastEar.y,
            z: ring.centerZ + (distance ? dz / distance : 0) * ring.radius,
          });
          presentation.setField(ringSource, AudioSource3D, "playing", active);
        });
      }
    }

    // 4. Prune dedup receipts beyond rollback window and rebuild actor table when needed.
    for (const [key, tick] of shown) {
      if (world.tick - tick >= ROLLBACK_WINDOW) shown.delete(key);
    }
    if (
      memberQuery &&
      (pendingOutcomes.length || pendingDamage.length || pendingTouchdowns.length)
    ) {
      actorById.clear();
      memberQuery.each((id, member) => actorById.set(member.actor, id));
    }

    const listenerMemberId =
      listenerActor && world.isAlive(listenerActor) && hasMember && world.has(listenerActor, Member)
        ? world.getField(listenerActor, Member, "actor")
        : -1;

    // 5. Consume rollback-safe Royale outcomes.
    for (const outcome of pendingOutcomes) {
      const actor = findActor(outcome.actor);
      const target = findActor(outcome.target);
      const key = `${outcome.kind}/${royaleEventKey(outcome)}/${outcome.target}`;
      if (!firstReceipt(key)) continue;
      if (
        outcome.kind === "shot" &&
        outcome.weapon !== "none" &&
        actor &&
        world.has(actor, Transform3D)
      ) {
        const pos = world.get(actor, Transform3D);
        playShot({ weapon: outcome.weapon, shooter: actor, at: pos });
      } else if (
        outcome.kind === "reload" &&
        outcome.weapon !== "none" &&
        actor &&
        world.has(actor, Transform3D)
      ) {
        const pos = world.get(actor, Transform3D);
        playReload({ weapon: outcome.weapon, empty: outcome.empty, actor, at: pos });
      } else if (outcome.kind === "knock" && outcome.actor === listenerMemberId) {
        playAlert("knock");
      } else if (outcome.kind === "elimination" && outcome.actor === listenerMemberId) {
        playAlert("elimination");
      } else if (outcome.kind === "respawn" && target && world.has(target, Transform3D)) {
        playAt(clip("respawn"), world.get(target, Transform3D), {
          bus: mix.gear,
          volume: 0.52,
          minDistance: 4,
          maxDistance: 28,
          priority: 4,
        });
      }
    }

    // 6. Coalesce multi-pellet Damage per action+victim before emitting listener-local alerts.
    coalescedHits.clear();
    for (const hit of pendingDamage) {
      if (hit.actor !== listenerMemberId || hit.actor === hit.victim) continue;
      const base = `${royaleEventKey(hit)}/${hit.victim}/${hit.victimLife}`;
      let group = coalescedHits.get(base);
      if (!group) {
        group = { shieldBroken: false, shieldHit: false, headshot: false, bodyHit: false };
        coalescedHits.set(base, group);
      }
      if (hit.levels.length) group.evoLevel = hit.levels.at(-1);
      if (!hit.disclosed) continue;
      if (hit.shieldBroken) group.shieldBroken = true;
      else if (hit.shield > 0) group.shieldHit = true;
      if (hit.health + hit.shield > 0) {
        if (hit.zone === "head") group.headshot = true;
        else group.bodyHit = true;
      }
    }
    for (const [base, group] of coalescedHits) {
      if (group.evoLevel && firstReceipt(`evo/${base}/${group.evoLevel}`)) {
        playAlert("evoUp");
      }
      if (group.shieldBroken) {
        if (firstReceipt(`shield-break/${base}`)) playAlert("shieldBreak");
      } else if (group.shieldHit && !shown.has(`shield-break/${base}`)) {
        if (firstReceipt(`shield-crack/${base}`)) playAlert("shieldCrack");
      }
      if (group.headshot) {
        if (firstReceipt(`headshot/${base}`)) playAlert("headshot");
      } else if (group.bodyHit && !shown.has(`headshot/${base}`)) {
        if (firstReceipt(`hit/${base}`)) playAlert("hit");
      }
    }

    // 7. Ordnance detonations (with reduced-host obstruction fallback).
    for (const blast of pendingBlasts) {
      if (!firstReceipt(`blast/${royaleEventKey(blast)}`)) continue;
      const sound = blasts.get(blast.item);
      if (sound === undefined) continue;
      let voice: VoiceId | undefined;
      let loudness = 0.68;
      if (mixer.supports("voiceFilter")) {
        voice = playAt(sound, blast, {
          bus: mix.weapons,
          volume: loudness,
          minDistance: 4,
          maxDistance: 45,
          priority: 4,
          obstruction: {
            occludedGain: 0.42,
            occludedLowpassHz: 1100,
            occlusionSmooth: 0.08,
            layers: coverLayer.layers,
          },
        });
      } else {
        const path = acousticPath(physics, lastEar, blast, false);
        loudness = 0.68 * path.gain;
        voice = playAt(sound, blast, {
          bus: path.bus,
          volume: loudness,
          minDistance: 4,
          maxDistance: 45,
          priority: 4,
        });
      }
      if (voice !== undefined && mixer.isPlaying(voice)) {
        track(room.reflect(blast, loudness, 45));
      }
    }

    // 8. Touchdowns.
    for (const contact of pendingTouchdowns) {
      const key = `touchdown/${contact.actor}/${contact.life}/${contact.launch}`;
      if (!firstReceipt(key)) continue;
      const actor = findActor(contact.actor);
      const relation = actor ? relationOf(world, listenerActor, actor) : "enemy";
      const volume = relation === "self" ? 0.56 : relation === "ally" ? 0.34 : 0.48;
      playAt(clip("touchdown"), contact, {
        bus: mix.movement,
        volume,
        minDistance: 3,
        maxDistance: 24,
        priority: relation === "enemy" ? 4 : 2,
      });
    }

    // 9. Footsteps.
    for (const step of pendingSteps) {
      const s: string | undefined = step.surface;
      const surface: SlideSurfaceId | undefined =
        s === "water" || s === "ice"
          ? "water"
          : s === "hard"
            ? "hard"
            : s === "earth" || s === "snow"
              ? "earth"
              : undefined;
      playFootstep({
        actor: step.actor,
        support: step.support,
        surface,
        tag: step.tag,
        at: step,
        weight: step.weight,
      });
    }

    // 10. Climb grab / scramble / mantle transitions.
    if (motionQuery) {
      for (const entity of lastMotion.keys()) {
        if (!world.isAlive(entity)) lastMotion.delete(entity);
      }
      motionQuery.each((id, motion, at) => {
        const prev = lastMotion.get(id);
        if (motion.phase === "climbing") {
          if (prev && prev.phase !== "climbing") {
            playClimb({ actor: id, kind: "grab", at });
          } else if (
            prev &&
            motion.climbTicks > 0 &&
            Math.floor(motion.climbTicks / 14) !== Math.floor(prev.climbTick / 14)
          ) {
            playClimb({ actor: id, kind: "scramble", at });
          }
        } else if (motion.phase === "vaulting" && prev && prev.phase !== "vaulting") {
          playClimb({ actor: id, kind: "mantle", at });
        }
        lastMotion.set(id, { phase: motion.phase, climbTick: motion.climbTicks });
      });
    }

    // 11. Handheld / equipment swap, holster, heal, and grenade pin cues.
    if (handheldQuery) {
      for (const entity of lastHandheld.keys()) {
        if (!world.isAlive(entity)) lastHandheld.delete(entity);
      }
      handheldQuery.each((id, kit, act, at) => {
        const prev = lastHandheld.get(id);
        if (prev) {
          const relation = relationOf(world, listenerActor, id);
          if (kit.active !== prev.active) {
            const sound = kit.active === "holstered" ? handheldClips.equip : handheldClips.swap;
            const bus = kit.active === "holstered" ? mix.gear : mix.weapons;
            const pitch = kit.active === "holstered" ? 0.92 : kit.active === "primary" ? 1 : 1.08;
            if (relation === "self") {
              play(sound, {
                bus,
                volume: kit.active === "holstered" ? 0.28 : 0.36,
                pitch,
                priority: 2,
              });
            } else if (relation === "ally" || relation === "enemy") {
              playAt(sound, at, {
                bus,
                volume: relation === "enemy" ? 0.24 : 0.16,
                pitch,
                minDistance: 2,
                maxDistance: 12,
                priority: 1,
              });
            }
          } else if (act.kind === "throwing" && prev.action !== "throwing" && relation === "self") {
            const pinSound =
              kit.lastThrow === "cryo-arc"
                ? handheldClips.cryoPin
                : kit.lastThrow === "thermite"
                  ? handheldClips.thermitePin
                  : handheldClips.fragPin;
            play(pinSound, { bus: mix.weapons, volume: 0.36, priority: 3 });
          } else if (act.kind === "using" && prev.action !== "using" && relation === "self") {
            play(handheldClips.equip, { bus: mix.gear, volume: 0.3, pitch: 1.05, priority: 2 });
          }
        }
        lastHandheld.set(id, { active: kit.active, action: act.kind });
      });
    }

    // 12. Subtle ADS raise/lower cue on Aim.ads transition for the local hero.
    if (aimQuery) {
      for (const entity of lastAds.keys()) {
        if (!world.isAlive(entity)) lastAds.delete(entity);
      }
      aimQuery.each((id, aim) => {
        const prev = lastAds.get(id);
        if (
          prev !== undefined &&
          aim.ads !== prev &&
          relationOf(world, listenerActor, id) === "self"
        ) {
          play(handheldClips.ads, {
            bus: mix.gear,
            volume: aim.ads ? 0.18 : 0.11,
            pitch: aim.ads ? 1.06 : 0.86,
            priority: aim.ads ? 2 : 1,
          });
        }
        lastAds.set(id, aim.ads);
      });
    }

    pendingDamage.length = 0;
    pendingOutcomes.length = 0;
    pendingBlasts.length = 0;
    pendingTouchdowns.length = 0;
    pendingSteps.length = 0;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    resetQueues();
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
    if (presentation.isAlive(ringSource)) presentation.destroyImmediate(ringSource);
    if (presentation.isAlive(slideSource)) presentation.destroyImmediate(slideSource);
    mixer.setListenerPoses3D(null);
  }

  context?.onCleanup(dispose);

  return {
    room,
    setListener,
    update,
    playShot,
    playFootstep,
    playReload,
    playClimb,
    playAlert,
    dispose,
  };
}
