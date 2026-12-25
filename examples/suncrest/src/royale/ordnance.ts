import { currentSceneContext } from "@takten/scene/runtime";
import { motion, ordnance } from "@project/tables";
import { NULL_ENTITY, Read, type ComponentSnapshot, type EntityId } from "@takten/ecs";
import { affine3D, type Vec3 } from "@takten/math";
import { createHitBuffer3D } from "@takten/physics3d";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Action, Motion } from "./control";
import { Detonation } from "./events";
import type { Impact as Contact } from "./lifecycle";
import { damage } from "./evo";
import {
  beginAction,
  cancelAction,
  canAct,
  currentAction,
  debit,
  type LootContext,
} from "./inventory";
import { Inventory, Ordnance } from "./items";
import { Life, Member } from "./match";

type Projectile = ComponentSnapshot<typeof Ordnance.schema>;
type Scene = Pick<LootContext, "world" | "physics" | "tables" | "floorAt"> & { match: number };
const shell = { shape: "sphere", radius: 0.12 } as const;
const flightLimit = 300;
const cover = { layers: 1 };
type Impact = ReturnType<typeof damage> &
  Pick<Projectile, "actor" | "life" | "sequence"> & {
    victim: EntityId;
    victimLife: number;
    cause: Exclude<Projectile["item"], "none">;
  };

export function slowFactor({ world, tables }: Scene, victim: EntityId, step: number) {
  return step < world.getField(victim, Life, "slowedUntil")
    ? tables.get(ordnance, "cryo-arc").slow
    : 1;
}

export function ordnanceSystem(ctx: Scene) {
  const { world, physics, tables, floorAt } = ctx;
  const gravity = tables.get(motion, "operator").gravity;
  const hit = createHitBuffer3D();
  const projectiles = world.query(Read(Ordnance));
  const members = world.query(Read(Member));
  const sources: EntityId[] = [];
  const roster: EntityId[] = [];

  function prime(actor: EntityId, slot: number, step: number, sequence: number) {
    if (!canAct(world, actor) || world.getField(actor, Action, "kind") !== "idle") return false;
    const kit = world.get(actor, Inventory);
    const id = kit.items[slot];
    const row = id && tables.tryGet(ordnance, id);
    if (!row || !kit.quantities[slot]) return false;
    world.setField(actor, Inventory, "lastThrow", row.id);
    beginAction(world, actor, "throwing", sequence, step, 0, actor, slot);
    return true;
  }

  // The throw controller supplies the resolved launch velocity in metres per second.
  function launch(actor: EntityId, step: number, velocity: Vec3) {
    const action = world.get(actor, Action);
    const kit = world.get(actor, Inventory);
    const item = kit.lastThrow;
    if (
      action.kind !== "throwing" ||
      item === "none" ||
      kit.items[action.itemSlot] !== item ||
      !kit.quantities[action.itemSlot]
    )
      return;
    const { x, y, z } = world.get(actor, Transform3D);
    const at = { x, y, z };
    const row = tables.get(ordnance, item);
    const state: Projectile = {
      actor: world.getField(actor, Member, "actor"),
      generation: action.generation,
      match: ctx.match,
      squad: world.getField(actor, Member, "squad"),
      life: action.targetLife,
      sequence: action.sequence,
      item,
      phase: "flying",
      vx: velocity.x,
      vy: velocity.y,
      vz: velocity.z,
      host: NULL_ENTITY,
      hostLife: 0,
      offsetX: 0,
      offsetY: 0,
      offsetZ: 0,
      floor: floorAt(at),
      expiresAt: step + (row.fuse || flightLimit),
      nextPulse: step + 1,
    };
    return { at, state, kit, slot: action.itemSlot };
  }

  function release(actor: EntityId, step: number, velocity: Vec3) {
    if (!currentAction(world, actor, "throwing")) return;
    const plan = launch(actor, step, velocity);
    cancelAction(world, actor);
    if (!plan) return;
    if (world.aliveCount === world.maxEntities || projectiles.count() >= Ordnance.capacity) return;
    const entity = currentSceneContext(world)?.spawn() ?? world.spawn();
    world.add(entity, Ordnance, plan.state);
    addTransform3D(world, entity, plan.at);
    world.setField(actor, Life, "protectedUntil", 0);
    debit(plan.kit, plan.slot, 1);
    plan.kit.revision++;
    world.set(actor, Inventory, plan.kit);
    return entity;
  }

  function follow(state: Projectile, at: Vec3) {
    const host = state.host;
    if (!host) return;
    if (
      !world.has(host, Transform3D) ||
      (state.hostLife &&
        (!world.has(host, Life) ||
          world.getField(host, Life, "life") !== state.hostLife ||
          world.getField(host, Life, "phase") === "eliminated"))
    ) {
      state.phase = "flying";
      state.host = NULL_ENTITY;
      state.hostLife = 0;
      return;
    }
    const pose = affine3D.fromTRS(affine3D.identity(), world.get(host, Transform3D));
    affine3D.transformPoint(at, pose, { x: state.offsetX, y: state.offsetY, z: state.offsetZ });
    state.floor = floorAt(at);
  }

  function stick(state: Projectile, at: Vec3) {
    state.phase = "stuck";
    state.vx = state.vy = state.vz = 0;
    const host = hit.body || hit.collider;
    if (!world.has(host, Transform3D)) return;
    state.host = host;
    state.hostLife = world.has(host, Life) ? world.getField(host, Life, "life") : 0;
    const pose = affine3D.fromTRS(affine3D.identity(), world.get(host, Transform3D));
    const offset = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, affine3D.invert(pose, pose), at);
    state.offsetX = offset.x;
    state.offsetY = offset.y;
    state.offsetZ = offset.z;
  }

  // Both preview and authority sample the latest committed scene. The preview never advances it.
  function fly(state: Projectile, at: Vec3, owner: EntityId, step: number) {
    if (state.item === "none") throw Error("Ordnance missing item");
    const row = tables.get(ordnance, state.item);
    if (state.phase === "stuck") follow(state, at);
    if (state.phase !== "flying") return;
    state.vy += gravity / 60;
    const { vx: x, vy: y, vz: z } = state;
    const speed = Math.sqrt(x * x + y * y + z * z);
    if (!speed) return;
    const contact = physics.sweepFirst(
      shell,
      at,
      { x, y, z },
      speed / 60,
      hit,
      row.contact === "ignite" ? cover : { exclude: owner },
    );
    const dt = contact ? Math.max(0, hit.distance - 0.002) / speed : 1 / 60;
    at.x += x * dt;
    at.y += y * dt;
    at.z += z * dt;
    state.floor = floorAt(at);
    if (!contact) return;
    const normal = hit.normal;
    if (row.contact === "stick") {
      stick(state, at);
    } else if (row.contact === "ignite") {
      state.vx = state.vz = 0;
      state.vy = Math.min(y, 0);
      if (normal.y >= 0.7 && !world.has(hit.body || hit.collider, Member)) {
        state.phase = "burning";
        state.host = hit.collider;
        state.expiresAt = step + row.duration;
        state.nextPulse = step + row.pulse;
        return true;
      }
    } else if (hit.initialOverlap || (normal.y >= 0.7 && Math.abs(y) < 1.15)) {
      state.phase = "stuck";
      state.vx = state.vy = state.vz = 0;
    } else {
      const dot = x * normal.x + y * normal.y + z * normal.z;
      state.vx = (x - 1.72 * dot * normal.x) * 0.45;
      state.vy = (y - 1.72 * dot * normal.y) * 0.45;
      state.vz = (z - 1.72 * dot * normal.z) * 0.45;
    }
    return false;
  }

  function preview(actor: EntityId, velocity: Vec3) {
    const plan = launch(actor, 0, velocity);
    if (!plan) return [];
    const { at, state } = plan;
    const path = [{ ...at }];
    for (let step = 1; step <= state.expiresAt; step++) {
      fly(state, at, actor, step);
      path.push({ ...at });
      if (state.phase === "burning") break;
    }
    return path;
  }

  function pulse(
    state: Projectile,
    at: Vec3,
    owner: EntityId,
    step: number,
    impacts: Impact[],
    apply?: (hit: Contact) => number,
  ) {
    if (state.item === "none") throw Error("Ordnance missing item");
    const row = tables.get(ordnance, state.item);
    for (const victim of roster) {
      if (
        !world.has(victim, Life) ||
        !world.has(victim, Inventory) ||
        !world.has(victim, Transform3D)
      )
        continue;
      if (step < world.getField(victim, Life, "protectedUntil")) continue;
      const phase = world.getField(victim, Motion, "phase");
      if (phase === "aboard" || phase === "descending" || phase === "braking") continue;
      const target = world.get(victim, Transform3D);
      if (floorAt(target) !== state.floor) continue;
      if (
        state.phase === "burning" &&
        (phase === "falling" ||
          phase === "jumping" ||
          phase === "slide_jump" ||
          phase === "vaulting")
      )
        continue;
      const x = target.x - at.x,
        y = target.y - at.y,
        z = target.z - at.z;
      const distance = Math.sqrt(x * x + y * y + z * z);
      const outside =
        state.phase === "burning" ? x * x + z * z > row.radius * row.radius : distance > row.radius;
      if (
        outside ||
        (distance && physics.occluded(at, { x, y, z }, distance, { ...cover, exclude: victim }))
      )
        continue;
      const amount =
        row.contact === "bounce"
          ? Math.round(row.damage * (1 - distance / row.radius))
          : row.damage;
      const { actor, life, sequence, squad, match, generation } = state;
      if (apply) {
        const total = apply({
          actor,
          life,
          generation,
          sequence,
          cause: row.id,
          victim: world.getField(victim, Member, "actor"),
          victimLife: world.getField(victim, Life, "life"),
          victimSegment: world.getField(victim, Life, "segment"),
          dirX: x,
          dirY: y,
          dirZ: z,
          zone: "none",
          pellet: 0,
          amount,
        });
        if (total && row.slow < 1)
          world.setField(
            victim,
            Life,
            "slowedUntil",
            Math.max(world.getField(victim, Life, "slowedUntil"), step + row.duration),
          );
        continue;
      }
      const loss = damage(
        ctx,
        victim,
        { owner, actor, life, squad, match, generation, sequence, cause: row.id },
        amount,
      );
      if (!loss.health && !loss.shield && !loss.knockdown) continue;
      if (row.slow < 1)
        world.setField(
          victim,
          Life,
          "slowedUntil",
          Math.max(world.getField(victim, Life, "slowedUntil"), step + row.duration),
        );
      impacts.push({
        ...loss,
        actor,
        life,
        sequence,
        victim,
        victimLife: world.getField(victim, Life, "life"),
        cause: row.id,
      });
    }
  }

  function advance(step: number, apply?: (hit: Contact) => number) {
    const impacts: Impact[] = [];
    sources.length = 0;
    projectiles.each((id) => {
      sources.push(id);
    });
    if (!sources.length) return impacts;
    sources.sort((a, b) => a - b);
    roster.length = 0;
    members.each((id) => {
      roster.push(id);
    });
    roster.sort((a, b) => world.getField(a, Member, "actor") - world.getField(b, Member, "actor"));
    for (const id of sources) {
      const state = world.get(id, Ordnance);
      if (step < state.nextPulse) continue;
      const at = world.get(id, Transform3D);
      const owner =
        roster.find((entity) => world.getField(entity, Member, "actor") === state.actor) ??
        NULL_ENTITY;
      if (state.phase === "burning") {
        pulse(state, at, owner, step, impacts, apply);
        state.nextPulse += tables.get(ordnance, "thermite").pulse;
      } else {
        state.nextPulse = step + 1;
        const ignited = fly(state, at, owner, step);
        if (state.item === "thermite" ? ignited : step >= state.expiresAt) {
          const { actor, life, sequence, item, match, generation } = state;
          world.events.emit(Detonation, (event) =>
            Object.assign(event, {
              actor,
              life,
              sequence,
              item,
              match,
              generation,
              x: at.x,
              y: at.y,
              z: at.z,
            }),
          );
        }
        if (step >= state.expiresAt && state.item !== "thermite")
          pulse(state, at, owner, step, impacts, apply);
      }
      if (step >= state.expiresAt) world.destroyImmediate(id);
      else {
        world.set(id, Transform3D, at);
        world.set(id, Ordnance, state);
      }
    }
    return impacts;
  }
  return { prime, release, preview, advance };
}
