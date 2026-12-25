import { hitDamage } from "./evo";
import type { Impact } from "./lifecycle";
import { type WeaponsRow } from "@project/tables";
import type { App } from "@takten/core";
import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { createRng, detCos, detSin, xxHash32Words } from "@takten/math";
import { Collider3D } from "@takten/physics3d";
import type { TablesApi } from "@takten/tables";
import { along, castMuzzle, deflect, type AimSolution } from "./aim";
import { hitZones } from "./control";
import { Damage, HitFeedback, ShotTracer, toTelemetryZone, type ShotSurface } from "./events";
import type { Targets } from "./hitboxes";
import { Inventory, Shield } from "./items";
import { Life } from "./match";
import { surfaceFromMaterialTag } from "./acoustics";
import { surfaceAt } from "./valley";

export { HitFeedback };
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

export interface AcceptedShot {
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
  const damage = hitDamage(tables, gun, zone, helmet);
  return world.mutate(id, Life, (life) => {
    const standing = life.phase === "alive";
    const evoId = standing ? world.getField(id, Inventory, "evo") : NULL_ENTITY;
    const prevShield =
      evoId !== NULL_ENTITY && world.has(evoId, Shield)
        ? world.getField(evoId, Shield, "charge")
        : 0;
    const shield = standing && evoId !== NULL_ENTITY ? absorb(world, evoId, damage) : 0;
    const knockdown =
      !standing && life.shieldRaised === "raised"
        ? absorb(world, world.getField(id, Inventory, "knockdown"), damage)
        : 0;
    const pool = standing ? "health" : "downedHealth";
    const health = Math.min(life[pool], damage - shield - knockdown);
    life[pool] -= health;
    const shieldBroken = standing && prevShield > 0 && shield === prevShield;
    const knocked = standing && life.health === 0;
    return { health, shield, knockdown, shieldBroken, knocked };
  });
}

function resolveWorldSurface(
  world: World,
  collider: EntityId,
  x: number,
  z: number,
): "earth" | "water" | "hard" {
  if (collider && world.isAlive(collider) && world.has(collider, Collider3D)) {
    const tag = world.getField(collider, Collider3D, "surface");
    if (tag) {
      const decoded = surfaceFromMaterialTag(tag);
      if (decoded.tagged) {
        if (decoded.material === "earth") return "earth";
        if (decoded.material === "water") return "water";
        return "hard";
      }
    }
  }
  const s: string = surfaceAt(x, z);
  return s === "water" || s === "ice" ? "water" : s === "hard" ? "hard" : "earth";
}

/** Resolve accepted attacks before movement. The life system settles zero pools after the pass. */
export function resolveFirefights(
  targets: Targets,
  tables: TablesApi,
  match: { id: number; seed: number },
  shots: readonly AcceptedShot[],
  apply?: (impact: Impact) => number,
) {
  const { world } = targets;
  const ordered = [...shots].sort((a, b) => a.aim.actor - b.aim.actor || a.sequence - b.sequence);
  for (const { aim } of ordered) {
    if (
      aim.step !== targets.latest ||
      aim.view.revision !== targets.revision ||
      aim.restoreCount !== world.restoreCount
    )
      throw new Error("[suncrest] stale shot for actor " + aim.actor + " at " + aim.step);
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
      const { hit, distance, coverDistance } = castMuzzle(targets, aim, direction);
      const impactPoint = along(aim.muzzle, direction, distance);
      if (!hit) {
        const struckWorld = coverDistance !== undefined;
        const surface: ShotSurface = struckWorld
          ? resolveWorldSurface(world, targets.cover.collider, impactPoint.x, impactPoint.z)
          : "hard";
        Object.assign(world.events.alloc(ShotTracer), {
          match: match.id,
          shooter: actor,
          life,
          generation,
          sequence,
          pellet,
          gun: gun.id,
          sx: aim.muzzle.x,
          sy: aim.muzzle.y,
          sz: aim.muzzle.z,
          ex: impactPoint.x,
          ey: impactPoint.y,
          ez: impactPoint.z,
          surface,
          hit: struckWorld,
          target: 0,
          targetLife: 0,
          damage: 0,
          shield: 0,
          shieldBroken: false,
          knocked: false,
          zone: "body" as const,
        });
        continue;
      }
      const zone = hitZones[hit.shapeKey!]!;
      const telemetryZone = toTelemetryZone(zone);
      const victim = hit.id;
      const victimLife = hit.life;
      const disclosed = aim.visible(victim, impactPoint);
      const entity = targets.entity(victim);
      const contact = {
        disclosed,
        actor,
        life,
        generation,
        sequence,
        pellet,
        cause: gun.id,
        zone,
        victim,
        victimLife,
      };
      let total: number;
      let shieldLost = 0;
      let shieldBroken = false;
      let knocked = false;
      if (apply) {
        const prevPhase = world.getField(entity, Life, "phase");
        const evoId = world.has(entity, Inventory)
          ? world.getField(entity, Inventory, "evo")
          : NULL_ENTITY;
        const prevShield =
          evoId !== NULL_ENTITY && world.has(evoId, Shield)
            ? world.getField(evoId, Shield, "charge")
            : 0;
        total = apply({
          ...contact,
          victimSegment: world.getField(entity, Life, "segment"),
          dirX: direction.x,
          dirY: direction.y,
          dirZ: direction.z,
          amount: hitDamage(tables, gun, zone, world.getField(entity, Inventory, "helmet")),
        });
        const nowPhase = world.getField(entity, Life, "phase");
        const nowHealth = world.getField(entity, Life, "health");
        const nowShield =
          evoId !== NULL_ENTITY && world.has(evoId, Shield)
            ? world.getField(evoId, Shield, "charge")
            : 0;
        shieldLost = prevPhase === "alive" ? Math.max(0, prevShield - nowShield) : 0;
        shieldBroken = prevPhase === "alive" && prevShield > 0 && nowShield === 0 && shieldLost > 0;
        knocked = prevPhase === "alive" && (nowPhase === "downed" || nowHealth === 0);
      } else {
        const loss = damagePart(world, tables, entity, zone, gun);
        total = loss.shield + loss.health + loss.knockdown;
        shieldLost = loss.shield;
        shieldBroken = loss.shieldBroken;
        knocked = loss.knocked;
        if (total)
          Object.assign(world.events.alloc(Damage), {
            match: match.id,
            step,
            ...contact,
            health: loss.health,
            shield: loss.shield,
            knockdown: loss.knockdown,
            shieldBroken,
            knocked,
            dirX: direction.x,
            dirY: direction.y,
            dirZ: direction.z,
          });
      }
      const actorSurface: "flesh" | "shield" = shieldLost > 0 ? "shield" : "flesh";
      Object.assign(world.events.alloc(ShotTracer), {
        match: match.id,
        shooter: actor,
        life,
        generation,
        sequence,
        pellet,
        gun: gun.id,
        sx: aim.muzzle.x,
        sy: aim.muzzle.y,
        sz: aim.muzzle.z,
        ex: impactPoint.x,
        ey: impactPoint.y,
        ez: impactPoint.z,
        surface: actorSurface,
        hit: true,
        target: victim,
        targetLife: victimLife,
        damage: total,
        shield: shieldLost,
        shieldBroken,
        knocked,
        zone: telemetryZone,
      });
      if (!total) continue;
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
          zone: telemetryZone,
          surface: actorSurface,
          x: impactPoint.x,
          y: impactPoint.y,
          z: impactPoint.z,
        });
        feedback.set(victim, entry);
      }
      entry.damage += total;
      entry.shield += shieldLost;
      entry.shieldBroken ||= shieldBroken;
      entry.knocked ||= knocked;
      if (shieldLost > 0 && entry.surface !== "shield") entry.surface = "shield";
      if (zone === "head") {
        entry.color = "gold";
        entry.cue = "headshot";
        entry.zone = "head";
      } else if (telemetryZone === "body" && entry.zone === "limb") {
        entry.zone = "body";
      }
    }
  }
}
