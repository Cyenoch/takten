import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import type { App } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { readInput } from "@takten/input";
import { detHypot, type Vec3 } from "@takten/math";
import { Physics3D } from "@takten/physics3d";
import { markSceneOwned } from "@takten/scene/runtime";
import { addTransform3D, Transform3D } from "@takten/transform";
import { mix } from "./mix";
import { controls } from "./input";
import {
  Collected,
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

// Both the inventory and the simulation check reach against the same cover.
// Even a tiny gap between two points does not allow looting through a wall.
export function nearbyLoot(app: App) {
  const physics = app.get(Physics3D);
  const items = app.world.query(Read(Supply), Read(Transform3D));
  return (at: Vec3) => {
    const found: GroundItem[] = [];
    items.each((id, item, { x, z }) => {
      const dx = x - at.x,
        dz = z - at.z;
      if (Math.abs(dx) > 2.5 || Math.abs(dz) > 2.5) return;
      const distance = detHypot(dx, dz);
      if (distance > 2.5) return;
      if (
        distance > 0.01 &&
        physics.stepIndex !== undefined &&
        physics.ray({ x: at.x, y: 0.46, z: at.z }, { x: dx, y: 0, z: dz }, distance, { layers: 1 })
          .length
      )
        return;
      found.push({ id, kind: item.kind, x, z, distance, dropped: item.dropped });
    });
    return found.sort((a, b) => a.distance - b.distance || a.id - b.id);
  };
}

export function canRestore(player: Fighter, kind: Item) {
  return (kind === "medic" && player.health < 100) || (kind === "plate" && player.armor < 75);
}

export function inventory(app: App) {
  const { world } = app;
  const assets = app.get(Assets);
  const input = readInput(app, controls);
  const pickup = assets.asset("sound", "supply.wav");
  const kit = assets.asset("sound", "kit.wav");
  const pin = assets.asset("sound", "pin.wav");
  const swap = assets.asset("sound", "swap.wav");
  const nearby = nearbyLoot(app);
  function report(round: Match, item: Item, event: Match["pickupKind"]) {
    round.item = item;
    round.pickupKind = event;
    round.pickup = round.elapsed;
  }

  function restore(round: Match, player: Fighter, item: "medic" | "plate") {
    if (item === "medic") player.health = Math.min(100, player.health + 45);
    else player.armor = Math.min(75, player.armor + 45);
    report(round, item, "restored");
    emitSound(world, pickup, { bus: mix.gear, volume: 0.31 });
  }

  function equip(round: Match, player: Fighter, next: Equipment) {
    if (player.weapon === next) return;
    if (!isGun(next) && !player[next]) return report(round, next, "empty");
    player.weapon = next;
    if (isGun(next)) player.lastGun = next;
    player.busy = 0;
    player.cooldown = Math.max(10, player.cooldown);
    player.heat = 0;
    player.recoil = 0;
    emitSound(world, swap, { bus: mix.gear, volume: 0.24, priority: 1 });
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
    // Walking over aid repairs damage first. An explicit pick-up goes into the bag.
    if (!take && kind !== "grenade" && canRestore(player, kind)) {
      restore(round, player, kind);
    } else {
      if (player[kind] >= packs[kind].limit) return report(round, kind, "full");
      player[kind]++;
      report(round, kind, "stowed");
      emitSound(world, pickup, { bus: mix.gear, volume: 0.23 });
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
    if (next) equip(round, player, next);
    else if (input.justPressed("swap")) {
      const index = slots.indexOf(player.weapon);
      for (let step = 1; step < slots.length; step++) {
        const candidate = slots[(index + step) % slots.length]!;
        if (isGun(candidate) || player[candidate]) {
          equip(round, player, candidate);
          break;
        }
      }
    }
    const item = player.weapon;
    if (isGun(item) || !input.justPressed("drop") || !player[item]) return;
    const id = world.spawn();
    markSceneOwned(world, id);
    addTransform3D(world, id, { x: at.x, z: at.z });
    world.add(id, Supply, { kind: item, dropped: true });
    player.busy = 0;
    if (!--player[item]) equip(round, player, player.lastGun);
    report(round, item, "dropped");
  }

  function use(round: Match, player: Fighter, item: Item) {
    if (player.busy || player.dash || !player[item]) return;
    if (item !== "grenade" && !canRestore(player, item)) return report(round, item, "unneeded");
    player.busy = packs[item].duration;
    emitSound(world, item === "grenade" ? pin : kit, { bus: mix.gear, volume: 0.29, priority: 1 });
  }
  function finish(round: Match, player: Fighter, item: Item) {
    if (item !== "grenade" && canRestore(player, item)) {
      player[item]--;
      restore(round, player, item);
    }
    equip(round, player, player.lastGun);
    player.trigger = "blocked";
  }
  return { update, use, finish };
}
