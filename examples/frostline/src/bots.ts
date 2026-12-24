import { Senses3D } from "@takten/ai/spatial";
import type { App } from "@takten/core";
import { NULL_ENTITY, Read } from "@takten/ecs";
import { detAtan2, detCos, detHypot, detSin, type Vec3 } from "@takten/math";
import { Navigation3D, NavAgent3D, setDestination3D } from "@takten/navigation/spatial";
import { Transform3D } from "@takten/transform";
import { Soldier, Tactics, type Fighter, type Match } from "./state";

function turn(bot: Fighter, dx: number, dz: number, error: number) {
  const angle = detAtan2(bot.aimX * dz - bot.aimZ * dx, bot.aimX * dx + bot.aimZ * dz) + error;
  const step = Math.min(0.135, Math.max(-0.135, angle));
  const heading = detAtan2(bot.aimZ, bot.aimX) + step;
  bot.aimX = detCos(heading);
  bot.aimZ = detSin(heading);
  return Math.abs(angle) < 0.21;
}

export function squad(app: App) {
  const { world } = app;
  const surface = app.get(Navigation3D);
  const bots = world.query(Tactics, Soldier, Read(Transform3D), Senses3D, Read(NavAgent3D));
  const roll = () => world.rng.nextFloat();

  function patrol(at: Vec3, round: Match) {
    // Search between nearby firing positions until a contact or the storm calls for a move.
    const angle = roll() * Math.PI * 2;
    const distance = 6 + roll() * 15;
    const x = at.x + distance * detCos(angle) - round.centerX;
    const z = at.z + distance * detSin(angle) - round.centerZ;
    const factor = Math.min(1, (round.radius * 0.87) / Math.max(0.01, detHypot(x, z)));
    return { x: round.centerX + x * factor, z: round.centerZ + z * factor };
  }

  return (round: Match) => {
    bots.each((id, mind, bot, at, eyes, agent) => {
      const away = detHypot(at.x - round.nextX, at.z - round.nextZ);
      const margin = Math.min(6, round.nextRadius * 0.3);
      const safe = round.nextRadius - margin;
      const travel = Math.max(0, away - safe) / agent.speed;
      const rotating = round.ring !== "waiting" || round.countdown <= 60 * (3 + travel * 1.35);
      const danger = rotating && away > safe + 0.3;
      const target = eyes.visible && world.isActive(eyes.target) ? eyes.target : NULL_ENTITY;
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
      if (eyes.known && range > 0.02) {
        // Turn toward sound, but only open fire after visual confirmation.
        const onTarget = turn(bot, dx, dz, mind.aimError);
        if (!onTarget) mind.burst = 0;
        if (
          tracking &&
          onTarget &&
          !mind.burst &&
          !bot.cooldown &&
          !bot.busy &&
          round.elapsed >= mind.react
        ) {
          mind.burst = 2 + Math.floor(roll() * 4);
          mind.aimError = (roll() - 0.5) * (0.25 + 0.36 / Math.max(range, 2));
        }
      } else if (detHypot(agent.vx, agent.vz) > 0.2) {
        turn(bot, agent.vx, agent.vz, 0);
      }
      eyes.lookX = bot.aimX;
      eyes.lookZ = bot.aimZ;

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
        const side = (roll() < 0.5 ? -1 : 1) * (1.6 + roll() * 2.7);
        const advance = bot.busy || range < 5 ? -3 : range > 9 ? 3.4 : 0.2;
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
        const dx = x - round.nextX,
          dz = z - round.nextZ;
        const scale = Math.min(1, safe / Math.max(0.01, detHypot(dx, dz)));
        x = round.nextX + dx * scale;
        z = round.nextZ + dz * scale;
      }
      const goal = surface.locate({ point: [x, 0, z], horizontal: 5, vertical: 0.45 });
      const period = goal.status !== "located" || danger ? 10 : tracking ? 54 : 184;
      mind.plan = round.elapsed + period + Math.floor(roll() * (danger ? 8 : 31));
      if (goal.status === "located") setDestination3D(world, id, goal.point, goal.floor);
    });
  };
}
