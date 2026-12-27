import { ordnance, weapons } from "@project/tables";
import { VisualEffects, type VfxInstance } from "@takten/animation/vfx";
import { Assets } from "@takten/assets";
import { ROLLBACK_WINDOW, type App } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { bindParticles3D, Decal3D, type ParticleRows3D } from "@takten/graphics3d";
import { createRng, detCos, detHypot, detSin, type Vec3 } from "@takten/math";
import { createHitBuffer3D, Physics3D } from "@takten/physics3d";
import { effectLimits, trackRenderTimeline } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { addTransform3D, Transform3D } from "@takten/transform";
import { flat } from "../models";
import type { Team } from "../operators";
import type { CanSee } from "../sight";
import { occupancy } from "./compound";
import { Aim, Motion } from "./control";
import { Damage, Detonation, Outcome } from "./events";
import { Life, Member } from "./match";
import { surfaceAt, valleyMap } from "./valley";
import { createCombatParticleRig } from "./vfxPrograms";

const correction = { tolerance: ROLLBACK_WINDOW - 1 };
const MAX_TRACERS = 24;
const MAX_DECALS = 20;
const HEAVY_CRATER_WEAPONS = new Set<string>(["summit-bolt", "traverse", "breacher", "rime"]);

type Hit = ReturnType<typeof Damage.factory>;
type Result = ReturnType<typeof Outcome.factory>;
type Blast = ReturnType<typeof Detonation.factory>;

function actionKey(e: Hit | Result | Blast) {
  return [e.match, e.actor, e.life, e.generation, e.sequence].join("/");
}

interface Tracer {
  from: Vec3;
  to: Vec3;
  age: number;
  duration: number;
  width: number;
  color: number;
  opacity: number;
}

export function combatEffects(
  app: App,
  context: SceneContext,
  team: Team,
  movementBatches: number,
  player: EntityId,
) {
  const { world } = app;
  const tables = app.get(Tables);
  const assets = app.get(Assets);
  const effects = app.get(VisualEffects);
  const physics = app.get(Physics3D);
  const map = valleyMap(tables);
  const rayHit = createHitBuffer3D();
  const handles = {
    muzzle: assets.asset("vfx", "muzzle-flash.vfx.json"),
    earth: assets.asset("vfx", "earth-impact.vfx.json"),
    water: assets.asset("vfx", "water-splash.vfx.json"),
    spark: assets.asset("vfx", "metal-spark.vfx.json"),
    headshot: assets.asset("vfx", "headshot.vfx.json"),
    shield: assets.asset("vfx", "shield-crack.vfx.json"),
    evo: assets.asset("vfx", "evo-up.vfx.json"),
    knock: assets.asset("vfx", "knock.vfx.json"),
    revive: assets.asset("vfx", "revive.vfx.json"),
    respawn: assets.asset("vfx", "respawn.vfx.json"),
  };
  const craterTexture = assets.asset("texture", "contact.png");
  const blasts = new Map(
    tables.all(ordnance).map((row) => [row.id, assets.byPath("vfx", row.effect + ".vfx.json")]),
  );
  context.onCleanup(assets.retain([...Object.values(handles), ...blasts.values(), craterTexture]));

  const particleRig = createCombatParticleRig(app, physics, map.elevation);

  const tracers: Tracer[] = [];
  const tracerRows: ParticleRows3D = {
    emitter: "bullet-tracers",
    priority: "impact",
    get count() {
      return tracers.length;
    },
    worldPosition: (i) => tracers[i]!.from,
    value(name, i) {
      const row = tracers[i]!;
      switch (name) {
        case "from":
          return row.from;
        case "to":
          return row.to;
        case "width":
          return row.width;
        case "color":
          return row.color;
        case "opacity":
          return row.opacity;
        default:
          throw Error("bullet-tracers: unknown attribute " + name);
      }
    },
  };

  const bindTracers = () =>
    bindParticles3D(app, tracerRows, [
      {
        kind: "beam",
        from: "from",
        to: "to",
        width: "width",
        color: "color",
        opacity: "opacity",
        blend: "add",
      },
    ]);
  let epoch = trackRenderTimeline(app);
  let releaseTracers = bindTracers();

  const decals: EntityId[] = [];
  let decalCursor = 0;

  function stampDecal(at: Vec3, width: number, tint: number, opacity: number) {
    let entity: EntityId;
    if (decals.length < MAX_DECALS) {
      entity = app.presentation.spawn();
      addTransform3D(app.presentation, entity, {
        ...flat,
        x: at.x,
        y: at.y + 0.08,
        z: at.z,
      });
      app.presentation.add(entity, Decal3D, {
        visible: true,
        layer: 0,
        texture: craterTexture,
        width,
        height: width,
        depth: 0.75,
        receiverMask: 1,
        normalCos: 0.2,
        order: decals.length,
        tint,
        opacity,
        fallback: "color",
      });
      decals.push(entity);
      return;
    }
    entity = decals[decalCursor % MAX_DECALS]!;
    decalCursor++;
    app.presentation.set(entity, Transform3D, {
      ...flat,
      x: at.x,
      y: at.y + 0.08,
      z: at.z,
    });
    app.presentation.set(entity, Decal3D, {
      visible: true,
      width,
      height: width,
      tint,
      opacity,
      order: decalCursor + MAX_DECALS,
    });
  }

  const hits: Hit[] = [];
  const results: Result[] = [];
  const explosions: Blast[] = [];
  context.onCleanup(
    app.onceEvent(
      Damage,
      (e) => [actionKey(e), e.victim, e.victimLife, e.pellet, e.cause].join("/"),
      (e) => hits.push(e),
      correction,
    ),
  );
  context.onCleanup(
    app.onceEvent(
      Outcome,
      (e) => [actionKey(e), e.kind, e.target, e.targetLife].join("/"),
      (e) => results.push(e),
      correction,
    ),
  );
  context.onCleanup(app.onceEvent(Detonation, actionKey, (e) => explosions.push(e), correction));

  const actors = world.query(Read(Member));
  const ids = new Map<number, EntityId>();
  const live = new Map<VfxInstance, number>();
  // A changed pellet grouping must not replay feedback for the same confirmed action.
  const shown = new Map<string, number>();
  let lastTick = world.tick;

  function clearArraysAndActors() {
    tracers.length = 0;
    if (!app.presentation.disposed) {
      for (const entity of decals) {
        if (app.presentation.isAlive(entity)) {
          app.presentation.setField(entity, Decal3D, "visible", false);
        }
      }
    }
  }

  function clear() {
    hits.length = results.length = explosions.length = 0;
    for (const instance of live.keys()) instance.cancel();
    live.clear();
    shown.clear();
    clearArraysAndActors();
    particleRig.clear();
  }

  context.onCleanup(() => {
    clear();
    releaseTracers();
    particleRig.dispose();
    if (!app.presentation.disposed) {
      for (const entity of decals) {
        if (app.presentation.isAlive(entity)) app.presentation.destroyImmediate(entity);
      }
    }
    decals.length = 0;
  });
  context.onCleanup(
    app.onTimelineSeek((delta) => {
      if (delta === 1 && app.executionPhase === "stepping_once") return;
      clear();
      lastTick = world.tick;
    }),
  );

  function currentLife(actor: number, life: number) {
    const id = ids.get(actor);
    if (id && world.getField(id, Life, "life") === life) return id;
    return undefined;
  }

  function first(key: string) {
    if (shown.has(key)) return false;
    shown.set(key, world.tick);
    return true;
  }

  function poseInput(canSee: CanSee) {
    if (!hits.length && !results.length && !explosions.length) return;
    ids.clear();
    actors.each((id, member) => ids.set(member.actor, id));
    for (const [key, step] of shown) if (world.tick - step >= ROLLBACK_WINDOW) shown.delete(key);

    // Start recoil before animation and keep the same accepted shots for the solved sockets.
    let kept = 0;
    for (const e of results) {
      if (e.kind === "shot") {
        const shooter = currentLife(e.actor, e.life);
        if (!shooter || !world.has(shooter, Transform3D)) continue;
        const visible = team.visible(shooter);
        if (!visible && !world.read(shooter, Transform3D, ({ x, y, z }) => canSee(x, z, y + 1.2)))
          continue;
        if (!first("shot/" + actionKey(e))) continue;
        if (visible) team.recoil(shooter);
      }
      results[kept++] = e;
    }
    results.length = kept;
  }

  function sockets(canSee: CanSee, dtOverride?: number) {
    if (!epoch()) {
      releaseTracers();
      clearArraysAndActors();
      epoch = trackRenderTimeline(app);
      releaseTracers = bindTracers();
    }
    const tickDelta = Math.max(0, world.tick - lastTick);
    lastTick = world.tick;
    const dt = dtOverride ?? tickDelta / 60;

    if (dt > 0) {
      for (let i = tracers.length - 1; i >= 0; i--) {
        const tr = tracers[i]!;
        tr.age += dt;
        if (tr.age >= tr.duration) {
          tracers[i] = tracers[tracers.length - 1]!;
          tracers.pop();
        } else {
          const t = tr.age / tr.duration;
          tr.opacity = 1 - t * t;
        }
      }
    }

    for (const play of live.keys()) if (play.state === "retired") live.delete(play);
    if (hits.length || results.length || explosions.length) {
      // Keep every movement batch available during a dense firefight.
      let room = effectLimits.low.drawables - movementBatches;
      for (const cost of live.values()) room -= cost;
      const play = (handle: number, at: Vec3, seed: number, cost = 1) => {
        if (room < cost) return;
        const { x, y, z } = at;
        const instance = effects.start(handle, { x, y, z, seed, clock: "scaled" });
        live.set(instance, cost);
        room -= cost;
      };
      const burst = (name: keyof typeof handles, id: EntityId, seed: number) => {
        world.read(id, Transform3D, ({ x, y, z }) =>
          play(handles[name], { x, y: y + (name === "headshot" ? 0.69 : 0.12), z }, seed),
        );
      };

      for (const e of results) {
        if (e.kind === "shot") {
          const shooter = ids.get(e.actor)!;
          const shooterPos = world.get(shooter, Transform3D);

          const muzzleMatrix = team.socket(shooter, "muzzle");
          const yaw = world.has(shooter, Motion) ? world.getField(shooter, Motion, "yaw") : 0;
          const fwdX = -detSin(yaw);
          const fwdZ = -detCos(yaw);
          const muzzlePos: Vec3 = muzzleMatrix
            ? { x: muzzleMatrix.m03, y: muzzleMatrix.m13, z: muzzleMatrix.m23 }
            : {
                x: shooterPos.x + fwdX * 0.8,
                y: shooterPos.y + 0.45,
                z: shooterPos.z + fwdZ * 0.8,
              };

          play(handles.muzzle, muzzlePos, e.sequence, 2);
          particleRig.emitFlashLight(muzzlePos, 3.6, 7, 0xffb84d);
          particleRig.emitMuzzleEmbers(muzzlePos, { x: fwdX, y: 0, z: fwdZ }, 4);

          const aim = world.has(shooter, Aim) ? world.get(shooter, Aim) : undefined;
          let end: Vec3;
          if (aim && (aim.endX !== 0 || aim.endY !== 0 || aim.endZ !== 0)) {
            end = { x: aim.endX, y: aim.endY, z: aim.endZ };
          } else {
            const weaponDef = e.weapon !== "none" ? tables.tryGet(weapons, e.weapon) : undefined;
            const reach = weaponDef?.range ?? 48;
            const hit =
              physics.stepIndex !== undefined &&
              physics.rayFirst(muzzlePos, { x: fwdX, y: 0, z: fwdZ }, reach, rayHit, {
                layers: 1,
                exclude: shooter,
              });
            const dist = hit ? rayHit.distance : reach;
            end = {
              x: muzzlePos.x + fwdX * dist,
              y: muzzlePos.y,
              z: muzzlePos.z + fwdZ * dist,
            };
          }

          const dx = end.x - muzzlePos.x;
          const dy = end.y - muzzlePos.y;
          const dz = end.z - muzzlePos.z;
          const segLen = detHypot(detHypot(dx, dz), dy);
          if (segLen > 0.15) {
            if (tracers.length >= MAX_TRACERS) tracers.shift();
            const duration = e.weapon === "summit-bolt" || e.weapon === "traverse" ? 0.11 : 0.065;
            tracers.push({
              from: { ...muzzlePos },
              to: { ...end },
              age: 0,
              duration,
              width: e.weapon === "summit-bolt" || e.weapon === "traverse" ? 0.07 : 0.048,
              color: e.weapon === "summit-bolt" || e.weapon === "traverse" ? 0xfff1b0 : 0xffd584,
              opacity: 1,
            });
          }

          // Eject spinning brass shell casing via @takten/particles 3D physics + ground bounce
          const ejectMatrix = team.socket(shooter, "eject");
          const ejectPos: Vec3 = ejectMatrix
            ? { x: ejectMatrix.m03, y: ejectMatrix.m13, z: ejectMatrix.m23 }
            : { x: muzzlePos.x - fwdZ * 0.14, y: muzzlePos.y, z: muzzlePos.z + fwdX * 0.14 };
          const rng = createRng((e.sequence * 2654435761) >>> 0);
          const rightX = detCos(yaw);
          const rightZ = -detSin(yaw);
          const lateral = 1.9 + rng() * 0.9;
          const up = 2.2 + rng() * 0.9;
          particleRig.emitCasing(ejectPos, {
            x: rightX * lateral - fwdX * 0.35,
            y: up,
            z: rightZ * lateral - fwdZ * 0.35,
          });

          // Surface impact VFX + programmable @takten/particles burst when hitting non-actor geometry
          if (
            aim &&
            !aim.target &&
            segLen > 0.25 &&
            physics.stepIndex !== undefined &&
            physics.rayFirst(
              muzzlePos,
              { x: dx / segLen, y: dy / segLen, z: dz / segLen },
              segLen + 0.35,
              rayHit,
              { layers: 1, exclude: shooter },
            )
          ) {
            const hitAt = { ...rayHit.point };
            if (canSee(hitAt.x, hitAt.z, hitAt.y)) {
              const indoor = occupancy(map, hitAt).groups !== 0;
              const kind = indoor ? "hard" : surfaceAt(hitAt.x, hitAt.z);
              const impactHandle =
                kind === "water" ? handles.water : kind === "hard" ? handles.spark : handles.earth;
              play(impactHandle, hitAt, e.sequence + 17, 3);
              particleRig.emitImpact(
                kind === "water" ? "water" : kind === "hard" ? "hard" : "earth",
                hitAt,
                rayHit.normal,
              );
              if (kind !== "water" && HEAVY_CRATER_WEAPONS.has(e.weapon)) {
                stampDecal(hitAt, 0.42, 0x1d1915, 0.65);
              }
            }
          }
        } else if (e.kind === "knock" || e.kind === "revive" || e.kind === "respawn") {
          const target = currentLife(e.target, e.targetLife);
          if (
            target &&
            team.visible(target) &&
            first([e.kind, actionKey(e), e.target, e.targetLife].join("/"))
          )
            burst(e.kind, target, e.sequence);
        }
      }

      for (const hit of hits) {
        const shooter = currentLife(hit.actor, hit.life);
        if (shooter && team.visible(shooter))
          for (const [index, level] of hit.levels.entries())
            if (first(["evo", actionKey(hit), level].join("/")))
              burst("evo", shooter, hit.sequence + index);
        if (!hit.disclosed) continue;
        // A lethal hit can retire both models before this frame publishes the impact.
        const victim = currentLife(hit.victim, hit.victimLife);
        if (!victim || !world.has(victim, Transform3D)) continue;
        if (
          !team.visible(victim) &&
          !world.read(victim, Transform3D, ({ x, y, z }) => canSee(x, z, y))
        )
          continue;
        if (
          hit.shieldBroken &&
          first(["shield", actionKey(hit), hit.victim, hit.victimLife].join("/"))
        )
          burst("shield", victim, hit.sequence);
        if (shooter && shooter === player && hit.zone === "head" && hit.health + hit.shield > 0) {
          if (first(["head", actionKey(hit), hit.victim, hit.victimLife].join("/")))
            burst("headshot", victim, hit.sequence);
        }
      }

      for (const e of explosions)
        if (canSee(e.x, e.z, e.y) && first("ordnance/" + actionKey(e))) {
          play(blasts.get(e.item)!, e, e.sequence, 2);
          const lightTint =
            e.item === "cryo-arc" ? 0x6dfaff : e.item === "thermite" ? 0xff661a : 0xffb445;
          particleRig.emitFlashLight(e, 4.8, 16, lightTint);
          particleRig.emitImpact(e.item === "cryo-arc" ? "water" : "earth", e);
          const tint =
            e.item === "thermite" ? 0x2e170c : e.item === "cryo-arc" ? 0x1a2c38 : 0x1a1714;
          stampDecal(e, e.item === "thermite" ? 2.4 : 2.1, tint, 0.78);
        }

      hits.length = results.length = explosions.length = 0;
    }

    particleRig.advance(dt);
  }

  return { poseInput, sockets };
}
