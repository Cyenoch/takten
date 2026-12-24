import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import type { App } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { readInput } from "@takten/input";
import { detHypot, type Vec3 } from "@takten/math";
import { createHitBuffer3D, Physics3D } from "@takten/physics3d";
import { markSceneOwned } from "@takten/scene/runtime";
import { addTransform3D, Transform3D } from "@takten/transform";
import { mix } from "./mix";
import { controls } from "./input";
import {
  Collected,
  relayEntity,
  Soldier,
  Supply,
  slots,
  isGun,
  packs,
  type Item,
  type Match,
  type Fighter,
  type Equipment,
} from "./state";

export const takeAction = {
  grenade: "takeGrenade",
  medic: "takeMedic",
  plate: "takePlate",
} as const;
type GroundItem = {
  id: EntityId;
  kind: Item;
  x: number;
  z: number;
  distance: number;
  dropped: boolean;
};

const lootOrigin = { x: 0, y: 0.46, z: 0 };
const lootDir = { x: 0, y: 0, z: 0 };
const coverLayer = { layers: 1 } as const;

// Both the inventory and the simulation check reach against the same cover.
// Even a tiny gap between two points does not allow looting through a wall.
export function nearbyLoot(app: App) {
  const { world } = app;
  const physics = app.get(Physics3D);
  const items = world.query(Read(Supply), Read(Transform3D));
  const losCache = new Map<EntityId, { x: number; z: number; clear: boolean }>();
  let cachedX = NaN;
  let cachedZ = NaN;
  let cachedRestore = -1;
  let cachedEpoch = -1;
  let cachedPhysicsStep: number | undefined;
  return (at: Vec3) => {
    const physicsReady = physics.stepIndex !== undefined;
    if (
      at.x !== cachedX ||
      at.z !== cachedZ ||
      world.restoreCount !== cachedRestore ||
      app.timelineEpoch !== cachedEpoch ||
      (physicsReady && cachedPhysicsStep === undefined)
    ) {
      losCache.clear();
      cachedX = at.x;
      cachedZ = at.z;
      cachedRestore = world.restoreCount;
      cachedEpoch = app.timelineEpoch;
      cachedPhysicsStep = physics.stepIndex;
    }
    const found: GroundItem[] = [];
    lootOrigin.x = at.x;
    lootOrigin.z = at.z;
    items.each((id, item, { x, z }) => {
      const dx = x - at.x,
        dz = z - at.z;
      if (Math.abs(dx) > 2.5 || Math.abs(dz) > 2.5) return;
      const distance = detHypot(dx, dz);
      if (distance > 2.5) return;
      if (distance > 0.01 && physicsReady) {
        const hit = losCache.get(id);
        let clear: boolean;
        if (hit && hit.x === x && hit.z === z) {
          clear = hit.clear;
        } else {
          lootDir.x = dx;
          lootDir.z = dz;
          clear = !physics.occluded(lootOrigin, lootDir, distance, coverLayer);
          losCache.set(id, { x, z, clear });
        }
        if (!clear) return;
      }
      found.push({ id, kind: item.kind, x, z, distance, dropped: item.dropped });
    });
    return found.sort((a, b) => a.distance - b.distance || a.id - b.id);
  };
}

export function canRestore(player: Fighter, kind: Item) {
  return (kind === "medic" && player.health < 100) || (kind === "plate" && player.armor < 75);
}

function shouldAutoRestore(player: Fighter, kind: "medic" | "plate") {
  // Don't burn a 45-point medkit/plate on tiny scratches if the bag still has room to stow it.
  if (player[kind] >= packs[kind].limit) return canRestore(player, kind);
  return kind === "medic" ? player.health <= 90 : player.armor <= 65;
}

export function inventory(app: App) {
  const { world } = app;
  const physics = app.get(Physics3D);
  const assets = app.tryGet(Assets);
  const input = readInput(app, controls);
  const pickup = assets?.asset("sound", "pickup.wav");
  const healed = assets?.asset("sound", "heal.wav");
  const equipPlate = assets?.asset("sound", "equip.wav");
  const kit = assets?.asset("sound", "heal-tick.wav");
  const pin = assets?.asset("sound", "frag-pin.wav");
  const swap = assets?.asset("sound", "swap.wav");
  const nearby = nearbyLoot(app);
  function local(actor: Fighter) {
    const id = relayEntity(world, "player");
    return (
      world.isActive(id) &&
      world.has(id, Soldier) &&
      actor.slot === world.getField(id, Soldier, "slot")
    );
  }
  const dropOrigin = { x: 0, y: 0.46, z: 0 };
  const dropDir = { x: 0, y: 0, z: 0 };
  const dropHit = createHitBuffer3D();

  function report(round: Match, item: Item, event: Match["pickupKind"]) {
    round.item = item;
    round.pickupKind = event;
    round.pickup = round.elapsed;
  }

  function restore(round: Match, actor: Fighter, item: "medic" | "plate") {
    if (item === "medic") actor.health = Math.min(100, actor.health + 45);
    else actor.armor = Math.min(75, actor.armor + 45);
    if (local(actor)) {
      report(round, item, "restored");
      const finish = item === "plate" ? equipPlate : healed;
      if (finish !== undefined) emitSound(world, finish, { bus: mix.gear, volume: 0.31 });
    }
  }

  function equip(round: Match, actor: Fighter, next: Equipment) {
    if (actor.weapon === next) return;
    if (!isGun(next) && !actor[next]) {
      if (local(actor)) report(round, next, "empty");
      return;
    }
    actor.weapon = next;
    if (isGun(next)) actor.lastGun = next;
    actor.busy = 0;
    actor.cooldown = Math.max(10, actor.cooldown);
    actor.heat = 0;
    actor.recoil = 0;
    if (swap !== undefined && local(actor))
      emitSound(world, swap, { bus: mix.weapons, volume: 0.24, priority: 1 });
  }

  function collect(round: Match, player: Fighter, at: Vec3) {
    const items = nearby(at);
    if (!items.length) return;
    const take = input.justPressed("take")
      ? items[0]
      : items.find((i) => input.justPressed(takeAction[i.kind]));
    const found =
      take ??
      items.find(
        (i) =>
          !i.dropped &&
          i.distance <= 1.32 &&
          (canRestore(player, i.kind) || player[i.kind] < packs[i.kind].limit),
      );
    if (!found) return;
    const { kind, id, x, z } = found;
    // Walking over aid repairs meaningful damage first; minor scratches stow into the bag if there is room.
    if (!take && kind !== "grenade" && shouldAutoRestore(player, kind)) {
      restore(round, player, kind);
    } else {
      if (player[kind] >= packs[kind].limit) return report(round, kind, "full");
      player[kind]++;
      report(round, kind, "stowed");
      if (pickup !== undefined) emitSound(world, pickup, { bus: mix.gear, volume: 0.23 });
    }
    world.events.emit(Collected, (event) => {
      event.item = id;
      event.x = x;
      event.z = z;
    });
    world.commands.destroy(id);
  }

  function update(round: Match, player: Fighter, at: Vec3) {
    collect(round, player, at);
    if (player.weapon === "grenade" && player.busy) return;
    const next = slots.find((slot) => input.justPressed(slot));
    if (next) {
      equip(round, player, next);
      input.consume("swap");
    } else if (input.buffered("swap", 6)) {
      const index = slots.indexOf(player.weapon);
      for (let step = 1; step < slots.length; step++) {
        const candidate = slots[(index + step) % slots.length]!;
        if (isGun(candidate) || player[candidate]) {
          equip(round, player, candidate);
          input.consume("swap");
          break;
        }
      }
    }
    const item = player.weapon;
    if (isGun(item) || !input.justPressed("drop") || !player[item]) return;
    let dropX = at.x;
    let dropZ = at.z;
    const stepOut = 0.55;
    if (physics.stepIndex !== undefined) {
      dropOrigin.x = at.x;
      dropOrigin.z = at.z;
      dropDir.x = player.aimX;
      dropDir.z = player.aimZ;
      const clearance = physics.rayFirst(dropOrigin, dropDir, stepOut + 0.2, dropHit, coverLayer)
        ? Math.max(0, dropHit.distance - 0.22)
        : stepOut;
      dropX = at.x + player.aimX * clearance;
      dropZ = at.z + player.aimZ * clearance;
    }
    const id = world.spawn();
    markSceneOwned(world, id);
    addTransform3D(world, id, { x: dropX, z: dropZ });
    world.add(id, Supply, { kind: item, dropped: true });
    player.busy = 0;
    if (!--player[item]) equip(round, player, player.lastGun);
    report(round, item, "dropped");
  }

  function use(round: Match, actor: Fighter, item: Item) {
    if (actor.busy || actor.dash || !actor[item]) return false;
    if (item !== "grenade" && !canRestore(actor, item)) {
      if (local(actor)) report(round, item, "unneeded");
      return false;
    }
    actor.busy = packs[item].duration;
    const sound = item === "grenade" ? pin : kit;
    if (sound !== undefined && local(actor))
      emitSound(world, sound, {
        bus: item === "grenade" ? mix.weapons : mix.gear,
        volume: 0.29,
        priority: 1,
      });
    return true;
  }
  function finish(round: Match, actor: Fighter, item: Item) {
    if (item !== "grenade" && canRestore(actor, item)) {
      actor[item]--;
      restore(round, actor, item);
    }
    equip(round, actor, actor.lastGun);
    if (local(actor)) actor.trigger = "blocked";
  }
  return { update, use, finish };
}
