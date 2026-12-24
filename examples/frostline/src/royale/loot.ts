import { ammo, evo, knockdown, loot, pool, weapons, type LootRow } from "@project/tables";
import type { App } from "@takten/core";
import { NULL_ENTITY, type EntityId, type ComponentSnapshot } from "@takten/ecs";
import { createRng, hashString, type Vec3 } from "@takten/math";
import { Navigation3D } from "@takten/navigation/spatial";
import { Physics3D } from "@takten/physics3d";
import { currentSceneContext } from "@takten/scene/runtime";
import { Tables, type TablesApi } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import { accessible, canAct, type LootContext } from "./inventory";
import { Pickup, Shield, Weapon } from "./items";
import { Deployment, Source } from "./layout";
import { Match, valleySeedRevision } from "./match";
import {
  anchors,
  binPosition,
  binApproach,
  operatorFootOffset,
  valleyMap,
  type Valley,
} from "./valley";

type Kind = ComponentSnapshot<typeof Source.schema>["kind"];
const tiers = ["common", "white", "blue", "purple", "gold"] as const;
export function rolls(seed: number, key: string, ordinal = 0) {
  return createRng(hashString(valleySeedRevision + "/valley/" + key + "/" + ordinal, seed));
}

function draw(
  tables: TablesApi,
  weights: LootRow,
  kind: Kind,
  index: number,
  random: () => number,
) {
  const choices = tiers.map((tier) => {
    const row = tables.get(pool, tier);
    const items =
      kind === "weapon"
        ? row.weapons
        : kind === "medicine"
          ? row.healing
          : [
              ...row.weapons,
              ...row.ammo,
              ...row.attachments,
              ...row.backpacks,
              ...row.evo,
              ...row.helmets,
              ...row.knockdown,
              ...row.healing,
              ...row.ordnance,
            ];
    const guarantee = kind === "package" && index === 0;
    const weight =
      items.length && (!guarantee || tier === "purple" || tier === "gold") ? weights[tier] : 0;
    return { items, weight };
  });
  let value = random() * choices.reduce((sum, row) => sum + row.weight, 0);
  for (const { items, weight } of choices) {
    value -= weight;
    if (value < 0) return items[Math.floor(random() * items.length)]!;
  }
  throw Error("pool.csv: no eligible " + kind + " in loot.csv/" + weights.id);
}

export function lootContext(app: App, map = valleyMap(app.get(Tables))): LootContext {
  const { world } = app,
    physics = app.get(Physics3D);
  return {
    world,
    physics,
    tables: app.get(Tables),
    floorAt: map.floorAt,
    unlocked: (source) =>
      !world.has(source, Source) || world.getField(source, Source, "state") === "open",
    dropPoint(actor) {
      const { x, y, z } = world.get(actor, Transform3D);
      return physics.ray({ x, y, z }, { x: 0, y: -1, z: 0 }, 1.25, { layers: 1 })[0]?.point;
    },
  };
}

export function openBin(ctx: LootContext, actor: EntityId, source: EntityId) {
  const { world } = ctx;
  if (!canAct(world, actor) || !world.has(source, Source)) return false;
  const bin = world.get(source, Source);
  if (
    bin.kind !== "bin" ||
    bin.state !== "sealed" ||
    !accessible({ ...ctx, unlocked: (id) => id === source }, actor, source, bin.floor)
  )
    return false;
  world.set(source, Source, { state: "open", openedAt: world.tick + 1 });
  return true;
}

export function stockValley(app: App, match: EntityId, map: Valley) {
  const { world } = app,
    tables = app.get(Tables),
    nav = app.get(Navigation3D);
  const context = currentSceneContext(world)!;
  const scene = context.instance!.entities;
  const seed = world.getField(match, Match, "seed");
  const hotZone = map.districts[Math.floor(rolls(seed, "hot-zone")() * map.districts.length)]!.id;
  world.setField(match, Deployment, "hotZone", hotZone);
  const keys = new Set<string>();
  const origin = map.districts.find((d) => d.id === "relay")!;
  const ground = nav.locate({
    point: [origin.x, origin.y, origin.z],
    horizontal: 0.5,
    vertical: 0.45,
  });
  if (ground.status !== "located") throw Error("valley.scene: missing Relay route origin");
  const connectedFloor = ground.floor;
  const footOffset = operatorFootOffset(tables);
  function source(key: string, kind: Kind, weights: LootRow, at: Vec3, round = 0) {
    const bin = kind === "bin";
    const crate = kind === "package";
    const id = scene.get(key);
    if (!id || keys.has(key)) throw Error("valley.scene: missing or duplicate anchor " + key);
    keys.add(key);
    const pose = world.get(id, Transform3D);
    if (
      !crate &&
      (pose.x !== at.x || Math.abs(pose.z - at.z) > 0.001 || Math.abs(pose.y - at.y) > 0.001)
    )
      throw Error("valley.scene: stale anchor " + key);
    const floor = map.floorAt(at);
    if (!crate) {
      const goal = bin ? binApproach(pose) : at;
      const target = nav.locate({
        point: [goal.x, goal.y, goal.z],
        horizontal: 0.5,
        vertical: 0.45,
      });
      if (target.status !== "located" || target.floor !== connectedFloor)
        throw Error("valley.scene: inaccessible anchor " + key + " / " + target.status);
      const [x, y, z] = target.point;
      // Leave room for motor stopping tolerance and the height error of the bake.
      if (bin && (x - pose.x) ** 2 + (y + footOffset - pose.y) ** 2 + (z - pose.z) ** 2 > 3.6)
        throw Error("valley.scene: approach outside interaction range for " + key);
    }
    world.add(id, Source, {
      key,
      kind,
      floor,
      state: bin ? "sealed" : crate ? "scheduled" : "open",
      round,
    });
    let slot = 0;
    function add(
      item: ComponentSnapshot<typeof Pickup.schema>["item"],
      quantity = 1,
      instance = NULL_ENTITY,
    ) {
      const row = context.spawn();
      world.add(row, Pickup, { item, source: id, slot: slot++, floor, instance, quantity });
    }
    const count = bin ? 3 : crate ? 4 : 1;
    for (let i = 0; i < count; i++) {
      const item = draw(tables, weights, kind, i, rolls(seed, key, i));
      const gun = tables.tryGet(weapons, item);
      const shield = tables.tryGet(evo, item) ?? tables.tryGet(knockdown, item);
      if (gun) {
        const instance = context.spawn();
        world.add(instance, Weapon, { gun: gun.id, loaded: gun.magazine });
        add(gun.id, 1, instance);
        add(gun.ammo, tables.get(ammo, gun.ammo).stack);
      } else if (shield) {
        const instance = context.spawn();
        world.add(instance, Shield, { item: shield.id, charge: shield.hp });
        add(shield.id, 1, instance);
      } else add(item, tables.tryGet(ammo, item)?.stack ?? 1);
    }
  }
  for (const { id, x, y, z, tier } of map.districts) {
    const weights = tables.get(loot, id === hotZone ? "hot-zone" : tier);
    for (const point of anchors({ x, y, z }))
      source(id + "-" + point.name, point.kind, weights, point);
    source(id + "-bin", "bin", weights, binPosition({ x, y, z }));
  }
  for (const round of [2, 4])
    source("package-" + round, "package", tables.get(loot, "package"), { x: 0, y: 0, z: 0 }, round);
}
