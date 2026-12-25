import type { EntityId, World } from "@takten/ecs";
import { Navigation3D } from "@takten/navigation/spatial";
import type { App } from "@takten/core";
import { currentSceneContext } from "@takten/scene/runtime";
import { Collider3D, Physics3D } from "@takten/physics3d";
import { Tables } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import { type Vec3 } from "@takten/math";
import { Life, Member, Match } from "./match";
import { operatorFootOffset, stationScale, type Valley } from "./valley";
import type { RecoveryTerrain } from "./recovery";

export function observer(world: World, match: EntityId, actor: EntityId) {
  if (world.getField(actor, Life, "phase") !== "eliminated") return actor;
  const squad = world.getField(actor, Member, "squad");
  return (
    world
      .get(match, Match)
      .roster.find(
        (id) =>
          id &&
          id !== actor &&
          world.getField(id, Member, "squad") === squad &&
          world.getField(id, Life, "phase") === "alive",
      ) ?? actor
  );
}

export function stationPart(part: string) {
  const [site, name] = part.split("/");
  if (!name || !site) return;
  const level = /^(?:west|east|centre)-(?:north|south|end)-(\d)|^(?:passage|stairs)-(\d)/.exec(
    name,
  );
  const floor = level ? Number(level[1] ?? level[2]) : /^(operations|stock)/.test(name) ? 1 : 0;
  return {
    site,
    floor,
    interior:
      !level || name.includes("slab") || name.startsWith("passage") || name.startsWith("stairs"),
  };
}

/** Ignore cutaway floors only on the cursor ray. Muzzle casts still hit every floor. */
export function stationCover(world: World, map: Valley) {
  const cover = map.districts.map(() => [[], []] as [EntityId[], EntityId[]]);
  for (const [name, id] of currentSceneContext(world)!.instance!.entities) {
    const part = stationPart(name);
    if (!part || !part.floor || !world.has(id, Collider3D)) continue;
    const group = cover[map.districts.findIndex((s) => s.id === part.site)];
    group?.[0].push(id);
    if (part.floor === 2) group?.[1].push(id);
  }
  return cover;
}

export function stationGroups(index: number, floor: number) {
  return index < 0 || floor >= 2 ? 0 : (floor === 0 ? 3 : 2) << (index * 2);
}

export function occupancy(map: Valley, feet: Vec3) {
  const index = map.districts.findIndex(
    (s) =>
      Math.abs(s.x - feet.x) < 7.2 * stationScale && Math.abs(s.z - feet.z) < 4.8 * stationScale,
  );
  const floor = map.floorAt(feet);
  return { index, floor, groups: stationGroups(index, floor) };
}

export function terrain(app: App, map: Valley) {
  const { world } = app;
  const physics = app.get(Physics3D);
  const nav = app.get(Navigation3D);
  const offset = operatorFootOffset(app.get(Tables));
  function surface(id: EntityId) {
    const at = world.get(id, Transform3D);
    const hit = physics.ray(at, { x: 0, y: -1, z: 0 }, 512, { layers: 1 })[0];
    return hit?.point ? { ...hit.point } : { ...at, y: map.elevation(at.x, at.z) };
  }
  function located({ x, y, z }: Vec3) {
    return nav.locate({ point: [x, y, z], horizontal: 0.48, vertical: 0.42 }).status === "located";
  }
  const recovery: RecoveryTerrain = {
    floor: (id) => map.floorAt(surface(id)),
    boxPosition: (id) => surface(id),
    sight(from, to) {
      const a = world.get(from, Transform3D),
        b = world.get(to, Transform3D);
      const x = b.x - a.x,
        y = b.y + 0.12 - a.y,
        z = b.z - a.z;
      const d = Math.sqrt(x * x + y * y + z * z);
      return !d || !physics.occluded(a, { x, y, z }, d, { layers: 1 });
    },
    anchors(box) {
      const { x, y, z } = world.get(box, Transform3D);
      return [{ x, y: y + offset, z }];
    },
    clear(point, floor) {
      const feet = { ...point, y: point.y - offset };
      return (
        map.floorAt(feet) === floor &&
        located(feet) &&
        !physics.overlap({ shape: "capsule", radius: 0.44, halfHeight: 0.38 }, point).length
      );
    },
  };
  return {
    ...recovery,
    spawnOffset: offset,
    reachable: ({ x, z }: Pick<Vec3, "x" | "z">) => located({ x, z, y: map.elevation(x, z) }),
  };
}
