import { makeNoise3D } from "@takten/ai/spatial";
import { Assets } from "@takten/assets";
import { mix } from "./mix";
import { emitSound3D } from "@takten/audio/spatial3d";
import type { App } from "@takten/core";
import { NULL_ENTITY, Read, type EntityId } from "@takten/ecs";
import { detHypot, type Vec3 } from "@takten/math";
import {
  createHitBuffer3D,
  Physics3D,
  Physics3DSettings,
  type Physics3DApi,
} from "@takten/physics3d";
import { markSceneOwned } from "@takten/scene/runtime";
import { addTransform3D, Transform3D } from "@takten/transform";
import { muzzleHeight } from "./sight";
import {
  Detonated,
  Frag,
  Soldier,
  fuseTicks,
  relayEntity,
  type Fighter,
  type Match,
} from "./state";

const shell = { shape: "sphere", radius: 0.12 } as const;
const cover = { layers: 1 } as const;
export const blastRadius = 4.8;
export const releaseTick = 16;

type Velocity = { vx: number; vy: number; vz: number };

const releaseAim = { x: 0, y: 0, z: 0 };
const sweepDir = { x: 0, y: 0, z: 0 };
const sweepHit = createHitBuffer3D();
const flyFilter = { layers: 1, exclude: NULL_ENTITY as EntityId };
const blastDir = { x: 0, y: 0, z: 0 };
const blastEpicenter = { x: 0, y: 0, z: 0 };

function release(physics: Physics3DApi, at: Vec3, hero: Fighter, gravityY: number) {
  releaseAim.x = hero.aimX;
  releaseAim.y = 0;
  releaseAim.z = hero.aimZ;
  const origin = { x: at.x, y: 1.58, z: at.z };
  const obstacle = physics.sweepFirst(shell, origin, releaseAim, 0.64, sweepHit, cover);
  const offset = obstacle ? Math.max(0, sweepHit.distance - 0.025) : 0.64;
  origin.x += releaseAim.x * offset;
  origin.z += releaseAim.z * offset;
  // With the fixed-step gravity below (-18 m/s²) the shell reaches snow level after 0.852 seconds.
  const gravity = Math.max(1, Math.abs(gravityY));
  const flightTime = 0.852 * (18 / gravity);
  const speed = (hero.throwRange - offset) / flightTime;
  return { origin, velocity: { vx: releaseAim.x * speed, vy: 6.1, vz: releaseAim.z * speed } };
}

// Only static cover influences the arc, so the UI can replay the exact same fixed steps.
function fly(
  physics: Physics3DApi,
  at: Vec3,
  v: Velocity,
  snow: EntityId,
  gravityY: number,
  dt: number,
) {
  if (!v.vx && !v.vy && !v.vz) return;
  v.vy += gravityY * dt;
  const speed = detHypot(detHypot(v.vx, v.vz), v.vy);
  if (!speed) return;
  // Snow absorbs the impact. Resolve its flat surface exactly, and sweep for hard cover
  // up to the same point. This also avoids a grazing cast against a 320 m box.
  const toSnow = v.vy < 0 ? (shell.radius - at.y) / v.vy : Infinity;
  const travelTime = Math.min(dt, toSnow);
  sweepDir.x = v.vx;
  sweepDir.y = v.vy;
  sweepDir.z = v.vz;
  flyFilter.exclude = snow;
  const hit = physics.sweepFirst(shell, at, sweepDir, speed * travelTime, sweepHit, flyFilter);
  const stepDt = hit ? Math.max(0, sweepHit.distance - 0.002) / speed : travelTime;
  at.x += v.vx * stepDt;
  at.y += v.vy * stepDt;
  at.z += v.vz * stepDt;
  if (!hit && toSnow > stepDt) return;
  if (!hit || sweepHit.initialOverlap || (sweepHit.normal.y > 0.7 && Math.abs(v.vy) < 1.15)) {
    v.vx = v.vy = v.vz = 0;
    return;
  }
  const n = sweepHit.normal;
  const normalSpeed = v.vx * n.x + v.vy * n.y + v.vz * n.z;
  v.vx = (v.vx - 1.72 * normalSpeed * n.x) * 0.45;
  v.vy = (v.vy - 1.72 * normalSpeed * n.y) * 0.45;
  v.vz = (v.vz - 1.72 * normalSpeed * n.z) * 0.45;
}

export function trajectory(app: App, at: Vec3, hero: Fighter) {
  const physics = app.get(Physics3D);
  if (physics.stepIndex === undefined) return [];
  const snow = relayEntity(app.world, "snow");
  const gravityY = app.world.resource(Physics3DSettings).gravityY;
  const dt = app.stepDt;
  const { origin, velocity } = release(physics, at, hero, gravityY);
  const path = [{ ...origin }];
  for (let tick = 1; tick < fuseTicks; tick++) {
    fly(physics, origin, velocity, snow, gravityY, dt);
    if (!velocity.vx && !velocity.vy && !velocity.vz) break;
    if (tick % 4 === 0) path.push({ ...origin });
  }
  path.push(origin);
  return path;
}

export function grenades(
  app: App,
  hurt: (round: Match, victim: EntityId, points: number, source: EntityId, from: Vec3) => void,
) {
  const { world } = app;
  const physics = app.get(Physics3D);
  const boom = app.tryGet(Assets)?.asset("sound", "burst.wav");
  const fragments = world.query(Frag, Transform3D);
  const targets = world.query(Read(Soldier), Read(Transform3D));
  function launch(owner: EntityId, at: Vec3, hero: Fighter) {
    if (physics.stepIndex === undefined) return;
    const id = world.spawn();
    markSceneOwned(world, id);
    const gravityY = world.resource(Physics3DSettings).gravityY;
    const { origin, velocity } = release(physics, at, hero, gravityY);
    addTransform3D(world, id, origin);
    world.add(id, Frag, { owner, ...velocity });
    hero.grenade--;
  }

  function explode(id: EntityId, at: Vec3, source: EntityId, round: Match, dealDamage: boolean) {
    blastEpicenter.x = at.x;
    blastEpicenter.y = Math.max(0.36, at.y);
    blastEpicenter.z = at.z;
    if (dealDamage) makeNoise3D(world, blastEpicenter, 36, source);
    if (boom !== undefined)
      emitSound3D(world, boom, {
        at: blastEpicenter,
        minDistance: 6,
        maxDistance: 40,
        priority: 2,
        bus: mix.weapons,
        volume: 0.62,
        obstruction: { layers: 1, occludedGain: 0.42 },
      });
    world.events.emit(Detonated, (event) => {
      event.id = id;
      event.x = at.x;
      event.y = blastEpicenter.y;
      event.z = at.z;
    });
    if (dealDamage) {
      // Resolve all opponents before the thrower's own damage to make ties independent of query order.
      let selfDamage = 0;
      targets.each((victim, actor, target) => {
        if (!actor.health) return;
        blastDir.x = target.x - at.x;
        blastDir.y = muzzleHeight - blastEpicenter.y;
        blastDir.z = target.z - at.z;
        const distance = detHypot(detHypot(blastDir.x, blastDir.z), blastDir.y);
        if (distance >= blastRadius) return;
        if (distance > 0.01 && physics.occluded(blastEpicenter, blastDir, distance, cover)) return;
        const points = Math.round(188 * Math.min(1, (blastRadius - distance) / 3.55));
        if (victim === source) selfDamage = points;
        else if (points) hurt(round, victim, points, source, blastEpicenter);
      });
      if (selfDamage) hurt(round, source, selfDamage, source, blastEpicenter);
    }
    world.commands.destroy(id);
  }

  function advance(round: Match, defaultOwner: EntityId, dt: number) {
    if (physics.stepIndex === undefined || fragments.isEmpty()) return;
    const snow = relayEntity(world, "snow");
    const gravityY = world.resource(Physics3DSettings).gravityY;
    const active = round.phase === "active";
    fragments.each((id, frag, at) => {
      const owner = frag.owner === NULL_ENTITY ? defaultOwner : frag.owner;
      if (!--frag.fuse) return explode(id, at, owner, round, active && round.phase === "active");
      fly(physics, at, frag, snow, gravityY, dt);
    });
  }
  return { launch, advance };
}
