import { currentSceneContext } from "@takten/scene/runtime";
import { evo, knockdown } from "@project/tables";
import type { App } from "@takten/core";
import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { Tables } from "@takten/tables";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Action, Aim, buttons, Intent, Motion } from "./control";
import { Outcome } from "./events";
import { Inventory, Shield } from "./items";
import { Life, Match, Member, RecoveryRight, rescue } from "./match";
import type { Participant } from "./recap";

type Point = { x: number; y: number; z: number };
export interface RecoveryTerrain {
  readonly spawnOffset?: number;
  floor(entity: EntityId): number;
  /** Reachable surface beneath the victim, including exits from airborne or obstructed poses. */
  boxPosition(entity: EntityId, floor: number): Point;
  sight(from: EntityId, to: EntityId): boolean;
  anchors(box: EntityId): readonly Point[];
  /** Check connected navigation on the specified floor and standing capsule clearance. */
  clear(point: Point, floor: number): boolean;
}

function distanceSquared(a: Point, b: Point) {
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
}

function placement(world: World, terrain: RecoveryTerrain, box: EntityId) {
  const origin = world.get(box, Transform3D);
  const floor = world.getField(box, RecoveryRight, "floor");
  for (const point of terrain.anchors(box)) {
    if (distanceSquared(point, origin) <= 9 && terrain.clear(point, floor)) return point;
  }
  for (let r = 1; r <= 3; r++) {
    for (const [dx, dz] of directions) {
      const point = {
        x: origin.x + dx * r,
        y: origin.y + (terrain.spawnOffset ?? 0),
        z: origin.z + dz * r,
      };
      if (terrain.clear(point, floor)) return point;
    }
  }
  return undefined;
}

const diagonal = Math.SQRT1_2;
const directions = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
  [diagonal, diagonal],
  [-diagonal, diagonal],
  [-diagonal, -diagonal],
  [diagonal, -diagonal],
] as const;

export function resetControl(world: World, entity: EntityId) {
  world.remove(entity, Action);
  world.add(entity, Action);
  world.remove(entity, Intent);
  world.add(entity, Intent);
  world.remove(entity, Aim);
  world.add(entity, Aim);
}

export function createRecovery(app: App, world: World, match: EntityId) {
  const boxes = world.query(RecoveryRight);
  const tables = app.get(Tables);
  const basic = tables.get(knockdown, "knockdown-1");
  const white = tables.get(evo, "evo-1");
  const id = world.getField(match, Match, "id");

  function drop(victim: Participant, terrain: RecoveryTerrain) {
    const { entity, actor, squad } = victim;
    const life = world.getField(entity, Life, "life");
    const floor = terrain.floor(entity);
    const { x, y, z } = terrain.boxPosition(entity, floor);
    const state =
      world.getField(entity, Member, "controller") === "retired" ? "revoked" : "available";
    const box = currentSceneContext(world)?.spawn() ?? world.spawn();
    addTransform3D(world, box, { x, y, z });
    world.add(box, RecoveryRight, { match, squad, victim: actor, life, floor, state });
    const kit = world.get(entity, Inventory);
    world.remove(entity, Inventory);
    world.add(box, Inventory, kit);
  }

  function revoke(squad: EntityId, actor?: number) {
    boxes.each((_box, right) => {
      if (
        right.match === match &&
        right.squad === squad &&
        right.state === "available" &&
        (actor === undefined || right.victim === actor)
      )
        right.state = "revoked";
    });
  }

  function currentBox(partner: Participant, life: number) {
    let target = NULL_ENTITY;
    boxes.each((box, right) => {
      if (
        right.state === "available" &&
        right.match === match &&
        right.squad === partner.squad &&
        right.victim === partner.actor &&
        right.life === life
      )
        target = box;
    });
    return target;
  }

  function cancel(entity: EntityId) {
    const kind = world.getField(entity, Action, "kind");
    if (kind === "reviving" || kind === "recovering") {
      world.set(entity, Action, {
        kind: "idle",
        target: NULL_ENTITY,
        targetLife: 0,
        start: 0,
        completeAt: 0,
      });
    }
  }

  /** Sample the contextual hold before attacks. Never retarget an in-flight hold. */
  function hold(entity: EntityId, partner: Participant, terrain: RecoveryTerrain) {
    const action = world.getField(entity, Action, "kind");
    if (action !== "idle" && action !== "reviving" && action !== "recovering") return;
    const levels = world.getField(entity, Intent, "levels");
    if (
      !(levels & buttons.interact) ||
      levels & (buttons.cancel | buttons.fire | buttons.throw | buttons.heal | buttons.reload) ||
      world.getField(entity, Action, "suppressedLevels") & buttons.interact ||
      world.getField(entity, Member, "controller") === "observer" ||
      world.getField(entity, Intent, "request") !== "none" ||
      world.getField(partner.entity, Member, "controller") === "retired"
    )
      return cancel(entity);
    const { phase, life } = world.get(partner.entity, Life);
    if (phase !== "downed" && phase !== "eliminated") return cancel(entity);
    const revive = phase === "downed";
    const target = revive ? partner.entity : currentBox(partner, life);
    if (!target) return cancel(entity);
    const floor = revive ? terrain.floor(target) : world.getField(target, RecoveryRight, "floor");
    if (
      floor !== terrain.floor(entity) ||
      distanceSquared(world.get(entity, Transform3D), world.get(target, Transform3D)) >
        rescue.reach ** 2 ||
      !terrain.sight(entity, target)
    )
      return cancel(entity);
    const kind = revive ? "reviving" : "recovering";
    const generation = world.getField(entity, Member, "generation");
    if (action === "idle") {
      const duration = revive ? rescue.revive : rescue.recover;
      world.set(entity, Action, {
        kind,
        sequence: world.tick,
        target,
        targetLife: life,
        generation,
        start: world.tick,
        completeAt: world.tick + duration - 1,
      });
    } else {
      const active = world.get(entity, Action);
      if (
        kind !== active.kind ||
        target !== active.target ||
        life !== active.targetLife ||
        generation !== active.generation
      )
        cancel(entity);
    }
  }

  function finish(rescuer: Participant, partner: Participant, terrain: RecoveryTerrain) {
    const action = world.get(rescuer.entity, Action);
    const { entity } = partner;
    const revive = action.kind === "reviving";
    if (world.getField(entity, Life, "phase") !== (revive ? "downed" : "eliminated"))
      return cancel(rescuer.entity);
    if (action.completeAt !== world.tick) return;
    cancel(rescuer.entity);
    const { life, segment } = world.get(entity, Life);
    if (revive) {
      const armor = world.getField(entity, Inventory, "evo");
      if (armor) world.setField(armor, Shield, "charge", 0);
      world.set(entity, Life, {
        phase: "alive",
        health: 30,
        segment: segment + 1,
        downedHealth: 0,
        downedBy: 0,
        bleedOutAt: 0,
        shieldRaised: "lowered",
      });
    } else {
      const point = placement(world, terrain, action.target);
      if (!point) return;
      addTransform3D(world, entity, { ...point, qx: 0, qy: 0, qz: 0, qw: 1 });
      const armor = currentSceneContext(world)?.spawn() ?? world.spawn();
      const guard = currentSceneContext(world)?.spawn() ?? world.spawn();
      world.add(armor, Shield, { item: white.id, charge: Math.floor(white.hp / 2) });
      world.add(guard, Shield, { item: basic.id, charge: basic.hp });
      world.add(entity, Inventory, { evo: armor, knockdown: guard });
      world.setField(action.target, RecoveryRight, "state", "spent");
      world.remove(entity, Life);
      world.add(entity, Life, {
        life: life + 1,
        segment: segment + 1,
        health: 50,
        protectedUntil: world.tick + 1 + rescue.protection,
      });
      world.mutate(entity, Member, (member) => {
        member.generation++;
        member.controller = member.controller === "observer" ? "human" : "bot";
      });
    }
    world.mutate(rescuer.entity, Member, (member) => {
      member.revives++;
    });
    resetControl(world, entity);
    const yaw = revive ? world.getField(entity, Motion, "yaw") : 0;
    world.remove(entity, Motion);
    world.add(entity, Motion, { phase: "walking", since: world.tick, yaw });
    world.events.emit(Outcome, (event) =>
      Object.assign(event, {
        kind: revive ? "revive" : "respawn",
        match: id,
        step: world.tick,
        actor: rescuer.actor,
        life: world.getField(rescuer.entity, Life, "life"),
        generation: action.generation,
        sequence: action.sequence,
        target: partner.actor,
        targetLife: world.getField(entity, Life, "life"),
        revision: 0,
      }),
    );
  }
  return { drop, revoke, hold, cancel, finish };
}
