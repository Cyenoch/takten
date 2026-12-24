import { Senses3D } from "@takten/ai/spatial";
import type { App } from "@takten/core";
import { NULL_ENTITY, Read, type EntityId } from "@takten/ecs";
import { detAtan2, detCos, detHypot, detSin, type Vec3 } from "@takten/math";
import { Navigation3D, NavAgent3D, setDestination3D } from "@takten/navigation/spatial";
import { Transform3D } from "@takten/transform";
import { Member } from "./royale/match";
import { blastRadius } from "./grenades";
import { Frag, isGun, packs, Soldier, Tactics, type Fighter, type Gun, type Match } from "./state";

function turn(bot: Fighter, dx: number, dz: number, error: number) {
  const angle = detAtan2(bot.aimX * dz - bot.aimZ * dx, bot.aimX * dx + bot.aimZ * dz) + error;
  const step = Math.min(0.135, Math.max(-0.135, angle));
  const heading = detAtan2(bot.aimZ, bot.aimX) + step;
  bot.aimX = detCos(heading);
  bot.aimZ = detSin(heading);
  return Math.abs(angle) < 0.21;
}

function archetypeGun(slot: number): Gun {
  const kind = slot % 5;
  if (kind === 2) return "scatter";
  if (kind === 4) return "marksman";
  return "rifle";
}

export function squad(app: App, controlled?: (id: EntityId) => boolean) {
  const { world } = app;
  const surface = app.get(Navigation3D);
  const bots = world.query(Tactics, Soldier, Read(Transform3D), Senses3D, Read(NavAgent3D));
  const frags = world.query(Read(Frag), Read(Transform3D));
  const roll = () => world.rng.nextFloat();
  const locatePoint: [number, number, number] = [0, 0, 0];
  const locateReq = { point: locatePoint, horizontal: 5, vertical: 0.45 };
  const patrolOut = { x: 0, z: 0 };

  function patrol(at: Vec3, round: Match) {
    // Search between nearby firing positions until a contact or the storm calls for a move.
    const angle = roll() * Math.PI * 2;
    const distance = 6 + roll() * 15;
    const x = at.x + distance * detCos(angle) - round.centerX;
    const z = at.z + distance * detSin(angle) - round.centerZ;
    const factor = Math.min(1, (round.radius * 0.87) / Math.max(0.01, detHypot(x, z)));
    patrolOut.x = round.centerX + x * factor;
    patrolOut.z = round.centerZ + z * factor;
    return patrolOut;
  }

  return (round: Match, dt: number) => {
    const hasFrags = !frags.isEmpty();
    const stepsPerSecond = 1 / dt;
    bots.each((id, mind, bot, at, eyes, agent) => {
      if (controlled?.(id) || !bot.health) return;
      if (round.elapsed === 1) {
        const gun = archetypeGun(bot.slot);
        bot.weapon = gun;
        bot.lastGun = gun;
      }
      const away = detHypot(at.x - round.nextX, at.z - round.nextZ);
      const margin = Math.min(6, round.nextRadius * 0.3);
      const safe = round.nextRadius - margin;
      const travel = Math.max(0, away - safe) / Math.max(0.1, agent.speed);
      const rotating =
        round.ring !== "waiting" || round.countdown <= stepsPerSecond * (3 + travel * 1.35);
      const danger = rotating && away > safe + 0.3;

      // Detect live grenades within blast danger radius and evade immediately.
      let evadeX = 0;
      let evadeZ = 0;
      let evading = false;
      if (hasFrags) {
        let closest = blastRadius + 2.2;
        frags.each((_, _frag, fragAt) => {
          const fx = at.x - fragAt.x;
          const fz = at.z - fragAt.z;
          const dist = detHypot(fx, fz);
          if (dist < closest) {
            closest = dist;
            evading = true;
            if (dist > 0.01) {
              evadeX = fx / dist;
              evadeZ = fz / dist;
            } else {
              evadeX = bot.aimX;
              evadeZ = bot.aimZ;
            }
          }
        });
      }

      const target =
        eyes.visible &&
        world.isActive(eyes.target) &&
        world.has(eyes.target, Soldier) &&
        (!world.getField(id, Member, "squad") ||
          world.getField(id, Member, "squad") !== world.getField(eyes.target, Member, "squad")) &&
        world.getField(eyes.target, Soldier, "health") > 0
          ? eyes.target
          : NULL_ENTITY;
      if (target !== mind.target) {
        mind.target = target;
        mind.react = Math.max(96, round.elapsed + 23 + Math.floor(roll() * 19));
        mind.burst = 0;
        mind.aimError = 0;
        if (!danger) mind.plan = 0;
      }
      const dx = eyes.lastX - at.x,
        dz = eyes.lastZ - at.z;
      const range = detHypot(dx, dz);
      const tracking = target !== NULL_ENTITY;

      // Heal or re-plate behind cover when safe; cancel immediately if spotted or dodging a frag.
      if (!isGun(bot.weapon)) {
        if (tracking || evading) {
          bot.busy = 0;
          bot.weapon = bot.lastGun;
          bot.cooldown = Math.max(10, bot.cooldown);
        }
      } else if (!tracking && !danger && !evading && !bot.busy) {
        if (bot.health <= 55 && bot.medic > 0) {
          bot.weapon = "medic";
          bot.busy = packs.medic.duration;
          mind.burst = 0;
        } else if (bot.armor <= 15 && bot.plate > 0 && bot.health > 55) {
          bot.weapon = "plate";
          bot.busy = packs.plate.duration;
          mind.burst = 0;
        }
      }

      if (eyes.known && range > 0.02) {
        // Turn toward sound, but only open fire after visual confirmation.
        const onTarget = turn(bot, dx, dz, mind.aimError);
        if (!onTarget) mind.burst = 0;
        if (
          tracking &&
          isGun(bot.weapon) &&
          onTarget &&
          !mind.burst &&
          !bot.cooldown &&
          !bot.busy &&
          round.elapsed >= mind.react
        ) {
          const weapon = bot.weapon;
          mind.burst = weapon === "rifle" ? 2 + Math.floor(roll() * 4) : 1 + Math.floor(roll() * 2);
          const baseSpread = weapon === "marksman" ? 0.16 : weapon === "scatter" ? 0.22 : 0.25;
          mind.aimError = (roll() - 0.5) * (baseSpread + 0.36 / Math.max(range, 2));
        }
      } else if (detHypot(agent.vx, agent.vz) > 0.2) {
        turn(bot, agent.vx, agent.vz, 0);
      }
      eyes.lookX = bot.aimX;
      eyes.lookZ = bot.aimZ;

      if (evading) {
        if (
          (agent.status === "walking" || agent.status === "pending") &&
          (agent.goalX - at.x) * evadeX + (agent.goalZ - at.z) * evadeZ > 3.5
        )
          return;
        locatePoint[0] = at.x + evadeX * 7.5;
        locatePoint[1] = 0;
        locatePoint[2] = at.z + evadeZ * 7.5;
        const escape = surface.locate(locateReq);
        if (escape.status === "located") setDestination3D(world, id, escape.point, escape.floor);
        mind.plan = round.elapsed + 12;
        return;
      }

      // Keep a useful path through a firefight. A new destination resets steering.
      if (
        danger &&
        (agent.status === "walking" || agent.status === "pending") &&
        detHypot(agent.goalX - round.nextX, agent.goalZ - round.nextZ) < away - 1
      )
        return;
      if (round.elapsed < mind.plan && mind.rotating === rotating) return;
      mind.rotating = rotating;
      let x: number, z: number;
      if (danger) {
        // Approach the near side, with staggered entry points along the rim.
        const angle = detAtan2(round.nextZ - at.z, round.nextX - at.x);
        const offset = (roll() - 0.5) * Math.min(1, round.nextRadius * 0.05);
        const leg = Math.min(
          agent.status === "capacity" ? 6 : 15,
          away,
          away - safe + margin * 0.5,
        );
        x = at.x + leg * detCos(angle + offset);
        z = at.z + leg * detSin(angle + offset);
      } else if (tracking) {
        const gun = bot.lastGun;
        const side = (roll() < 0.5 ? -1 : 1) * (1.6 + roll() * 2.7);
        let advance: number;
        if (bot.busy) {
          advance = -3;
        } else if (gun === "scatter") {
          advance = range < 3.5 ? -2.2 : range > 6.5 ? 3.8 : 0.4;
        } else if (gun === "marksman") {
          advance = range < 9.5 ? -3.4 : range > 14 ? 2.4 : 0;
        } else {
          advance = range < 5 ? -3 : range > 9 ? 3.4 : 0.2;
        }
        x = at.x + bot.aimX * advance - bot.aimZ * side;
        z = at.z + bot.aimZ * advance + bot.aimX * side;
      } else if (eyes.known && range > 2.5) {
        x = eyes.lastX;
        z = eyes.lastZ;
      } else {
        ({ x, z } = patrol(at, round));
      }
      if (rotating && !danger) {
        // A flank, remembered sound or patrol must not pull a safe bot back into gas.
        const sdx = x - round.nextX,
          sdz = z - round.nextZ;
        const scale = Math.min(1, safe / Math.max(0.01, detHypot(sdx, sdz)));
        x = round.nextX + sdx * scale;
        z = round.nextZ + sdz * scale;
      }
      locatePoint[0] = x;
      locatePoint[1] = 0;
      locatePoint[2] = z;
      const goal = surface.locate(locateReq);
      const period = goal.status !== "located" || danger ? 10 : tracking ? 54 : 184;
      mind.plan = round.elapsed + period + Math.floor(roll() * (danger ? 8 : 31));
      if (goal.status === "located") setDestination3D(world, id, goal.point, goal.floor);
    });
  };
}
