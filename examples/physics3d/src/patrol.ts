import { makeNoise3D, Senses3D } from "@takten/ai/spatial";
import type { Plugin } from "@takten/core";
import { readInput } from "@takten/input";
import { Navigation3D, NavAgent3D, setDestination3D } from "@takten/navigation/spatial";
import {
  CharacterController3D,
  CharacterMotor3D,
  Collider3D,
  RigidBody3D,
} from "@takten/physics3d";
import { markSceneOwned } from "@takten/scene/runtime";
import { addTransform3D } from "@takten/transform";
import { actions } from "./controls";
import { part } from "./rules";
import { Delivery } from "./harbor";

/** Press P to put the maintenance crew on the upper quay. */
export const patrol: Plugin = {
  name: "patrol",
  requires: ["navigation3d", "perception3d"],
  build(b) {
    b.system("update", "patrol.turn", (app) => {
      const { world } = app;
      const nav = app.get(Navigation3D);
      const input = readInput(app, actions);
      const crew = world.query(NavAgent3D);
      return () => {
        const player = part(world, "courier");
        nav.setLink("lift", world.getField(player, Delivery, "phase") !== "loading");
        if (!crew.count() && input.justPressed("patrol")) {
          for (const z of [-1.74, -1, 1, 1.74]) {
            const outward = Math.abs(z) > 1;
            const sign = outward ? 1 : -1;
            for (let rank = 0; rank < 8; rank++) {
              const id = world.spawn();
              markSceneOwned(world, id);
              const x = 7.25 + sign * (1.48 - rank * 0.42);
              addTransform3D(world, id, { x, y: 4.22, z });
              world.add(id, RigidBody3D, { type: "kinematic" });
              world.add(id, Collider3D, {
                shape: "capsule",
                radius: 0.115,
                halfHeight: 0.085,
                membership: 2,
              });
              world.add(id, CharacterController3D, { skin: 0.008, snap: 0.08 });
              world.add(id, CharacterMotor3D);
              world.add(id, Senses3D, {
                footOffset: 0.21,
                hearAlongPaths: true,
                targets: 2,
                sightRange: 1,
                memory: 30,
              });
              world.add(id, NavAgent3D, {
                drive: true,
                footOffset: 0.21,
                speed: 0.75,
                stopDistance: 0.12,
                turnRate: 0,
                horizon: 0.2,
              });
              setDestination3D(world, id, [7.25 - sign * 1.7, 4, z]);
            }
          }
          makeNoise3D(world, { x: 7.25, y: 4, z: 0 }, 4, player);
        }
        for (let i = 0, n = crew.count(); i < n; i++) {
          const id = crew.seek(i);
          const { status, goalX, goalZ } = crew.cursors[0];
          if (status === "arrived") {
            const atOuterEdge = Math.abs(goalZ) > 1;
            const turn = atOuterEdge ? goalX < 7.25 : goalX > 7.25;
            const nextZ = Math.sign(goalZ) * (atOuterEdge ? 1 : 1.74);
            setDestination3D(world, id, turn ? [goalX, 4, nextZ] : [14.5 - goalX, 4, goalZ]);
          }
        }
      };
    });
  },
};
