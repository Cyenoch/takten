import { attachments, weapons, type WeaponsRow } from "@project/tables";
import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { weaponStats } from "./attachments";
import { Action } from "./control";
import { Life } from "./match";
import { Inventory, Weapon } from "./items";
import {
  beginAction,
  cancelAction,
  canAct,
  currentAction,
  debit,
  type Kit,
  type KitContext,
} from "./inventory";

export function reserves(kit: Kit, ammo: WeaponsRow["ammo"]) {
  let total = 0;
  for (let i = 0; i < kit.items.length; i++) if (kit.items[i] === ammo) total += kit.quantities[i]!;
  return total;
}
function selected(kit: Kit) {
  return kit.active === "holstered" ? NULL_ENTITY : kit.guns[kit.active === "primary" ? 0 : 1]!;
}
export function drawTicks(tables: KitContext["tables"], world: World, gunId: EntityId): number {
  if (!gunId || !world.has(gunId, Weapon)) return 4;
  const w = world.get(gunId, Weapon);
  const row = tables.tryGet(weapons, w.gun);
  if (!row) return 8;
  const base =
    row.role === "smg" || row.role === "shotgun"
      ? 8
      : row.role === "assault"
        ? 10
        : row.role === "marksman"
          ? 12
          : 14;
  const stockLevel = w.stock !== "none" ? (tables.tryGet(attachments, w.stock)?.level ?? 0) : 0;
  return Math.max(6, base - stockLevel);
}

export function draw(
  { world, tables }: KitContext,
  actor: EntityId,
  active: Kit["active"],
  step?: number,
) {
  if (!canAct(world, actor)) return false;
  const kit = world.get(actor, Inventory);
  const nextId = active === "holstered" ? NULL_ENTITY : kit.guns[active === "primary" ? 0 : 1]!;
  if (active !== "holstered" && !nextId) return false;
  if (active === kit.active) return true;
  cancelAction(world, actor);
  world.set(actor, Inventory, { active, revision: kit.revision + 1 });
  if (step !== undefined) {
    const readyAt = active === "holstered" ? step + 4 : step + drawTicks(tables, world, nextId);
    world.setField(actor, Action, "weaponReadyAt", readyAt);
  }
  return true;
}

/** Called on an accepted trigger edge or held level, once per fixed step. */
export function fire(
  { world, tables }: KitContext,
  actor: EntityId,
  step: number,
  trigger: "press" | "held",
  zoom = 1,
) {
  if (!canAct(world, actor)) return;
  const action = world.get(actor, Action);
  if (action.kind !== "idle" || step < action.weaponReadyAt) return;
  const kit = world.get(actor, Inventory);
  const id = selected(kit);
  if (!id) return;
  const gun = world.get(id, Weapon);
  if (!gun.loaded || step < gun.nextShot) return;
  const stats = weaponStats(tables, gun, zoom);
  if (trigger === "held" && !stats.automatic) return;
  world.setField(actor, Life, "protectedUntil", 0);
  world.set(id, Weapon, { loaded: gun.loaded - 1, nextShot: step + stats.interval });
  world.setField(actor, Inventory, "revision", kit.revision + 1);
  return stats;
}
export function startReload(
  { world, tables }: KitContext,
  actor: EntityId,
  step: number,
  sequence: number,
) {
  if (!canAct(world, actor) || world.getField(actor, Action, "kind") !== "idle") return false;
  const kit = world.get(actor, Inventory);
  const id = selected(kit);
  if (!id) return false;
  const gun = world.get(id, Weapon);
  const stats = weaponStats(tables, gun);
  if (gun.loaded >= stats.magazine || !reserves(kit, stats.ammo)) return false;
  beginAction(world, actor, "reloading", sequence, step, step + stats.reload, id);
  return true;
}
export function finishReload({ world, tables }: KitContext, actor: EntityId, step: number) {
  const action = currentAction(world, actor, "reloading");
  if (!action || step < action.completeAt) return false;
  cancelAction(world, actor);
  const kit = world.get(actor, Inventory);
  const id = selected(kit);
  if (!id || id !== action.target) return false;
  const gun = world.get(id, Weapon);
  const { ammo, magazine } = weaponStats(tables, gun);
  let loaded = gun.loaded;
  for (let i = 0; i < kit.items.length && loaded < magazine; i++) {
    if (kit.items[i] !== ammo) continue;
    const amount = Math.min(magazine - loaded, kit.quantities[i]!);
    debit(kit, i, amount);
    loaded += amount;
  }
  if (loaded === gun.loaded) return false;
  world.setField(id, Weapon, "loaded", loaded);
  kit.revision++;
  world.set(actor, Inventory, kit);
  return true;
}
