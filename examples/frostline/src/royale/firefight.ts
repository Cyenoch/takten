import { helmets, type WeaponsRow } from "@project/tables";
import type { App } from "@takten/core";
import { defineEvent, type EntityId, type World } from "@takten/ecs";
import { createRng, detCos, detSin, xxHash32Words } from "@takten/math";
import type { TablesApi } from "@takten/tables";
import { along, castMuzzle, deflect, type AimSolution } from "./aim";
import { hitZones } from "./control";
import { Damage } from "./events";
import type { Targets } from "./hitboxes";
import { Inventory, Shield } from "./items";
import { Life } from "./match";

/** Per-recipient confirmation. Damage is authority-only and may describe blind hits. */
export const HitFeedback = defineEvent("RoyaleHitFeedback", () => ({
  match: 0,
  actor: 0,
  generation: 0,
  sequence: 0,
  target: 0,
  targetLife: 0,
  damage: 0,
  color: "normal" as "normal" | "gold",
  cue: "hit" as "hit" | "headshot",
}));
type Feedback = ReturnType<typeof HitFeedback.factory>;

export function onHitFeedback(
  app: App,
  actor: number,
  show: (feedback: Readonly<Feedback>) => void,
) {
  return app.onceEvent(
    HitFeedback,
    (e) => [e.match, e.actor, e.generation, e.sequence, e.target, e.targetLife].join("/"),
    (e) => {
      if (e.actor === actor) show(e);
    },
  );
}

interface AcceptedShot {
  aim: AimSolution;
  gun: WeaponsRow;
  sequence: number;
}

type Zone = (typeof hitZones)[number];

function absorb(world: World, id: EntityId, damage: number) {
  if (!id) return 0;
  return world.mutate(id, Shield, (shield) => {
    const lost = Math.min(shield.charge, damage);
    shield.charge -= lost;
    return lost;
  });
}

function damagePart(world: World, tables: TablesApi, id: EntityId, zone: Zone, gun: WeaponsRow) {
  const helmet = world.getField(id, Inventory, "helmet");
  const reduction = helmet === "none" ? 0 : tables.get(helmets, helmet).bonusReduction;
  const multiplier =
    zone === "head" ? 1 + (gun.head - 1) * (1 - reduction) : zone === "torso" ? 1 : gun.limb;
  const damage = Math.round(gun.damage * multiplier);
  return world.mutate(id, Life, (life) => {
    const standing = life.phase === "alive";
    const shield = standing ? absorb(world, world.getField(id, Inventory, "evo"), damage) : 0;
    const knockdown =
      !standing && life.shieldRaised === "raised"
        ? absorb(world, world.getField(id, Inventory, "knockdown"), damage)
        : 0;
    const pool = standing ? "health" : "downedHealth";
    const health = Math.min(life[pool], damage - shield - knockdown);
    life[pool] -= health;
    return { health, shield, knockdown };
  });
}

/** Resolve accepted attacks before movement. The life system settles zero pools after the pass. */
export function resolveFirefights(
  targets: Targets,
  tables: TablesApi,
  match: { id: number; seed: number },
  shots: readonly AcceptedShot[],
) {
  const { world } = targets;
  const ordered = [...shots].sort((a, b) => a.aim.actor - b.aim.actor || a.sequence - b.sequence);
  for (const { aim } of ordered) {
    if (
      aim.step !== targets.latest ||
      aim.view.revision !== targets.revision ||
      aim.restoreCount !== world.restoreCount
    )
      throw new Error("[frostline] stale shot for actor " + aim.actor + " at " + aim.step);
  }
  for (const { aim, gun, sequence } of ordered) {
    const { actor, life, generation, step } = aim;
    const random = createRng(
      xxHash32Words(new Uint32Array([actor, generation, sequence]), match.seed),
    );
    const feedback = new Map<number, Feedback>();
    for (let pellet = 0; pellet < gun.pellets; pellet++) {
      const angle = random() * 2 * Math.PI;
      const radius = Math.sqrt(random()) * aim.spread;
      const direction = deflect(aim.direction, radius * detCos(angle), radius * detSin(angle));
      const { hit, distance } = castMuzzle(targets, aim, direction);
      if (!hit) continue;
      const zone = hitZones[hit.shapeKey!]!;
      const victim = hit.id;
      const victimLife = hit.life;
      const disclosed = aim.visible(victim, along(aim.muzzle, direction, distance));
      const loss = damagePart(world, tables, targets.entity(victim), zone, gun);
      const total = loss.shield + loss.health + loss.knockdown;
      if (!total) continue;
      Object.assign(world.events.alloc(Damage), {
        match: match.id,
        actor,
        life,
        generation,
        sequence,
        step,
        pellet,
        cause: gun.id,
        zone,
        victim,
        victimLife,
        ...loss,
      });
      if (!disclosed) continue;
      let entry = feedback.get(victim);
      if (!entry) {
        entry = world.events.alloc(HitFeedback);
        Object.assign(entry, {
          match: match.id,
          actor,
          generation,
          sequence,
          target: victim,
          targetLife: victimLife,
        });
        feedback.set(victim, entry);
      }
      entry.damage += total;
      if (zone === "head") {
        entry.color = "gold";
        entry.cue = "headshot";
      }
    }
  }
}
