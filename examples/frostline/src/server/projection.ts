import type { App } from "@takten/core";
import { hashString } from "@takten/math";
import { Navigation3D } from "@takten/navigation/spatial";
import { Physics3D } from "@takten/physics3d";
import { currentSceneContext } from "@takten/scene/runtime";
import { Transform3D } from "@takten/transform";
import { Round, Soldier, relayEntity } from "../state";

/** A common gameplay trace for offline and replicated Worlds with different Arena layouts. */
export function relayProjection(app: App) {
  const { world } = app;
  const scene = currentSceneContext(world)?.instance;
  const navigation = app.get(Navigation3D);
  const physics = app.get(Physics3D);
  const fighters: unknown[] = [];
  world.query(Soldier, Transform3D).each((id, soldier, pose) => {
    fighters[soldier.slot] = [
      scene?.stableIds.get(id),
      pose.x,
      pose.y,
      pose.z,
      soldier.health,
      soldier.armor,
    ];
  });
  const round = world.get(relayEntity(world, "player"), Round);
  const hit = physics.ray({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }, 10, { layers: 1 })[0];
  return {
    scene: scene?.file,
    step: app.stepIndex,
    slots: fighters.length,
    navigation: navigation.digest,
    spawn: navigation.locate({ point: [0, 0, 17], horizontal: 0.6, vertical: 0.5 }),
    geometry: navigation.geometry,
    cover: hit && [scene?.stableIds.get(hit.collider), hit.distance],
    hash: hashString(JSON.stringify([fighters, round])),
  };
}
