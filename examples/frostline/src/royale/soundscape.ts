import { audio, surfaces, weapons } from "@project/tables";
import type { AssetsApi } from "@takten/assets";
import { AudioMixer, type AudioMixerApi, type SoundConfig } from "@takten/audio";
import { AudioSource3D } from "@takten/audio/spatial3d";
import type { App, FrameInfo } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import { detHypot, type Vec3 } from "@takten/math";
import { CharacterMotor3D, Physics3D, type Physics3DApi } from "@takten/physics3d";
import type { SceneContext } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { coverLayer } from "../hits";
import { mix } from "../mix";
import type { Models } from "../models";
import { AcousticFloor, Detonated, Footstep, relayEntity, Round, Shot, Soldier } from "../state";

/** AudioPlugin builds its pools before the App's table rows are available. */
export function soundBank(ids: readonly string[]) {
  const sounds: Record<string, SoundConfig> = {
    "indoor-tail.wav": { cooldown: 0.12, maxConcurrent: 2 },
    "swap.wav": { maxConcurrent: 1, cooldown: 0.09 },
    "pickup.wav": { cooldown: 0.14 },
    "wound.wav": { cooldown: 0.14 },
    "hit.wav": { maxConcurrent: 3 },
    "frag-blast.wav": { maxConcurrent: 3 },
  };
  for (const id of ids) {
    const shot = id.endsWith("-shot");
    if (!shot && !id.startsWith("step-")) continue;
    sounds[id + "-a.wav"] = {
      others: [id + "-b.wav", id + "-c.wav"],
      pitch: [0.985, 1.015],
      volume: [0.94, 1],
      group: shot ? "reports" : "steps",
      maxConcurrent: shot ? 6 : 4,
    };
  }
  return {
    sounds,
    maxVoices: 24,
    groups: {
      reports: { count: 6, seconds: 0.05, boost: 1.12 },
      steps: { count: 4, seconds: 0.06, boost: 1.1 },
    },
  };
}

const relayGuns = { rifle: "carbine", scatter: "breacher", marksman: "marksman" } as const;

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

export function floorAt(world: World, support: EntityId) {
  const tagged = !!support && world.isAlive(support) && world.has(support, AcousticFloor);
  const material = tagged ? world.getField(support, AcousticFloor, "material") : "snow";
  const hard = material === "wood" || material === "metal";
  return {
    indoor: tagged && world.getField(support, AcousticFloor, "indoor"),
    step: material === "wood" ? "step-wood" : material === "snow" ? "step-snow" : "step-metal",
    surface: hard ? "hard" : material,
  } as const;
}

/** Room effects sit above weapons and movement. A muted wet path can glide back in. */
export function roomMix(mixer: AudioMixerApi, tail: number) {
  let state: "dry" | "wet" | "baked" | "off" | undefined;
  return {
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

/** The mixer's built-in obstruction applies gain only. Route just the blocked source through a filtered child bus. */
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

export function soundscape(app: App, context: SceneContext, view: Models, player: EntityId) {
  const { world } = app;
  const mixer = app.get(AudioMixer);
  const physics = app.get(Physics3D);
  const tables = app.get(Tables);
  const listener = relayEntity(world, "listener");
  const clip = (id: (typeof audio.ids)[number]) =>
    view.assets.byPath("sound", tables.get(audio, id).files[0]!);
  const room = roomMix(mixer, clip("indoor-tail"));
  const slides = new Map(
    tables.all(surfaces).map((surface) => [
      surface.id,
      {
        sound: clip(surface.slide),
        gain: 0.11 + surface.friction * 0.025,
      },
    ]),
  );
  const ring = view.node({});
  const slide = view.node({});
  view.world.add(ring, AudioSource3D, {
    sound: clip("ring-hum"),
    bus: mix.storm,
    playing: false,
    volume: 0.31,
    minDistance: 1.5,
    maxDistance: 18,
    priority: 2,
    layers: 1,
    occludedGain: 0.58,
  });
  view.world.add(slide, AudioSource3D, { bus: mix.movement, playing: false, priority: 1 });
  const shots: ReturnType<typeof Shot.factory>[] = [];
  const blasts: ReturnType<typeof Detonated.factory>[] = [];
  const steps: ReturnType<typeof Footstep.factory>[] = [];
  context.onCleanup(
    app.onceEvent(
      Shot,
      (e) => e.owner * 16 + e.pellet,
      (e) => {
        if (e.pellet === 0) shots.push(e);
      },
    ),
  );
  context.onCleanup(
    app.onceEvent(
      Detonated,
      (e) => e.id,
      (e) => blasts.push(e),
    ),
  );
  context.onCleanup(
    app.onceEvent(
      Footstep,
      (e) => e.actor,
      (e) => steps.push(e),
    ),
  );
  function clear() {
    shots.length = blasts.length = steps.length = 0;
    room.enter(false);
  }
  context.onCleanup(app.onTimelineSeek(clear));
  context.onCleanup(clear);

  return ({ alpha }: FrameInfo) => {
    if (app.isEditorPreview) {
      clear();
      return;
    }
    if (app.executionPhase === "paused_idle" || app.executionPhase === "scrub_resim") return;
    const pose = sampleTransform3D(world, listener, alpha);
    const ear = { x: pose.m03, y: pose.m13, z: pose.m23 };
    world.read(world.query(Round).first(), Round, (round) =>
      world.read(player, CharacterMotor3D, (motor) => {
        const floor = floorAt(world, motor.support);
        const active = round.phase === "active";
        room.enter(active && floor.indoor);
        const dx = ear.x - round.centerX;
        const dz = ear.z - round.centerZ;
        const distance = detHypot(dx, dz);
        const radius = round.radius;
        view.world.set(ring, Transform3D, {
          x: round.centerX + (distance ? dx / distance : 1) * radius,
          y: ear.y,
          z: round.centerZ + (distance ? dz / distance : 0) * radius,
        });
        view.world.setField(ring, AudioSource3D, "playing", active && radius > 0);
        const sliding =
          active &&
          motor.phase === "supported" &&
          motor.gait > 0.25 &&
          world.getField(player, Soldier, "dash") > 0;
        view.world.setField(slide, AudioSource3D, "playing", sliding);
        if (sliding) {
          const surface = slides.get(floor.surface)!;
          view.world.set(slide, Transform3D, ear);
          view.world.set(slide, AudioSource3D, {
            sound: surface.sound,
            volume: Math.min(1, motor.gait / 12) * surface.gain,
          });
        }
      }),
    );
    function report(sound: number, at: Vec3, volume: number, range: number, priority: number) {
      if (detHypot(at.x - ear.x, at.z - ear.z) >= range) return;
      const path = acousticPath(physics, ear, at, false);
      const loudness = volume * path.gain;
      const voice = mixer.playAt3D(sound, at, {
        bus: path.bus,
        volume: loudness,
        minDistance: 3,
        maxDistance: range,
        priority,
      });
      if (voice !== undefined && mixer.isPlaying(voice)) room.reflect(at, loudness, range);
    }
    for (const shot of shots) {
      const gun = relayGuns[shot.weapon];
      const own = shot.owner === player;
      report(clip(tables.get(weapons, gun).shotCue), shot, own ? 0.56 : 0.32, 25, own ? 3 : 1);
    }
    for (const blast of blasts) report(clip("frag-blast"), blast, 0.62, 40, 2);
    for (const step of steps) {
      const own = step.actor === player;
      const sound = clip(floorAt(world, step.support).step);
      if (own) mixer.play(sound, { bus: mix.movement, volume: 0.135 * step.weight });
      else {
        const path = acousticPath(physics, ear, step, true);
        mixer.playAt3D(sound, step, {
          bus: path.bus,
          minDistance: 3,
          maxDistance: 13,
          volume: 0.36 * step.weight * path.gain,
          priority: 2,
        });
      }
    }
    shots.length = blasts.length = steps.length = 0;
  };
}
