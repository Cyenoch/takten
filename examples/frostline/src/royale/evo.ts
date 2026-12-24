import { currentSceneContext } from "@takten/scene/runtime";
import { evo, healing, helmets, knockdown, ordnance, type WeaponsRow } from "@project/tables";
import type { EntityId } from "@takten/ecs";
import type { TablesApi } from "@takten/tables";
import { Action, type hitZones } from "./control";
import {
  beginAction,
  cancelAction,
  canAct,
  currentAction,
  debit,
  type Kit,
  type KitContext,
} from "./inventory";
import { Inventory, Shield } from "./items";
import { Life, Member } from "./match";
import { Damage } from "./events";

export function spawnProtection({ world, tables }: KitContext, actor: EntityId) {
  const kit = world.get(actor, Inventory);
  if (kit.evo || kit.knockdown) throw Error("Actor " + actor + " already owns protection");
  const armor = currentSceneContext(world)?.spawn() ?? world.spawn();
  const guard = currentSceneContext(world)?.spawn() ?? world.spawn();
  world.add(armor, Shield, { item: "evo-1", charge: tables.get(evo, "evo-1").hp });
  world.add(guard, Shield, {
    item: "knockdown-1",
    charge: tables.get(knockdown, "knockdown-1").hp,
  });
  world.set(actor, Inventory, { evo: armor, knockdown: guard, revision: kit.revision + 1 });
}

export function hitDamage(
  tables: TablesApi,
  gun: WeaponsRow,
  zone: (typeof hitZones)[number],
  helmet: Kit["helmet"],
) {
  const reduction = tables.tryGet(helmets, helmet)?.bonusReduction ?? 0;
  const multiplier =
    zone === "head" ? 1 + (gun.head - 1) * (1 - reduction) : zone === "torso" ? 1 : gun.limb;
  return Math.round(gun.damage * multiplier);
}

export interface DamageSource {
  owner: EntityId;
  match: number;
  generation: number;
  sequence: number;
  zone?: (typeof hitZones)[number];
  pellet?: number;
  actor: number;
  squad: EntityId;
  life: number;
  cause: WeaponsRow["id"] | Exclude<Kit["lastThrow"], "none"> | "storm";
}

/** Only the authoritative loss calculation can advance Evo. Feedback consumes its result. */
export function damage(
  { world, tables }: KitContext,
  victim: EntityId,
  source: DamageSource,
  amount: number,
) {
  const result = applyLoss({ world, tables }, victim, source, amount);
  if (result.health || result.shield || result.knockdown) {
    const { match, actor, life, generation, sequence, cause, zone = "none", pellet = 0 } = source;
    world.events.emit(Damage, (event) =>
      Object.assign(event, result, {
        match,
        actor,
        life,
        generation,
        sequence,
        cause,
        zone,
        pellet,
        step: world.tick + 1,
        victim: world.getField(victim, Member, "actor"),
        victimLife: world.getField(victim, Life, "life"),
      }),
    );
  }
  return result;
}

function applyLoss(
  { world, tables }: KitContext,
  victim: EntityId,
  source: DamageSource,
  amount: number,
) {
  const result = {
    health: 0,
    shield: 0,
    shieldBroken: false,
    knockdown: 0,
    levels: [] as (typeof evo.ids)[number][],
  };
  const life = world.get(victim, Life);
  if ((life.phase !== "alive" && life.phase !== "downed") || amount <= 0) return result;
  const member = world.get(victim, Member);
  const self = member.actor === source.actor;
  const storm = source.cause === "storm";
  if (
    !storm &&
    (self ? !tables.has(ordnance, source.cause) : source.squad && member.squad === source.squad)
  )
    return result;
  const downed = life.phase === "downed";
  const pool = downed ? "downedHealth" : "health";
  if (!life[pool]) return result;
  const shield = world.getField(victim, Inventory, downed ? "knockdown" : "evo");
  if (!storm && shield && (!downed || life.shieldRaised === "raised")) {
    const charge = world.getField(shield, Shield, "charge");
    const blocked = Math.min(amount, charge);
    world.setField(shield, Shield, "charge", charge - blocked);
    result[downed ? "knockdown" : "shield"] = blocked;
    result.shieldBroken = !downed && blocked > 0 && blocked === charge;
    amount -= blocked;
  }
  result.health = Math.min(amount, life[pool]);
  world.setField(victim, Life, pool, life[pool] - result.health);
  if (
    storm ||
    self ||
    downed ||
    !world.has(source.owner, Inventory) ||
    world.getField(source.owner, Member, "actor") !== source.actor ||
    world.getField(source.owner, Life, "life") !== source.life
  )
    return result;
  result.levels = advanceEvo({ world, tables }, source.owner, result.health + result.shield);
  return result;
}

export function advanceEvo({ world, tables }: KitContext, owner: EntityId, points: number) {
  const levels: (typeof evo.ids)[number][] = [];
  const armor = world.getField(owner, Inventory, "evo");
  if (!armor) return levels;
  const state = world.get(armor, Shield);
  const tier = tables.tryGet(evo, state.item);
  if (!tier) throw Error("Invalid Evo shield " + armor);
  state.progress += points;
  for (const row of tables
    .all(evo)
    .filter((row) => row.level > tier.level && row.threshold <= state.progress)
    .sort((a, b) => a.level - b.level)) {
    levels.push(row.id);
    state.item = row.id;
  }
  world.set(armor, Shield, state);
  return levels;
}

function recovery({ world, tables }: KitContext, actor: EntityId, kit: Kit, slot: number) {
  const item = kit.items[slot];
  if (!item || !kit.quantities[slot]) return;
  const row = tables.tryGet(healing, item);
  if (!row) return;
  const hp = world.getField(actor, Life, "health");
  const shield = kit.evo ? world.get(kit.evo, Shield) : undefined;
  const cap = shield ? (tables.tryGet(evo, shield.item)?.hp ?? 0) : 0;
  const current = shield?.charge ?? 0;
  const restore = (value: number, max: number, mode: typeof row.health) =>
    mode === "fill" ? max : mode === "add25" ? Math.min(max, value + 25) : value;
  const health = restore(hp, 100, row.health);
  const charge = restore(current, cap, row.shield);
  if (hp === health && charge === current) return;
  return { row, health, charge };
}

export function startHeal(
  ctx: KitContext,
  actor: EntityId,
  slot: number,
  step: number,
  sequence: number,
) {
  const { world } = ctx;
  if (!canAct(world, actor) || world.getField(actor, Action, "kind") !== "idle") return false;
  const kit = world.get(actor, Inventory);
  const plan = recovery(ctx, actor, kit, slot);
  if (!plan) return false;
  world.setField(actor, Inventory, "lastHeal", plan.row.id);
  beginAction(world, actor, "using", sequence, step, step + plan.row.duration, kit.evo, slot);
  return true;
}

export function finishHeal(ctx: KitContext, actor: EntityId, step: number) {
  const { world } = ctx;
  const action = currentAction(world, actor, "using");
  if (!action) return false;
  const kit = world.get(actor, Inventory);
  const plan = recovery(ctx, actor, kit, action.itemSlot);
  if (!plan || plan.row.id !== kit.lastHeal || action.target !== kit.evo) {
    cancelAction(world, actor);
    return false;
  }
  if (step < action.completeAt) return false;
  cancelAction(world, actor);
  debit(kit, action.itemSlot, 1);
  kit.revision++;
  world.set(actor, Inventory, kit);
  world.setField(actor, Life, "health", plan.health);
  if (kit.evo) world.setField(kit.evo, Shield, "charge", plan.charge);
  return true;
}
