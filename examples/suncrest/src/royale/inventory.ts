import { currentSceneContext } from "@takten/scene/runtime";
import {
  ammo,
  attachments,
  backpacks,
  evo,
  healing,
  helmets,
  knockdown,
  ordnance,
  weapons,
} from "@project/tables";
import { NULL_ENTITY, type ComponentSnapshot, type EntityId, type World } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import type { Physics3DApi } from "@takten/physics3d";
import type { TablesApi } from "@takten/tables";
import { addTransform3D, Transform3D } from "@takten/transform";
import { fit, transferFittings, weaponStats, type Gun, type Mount } from "./attachments";
import { Action, Motion } from "./control";
import { gridSlots, Inventory, Pickup, Shield, Weapon } from "./items";
import { Life, Member } from "./match";

export interface KitContext {
  world: World;
  tables: TablesApi;
}
export interface LootContext extends KitContext {
  physics: Physics3DApi;
  // Supplied by the authoritative map and loot owners, never by recorded intent.
  floorAt(point: Vec3): number;
  dropPoint(actor: EntityId): Vec3 | undefined;
  unlocked(source: EntityId): boolean;
}
export type Kit = ComponentSnapshot<typeof Inventory.schema>;
type Stack = Exclude<Kit["items"][number], "none">;
type Goods = Pick<ComponentSnapshot<typeof Pickup.schema>, "item" | "quantity" | "instance">;
type Slot = number | "primary" | "secondary" | "helmet" | "backpack" | "evo" | "knockdown";
type Source = { source: EntityId; slot: Slot; revision: number };
export type Operation =
  | (Source & { kind: "take"; quantity: number })
  | (Source & { kind: "exchange"; to: Slot; dropOverflow?: boolean })
  | { kind: "fit"; gun: 0 | 1; from: number; dropOverflow?: boolean }
  | { kind: "remove"; gun: 0 | 1; mount: Mount; dropOverflow?: boolean }
  | { kind: "move"; from: number; to: number; quantity: number }
  | { kind: "swap"; from: number; to: number }
  | { kind: "drop"; from: Slot; quantity: number; dropOverflow?: boolean };
export interface Transfer {
  actor: EntityId;
  generation: number;
  life: number;
  sequence: number;
  revision: number;
  operation: Operation;
}
const empty: Goods = { item: "none", quantity: 0, instance: NULL_ENTITY };
export function canAct(world: World, actor: EntityId) {
  if (
    !world.has(actor, Member) ||
    !world.has(actor, Life) ||
    world.getField(actor, Life, "phase") !== "alive" ||
    !world.getField(actor, Life, "health") ||
    !world.has(actor, Inventory)
  )
    return false;
  const controller = world.getField(actor, Member, "controller");
  const phase = world.getField(actor, Motion, "phase");
  return (
    (controller === "bot" || controller === "human") &&
    phase !== "aboard" &&
    phase !== "descending" &&
    phase !== "braking" &&
    phase !== "touchdown"
  );
}
export function cancelAction(world: World, actor: EntityId) {
  world.set(actor, Action, {
    kind: "idle",
    target: NULL_ENTITY,
    bufferedGun: NULL_ENTITY,
    bufferedSequence: 0,
    completeAt: 0,
  });
}
export function beginAction(
  world: World,
  actor: EntityId,
  kind: "reloading" | "using" | "throwing",
  sequence: number,
  start: number,
  completeAt: number,
  target: EntityId,
  itemSlot = 0,
) {
  world.set(actor, Action, {
    kind,
    sequence,
    start,
    completeAt,
    target,
    itemSlot,
    generation: world.getField(actor, Member, "generation"),
    targetLife: world.getField(actor, Life, "life"),
    bufferedGun: NULL_ENTITY,
    bufferedSequence: 0,
  });
}
export function currentAction(
  world: World,
  actor: EntityId,
  kind: "reloading" | "using" | "throwing",
) {
  const action = world.get(actor, Action);
  if (action.kind !== kind) return;
  if (
    canAct(world, actor) &&
    world.getField(actor, Life, "life") === action.targetLife &&
    world.getField(actor, Member, "generation") === action.generation
  )
    return action;
  cancelAction(world, actor);
  return undefined;
}
export function capacity(tables: TablesApi, kit: Kit) {
  return tables.get(backpacks, kit.backpack).slots;
}
export function stackLimit(tables: TablesApi, item: Stack) {
  return (
    tables.tryGet(ammo, item)?.stack ??
    tables.tryGet(healing, item)?.stack ??
    tables.tryGet(ordnance, item)?.stack ??
    1
  );
}
function isStack(tables: TablesApi, item: Goods["item"]): item is Stack {
  return (
    tables.has(ammo, item) ||
    tables.has(healing, item) ||
    tables.has(ordnance, item) ||
    tables.has(attachments, item)
  );
}
function validSlot(index: number, slots: number) {
  return Number.isInteger(index) && index >= 0 && index < slots;
}
export function debit(kit: Kit, index: number, amount: number) {
  const left = kit.quantities[index]! - amount;
  kit.quantities[index] = left;
  if (!left) kit.items[index] = "none";
}
function store(
  tables: TablesApi,
  kit: Kit,
  item: Stack,
  amount: number,
  slots = capacity(tables, kit),
) {
  const limit = stackLimit(tables, item);
  for (const target of [item, "none"] as const) {
    for (let i = 0; i < slots && amount > 0; i++) {
      if (kit.items[i] !== target) continue;
      const n = Math.min(amount, limit - kit.quantities[i]!);
      kit.items[i] = item;
      kit.quantities[i] = kit.quantities[i]! + n;
      amount -= n;
    }
  }
  return amount;
}
function readSlot(
  { world, tables }: KitContext,
  kit: Kit,
  slot: Slot,
  slots = capacity(tables, kit),
): Goods | undefined {
  if (typeof slot === "number") {
    if (!validSlot(slot, slots)) return;
    return { item: kit.items[slot]!, quantity: kit.quantities[slot]!, instance: NULL_ENTITY };
  }
  if (slot === "backpack" || slot === "helmet")
    return { item: kit[slot], quantity: kit[slot] === "none" ? 0 : 1, instance: NULL_ENTITY };
  if (slot === "primary" || slot === "secondary") {
    const instance = kit.guns[slot === "primary" ? 0 : 1]!;
    return instance
      ? { instance, item: world.getField(instance, Weapon, "gun"), quantity: 1 }
      : empty;
  }
  const instance = kit[slot];
  return instance
    ? { instance, item: world.getField(instance, Shield, "item"), quantity: 1 }
    : empty;
}
function put(
  tables: TablesApi,
  kit: Kit,
  slot: Slot,
  { item, quantity, instance }: Goods,
  slots = capacity(tables, kit),
) {
  if (typeof slot === "number") {
    if (
      !validSlot(slot, slots) ||
      (item !== "none" && (!isStack(tables, item) || quantity > stackLimit(tables, item)))
    )
      return false;
    kit.items[slot] = item;
    kit.quantities[slot] = quantity;
  } else if (slot === "backpack") {
    const pack = tables.tryGet(backpacks, item);
    if (!pack) return false;
    kit.backpack = pack.id;
  } else if (slot === "helmet") {
    const helmet = tables.tryGet(helmets, item);
    if (item !== "none" && !helmet) return false;
    kit.helmet = helmet?.id ?? "none";
  } else if (slot === "primary" || slot === "secondary") {
    if (item !== "none" && !tables.has(weapons, item)) return false;
    kit.guns[slot === "primary" ? 0 : 1] = instance;
    if (!instance && kit.active === slot) kit.active = "holstered";
  } else {
    if (item !== "none" && !(slot === "evo" ? tables.has(evo, item) : tables.has(knockdown, item)))
      return false;
    kit[slot] = instance;
  }
  return true;
}
function compact(tables: TablesApi, kit: Kit, drops?: Goods[]) {
  const contents = kit.items.map((item, i) => ({ item, quantity: kit.quantities[i]! }));
  kit.items.fill("none");
  kit.quantities.fill(0);
  for (const { item, quantity } of contents) {
    if (item === "none") continue;
    const excess = store(tables, kit, item, quantity);
    if (!excess) continue;
    if (!drops) return false;
    drops.push({ item, quantity: excess, instance: NULL_ENTITY });
  }
  return true;
}
function equipmentSlot(tables: TablesApi, kit: Kit, goods: Goods): Slot | undefined {
  const { item } = goods;
  if (tables.has(weapons, item))
    return !kit.guns[0] ? "primary" : !kit.guns[1] ? "secondary" : undefined;
  if (
    tables.has(backpacks, item) &&
    tables.get(backpacks, item).level > tables.get(backpacks, kit.backpack).level
  )
    return "backpack";
  if (
    tables.has(helmets, item) &&
    (kit.helmet === "none" ||
      tables.get(helmets, item).level > tables.get(helmets, kit.helmet).level)
  )
    return "helmet";
  if (tables.has(evo, item)) return "evo";
  if (tables.has(knockdown, item)) return "knockdown";
  return undefined;
}
export function accessible(ctx: LootContext, actor: EntityId, anchor: EntityId, floor: number) {
  const { world, physics } = ctx;
  if (!world.has(anchor, Transform3D) || !ctx.unlocked(anchor)) return false;
  const a = world.get(actor, Transform3D);
  const b = world.get(anchor, Transform3D);
  const x = b.x - a.x,
    y = b.y - a.y,
    z = b.z - a.z;
  if (ctx.floorAt(a) !== floor || x * x + y * y + z * z > 4) return false;
  // A ray ending exactly on the loot's supporting floor counts as a solid hit.
  const sightY = y + 0.05;
  const distance = Math.sqrt(x * x + sightY * sightY + z * z);
  return (
    !distance ||
    !physics.occluded(a, { x, y: sightY, z }, distance, { layers: 1, exclude: [actor, anchor] })
  );
}
function external(ctx: LootContext, actor: EntityId, { source, slot }: Source) {
  const { world, tables } = ctx;
  if (world.has(source, Member)) return;
  if (world.has(source, Pickup)) {
    const pickup = world.get(source, Pickup);
    if (slot !== pickup.slot || !accessible(ctx, actor, pickup.source || source, pickup.floor))
      return;
    return {
      revision: pickup.revision,
      goods: pickup,
      commit: (goods: Goods) => {
        world.set(source, Pickup, {
          item: goods.item,
          instance: goods.instance,
          quantity: goods.quantity,
          revision: pickup.revision + 1,
        });
      },
    };
  }
  if (
    !world.has(source, Inventory) ||
    !world.has(source, Transform3D) ||
    !accessible(ctx, actor, source, ctx.floorAt(world.get(source, Transform3D)))
  )
    return;
  const box = world.get(source, Inventory);
  // A death box retains its full grid when the wearable backpack is looted.
  const goods = readSlot(ctx, box, slot, gridSlots);
  if (!goods) return;
  return {
    revision: box.revision,
    goods,
    box,
    commit: () => {
      world.set(source, Inventory, box);
    },
    replace: (value: Goods) => {
      box.revision++;
      return put(tables, box, slot, value, gridSlots);
    },
  };
}
function validQuantity(n: number, goods: Goods) {
  return Number.isInteger(n) && n > 0 && n <= goods.quantity;
}
function remainder(goods: Goods, n: number): Goods {
  return n === goods.quantity ? empty : { ...goods, quantity: goods.quantity - n };
}

function validInstance(
  { world, tables }: KitContext,
  kit: Kit,
  { item, quantity, instance }: Goods,
) {
  if (tables.has(weapons, item)) {
    return (
      quantity === 1 &&
      world.has(instance, Weapon) &&
      world.getField(instance, Weapon, "gun") === item &&
      !kit.guns.includes(instance)
    );
  }
  if (tables.has(evo, item) || tables.has(knockdown, item)) {
    return (
      quantity === 1 &&
      world.has(instance, Shield) &&
      world.getField(instance, Shield, "item") === item &&
      kit.evo !== instance &&
      kit.knockdown !== instance
    );
  }
  return !instance && (quantity === 1 || isStack(tables, item));
}

function reloadChanged(
  ctx: KitContext,
  actor: EntityId,
  target: EntityId,
  kit: Kit,
  changes: Map<EntityId, Gun>,
) {
  if (changes.has(target)) return true;
  const { world, tables } = ctx;
  const family = weaponStats(tables, world.get(target, Weapon)).ammo;
  const original = world.get(actor, Inventory);
  return kit.items.some(
    (item, i) =>
      (item === family || original.items[i] === family) &&
      (item !== original.items[i] || kit.quantities[i] !== original.quantities[i]),
  );
}

/** All writes below target bounded component snapshots until both owners can commit. */
export function transfer(ctx: LootContext, request: Transfer) {
  const { world, tables } = ctx;
  const { actor, operation: op } = request;
  const reject = (reason: string) => ({
    ok: false as const,
    reason,
    inventory: world.has(actor, Inventory) ? world.get(actor, Inventory) : undefined,
  });
  if (
    !canAct(world, actor) ||
    world.getField(actor, Life, "life") !== request.life ||
    world.getField(actor, Member, "generation") !== request.generation
  )
    return reject("ineligible");
  const kit = world.get(actor, Inventory);
  if (kit.revision !== request.revision) return reject("stale");
  const action = world.get(actor, Action);
  if (action.kind !== "idle" && action.kind !== "reloading" && action.kind !== "using")
    return reject("locked");
  const drops: Goods[] = [];
  const oldCapacity = capacity(tables, kit);
  let moved = 1;
  let commitSource: (() => void) | undefined;
  const changes = new Map<EntityId, Gun>();
  const spill = (item: Stack, amount: number, box?: Kit) => {
    let excess = store(tables, kit, item, amount);
    if (excess && box) excess = store(tables, box, item, excess, gridSlots);
    if (!excess) return true;
    if (!("dropOverflow" in op && op.dropOverflow)) return false;
    drops.push({ item, quantity: excess, instance: NULL_ENTITY });
    return true;
  };
  const unload = (gun: Gun, box?: Kit) => {
    const stats = weaponStats(tables, gun);
    if (gun.loaded <= stats.magazine) return true;
    const extra = gun.loaded - stats.magazine;
    gun.loaded = stats.magazine;
    return spill(stats.ammo, extra, box);
  };
  if (op.kind === "fit" || op.kind === "remove") {
    const id = kit.guns[op.gun];
    if (!id) return reject("slot");
    const gun = world.get(id, Weapon);
    if (op.kind === "fit") {
      const part = readSlot(ctx, kit, op.from);
      const fitting = part && tables.tryGet(attachments, part.item);
      if (!fitting) return reject("slot");
      const prior = fit(tables, gun, fitting, "manual");
      if (prior === undefined) return reject("incompatible");
      debit(kit, op.from, 1);
      if (prior !== "none" && !spill(prior, 1)) return reject("full");
    } else {
      const prior = gun[op.mount];
      if (prior === "none") return reject("empty");
      if (!spill(prior, 1)) return reject("full");
      gun[op.mount] = "none";
    }
    if (!unload(gun)) return reject("full");
    changes.set(id, gun);
  } else if (op.kind === "move" || op.kind === "swap") {
    const from = readSlot(ctx, kit, op.from),
      to = readSlot(ctx, kit, op.to);
    if (!from || !to || !from.quantity || op.from === op.to) return reject("slot");
    if (op.kind === "swap") {
      put(tables, kit, op.from, to);
      put(tables, kit, op.to, from);
    } else {
      if (!validQuantity(op.quantity, from)) return reject("quantity");
      moved = op.quantity;
      if (
        (to.quantity && to.item !== from.item) ||
        !put(tables, kit, op.to, { ...from, quantity: moved + to.quantity })
      )
        return reject("full");
      debit(kit, op.from, moved);
    }
  } else if (op.kind === "drop") {
    const from = readSlot(ctx, kit, op.from);
    if (!from || !validQuantity(op.quantity, from)) return reject("quantity");
    moved = op.quantity;
    drops.push({ ...from, quantity: moved });
    put(tables, kit, op.from, remainder(from, moved));
  } else {
    const source = external(ctx, actor, op);
    if (!source) return reject("inaccessible");
    if (source.revision !== op.revision)
      return { ...reject("stale"), source: source.goods, sourceRevision: source.revision };
    const incoming = source.goods;
    if (incoming.item === "none" || !incoming.quantity) return reject("empty");
    if (!validInstance(ctx, kit, incoming)) return reject("instance");
    if (op.kind === "take" && !validQuantity(op.quantity, incoming)) return reject("quantity");
    let outgoing: Goods;
    if (op.kind === "take" && isStack(tables, incoming.item)) {
      let remaining = op.quantity;
      outgoing = empty;
      const part = tables.tryGet(attachments, incoming.item);
      if (part) {
        for (const index of kit.active === "secondary" ? [1, 0] : [0, 1]) {
          const id = kit.guns[index];
          if (!id || !remaining) continue;
          const gun = world.get(id, Weapon);
          const prior = fit(tables, gun, part);
          if (prior === undefined) continue;
          changes.set(id, gun);
          remaining--;
          if (prior !== "none" && store(tables, kit, prior, 1)) {
            if (incoming.quantity !== 1) return reject("full");
            outgoing = { item: prior, quantity: 1, instance: NULL_ENTITY };
          }
        }
      }
      moved = op.quantity - store(tables, kit, incoming.item, remaining);
      if (!moved) return reject("full");
      if (!outgoing.quantity) outgoing = remainder(incoming, moved);
    } else {
      const slot = op.kind === "exchange" ? op.to : equipmentSlot(tables, kit, incoming);
      if (slot === undefined) return reject("choose-slot");
      const selected = readSlot(ctx, kit, slot);
      if (!selected || !put(tables, kit, slot, incoming)) return reject("slot");
      if ((slot === "primary" || slot === "secondary") && selected.instance) {
        const next = world.get(incoming.instance, Weapon);
        const previous = world.get(selected.instance, Weapon);
        for (const loose of transferFittings(tables, next, previous)) {
          if (!spill(loose.id, 1, source.box)) return reject("full");
        }
        if (!unload(previous, source.box)) return reject("full");
        changes.set(incoming.instance, next);
        changes.set(selected.instance, previous);
      }
      outgoing = selected;
      moved = incoming.quantity;
    }
    if (source.replace && !source.replace(outgoing)) return reject("full");
    commitSource = () => source.commit(outgoing);
  }
  if (
    capacity(tables, kit) < oldCapacity &&
    !compact(tables, kit, "dropOverflow" in op && op.dropOverflow ? drops : undefined)
  )
    return reject("full");
  const removedReloadTarget = action.kind === "reloading" && !kit.guns.includes(action.target);
  if (
    action.kind === "reloading" &&
    !removedReloadTarget &&
    reloadChanged(ctx, actor, action.target, kit, changes)
  )
    return reject("locked");
  const dropped: EntityId[] = [];
  if (drops.length) {
    const point = ctx.dropPoint(actor);
    if (!point || world.aliveCount + drops.length > world.maxEntities) return reject("drop");
    if (ctx.floorAt(point) !== ctx.floorAt(world.get(actor, Transform3D))) return reject("floor");
    const floor = ctx.floorAt(point);
    for (const goods of drops) {
      const entity = currentSceneContext(world)?.spawn() ?? world.spawn();
      addTransform3D(world, entity, point);
      world.add(entity, Pickup, { ...goods, floor });
      dropped.push(entity);
    }
  }
  for (const [id, gun] of changes) world.set(id, Weapon, gun);
  commitSource?.();
  if (removedReloadTarget) cancelAction(world, actor);
  else if (action.bufferedGun && !kit.guns.includes(action.bufferedGun))
    world.set(actor, Action, { bufferedGun: NULL_ENTITY, bufferedSequence: 0 });
  kit.revision++;
  world.set(actor, Inventory, kit);
  return { ok: true as const, inventory: kit, moved, dropped };
}

/** The death system owns box placement and its independent recovery right. */
export function moveToBox(world: World, actor: EntityId, box: EntityId) {
  if (
    !world.has(actor, Inventory) ||
    world.getField(actor, Life, "phase") !== "eliminated" ||
    !world.isActive(box) ||
    world.has(box, Member) ||
    world.has(box, Inventory)
  )
    return false;
  const kit = world.get(actor, Inventory);
  kit.active = "holstered";
  kit.revision++;
  cancelAction(world, actor);
  world.remove(actor, Inventory);
  world.add(box, Inventory, kit);
  return true;
}

export function resolveTransfers(ctx: LootContext, commands: readonly Transfer[]) {
  const id = (command: Transfer) =>
    ctx.world.has(command.actor, Member) ? ctx.world.getField(command.actor, Member, "actor") : 0;
  return [...commands]
    .sort((a, b) => id(a) - id(b) || a.sequence - b.sequence)
    .map((command) => transfer(ctx, command));
}
