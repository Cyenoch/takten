import type { Plugin } from "@takten/core";
import { defineComponent, u8, type EntityId, type World } from "@takten/ecs";
import { readInput } from "@takten/input";
import { detAtan2, detHypot } from "@takten/math";
import {
  Collider3D,
  PhysicsTransition3D,
  Joint3D,
  Physics3D,
  Physics3DSettings,
  RigidBody3D,
  Velocity3D,
  type PhysicsPair3D,
} from "@takten/physics3d";
import { currentSceneContext, markSceneOwned, requestScene } from "@takten/scene/runtime";
import { addTransform3D, Transform3D } from "@takten/transform";

import { actions } from "./controls";
import { Delivery, harbor } from "./harbor";

export const Flare = defineComponent("Flare", { life: u8(18) });
export const liftBottom = 0.6;
export const liftTop = 3;
export const flareRadius = 0.09;

export function part(world: World, name: string): EntityId {
  const id = currentSceneContext(world)?.instance?.entities.get(name);
  if (id === undefined) throw new Error(harbor + " requires " + name);
  return id;
}

function touches({ a, b }: PhysicsPair3D, first: EntityId, second: EntityId) {
  return (a === first && b === second) || (a === second && b === first);
}

function fire(world: World, player: EntityId) {
  const from = world.get(player, Transform3D);
  const to = world.get(part(world, "beacon"), Transform3D);
  const dx = to.x - from.x,
    dy = to.y - from.y,
    dz = to.z - from.z;
  const distance = detHypot(detHypot(dx, dy), dz);
  const muzzle = 0.52 / distance;
  const velocity = 96 / distance;
  const flare = world.spawn();
  markSceneOwned(world, flare);
  addTransform3D(world, flare, {
    x: from.x + dx * muzzle,
    y: from.y + dy * muzzle,
    z: from.z + dz * muzzle,
  });
  world.add(flare, RigidBody3D, { type: "dynamic", gravityScale: 0, ccd: true });
  world.add(flare, Collider3D, { shape: "sphere", radius: flareRadius });
  world.add(flare, Velocity3D, { x: dx * velocity, y: dy * velocity, z: dz * velocity });
  world.add(flare, Flare);
}

export const delivery: Plugin = {
  name: "delivery",
  build(builder) {
    builder.component(Delivery, Flare);
    builder.system("update", "delivery.drive", (app) => {
      const { world } = app;
      const physics = app.get(Physics3D);
      const input = readInput(app, actions);
      const shots = world.query(Flare);
      const move = { x: 0, y: 0 };
      return (_, dt) => {
        if (input.justPressed("restart")) {
          requestScene(world, harbor);
          return;
        }
        const player = part(world, "courier");
        const state = world.get(player, Delivery);
        shots.each((id, shot) => {
          if (--shot.life === 0) world.commands.destroy(id);
        });
        if (state.phase === "lit") return;

        const lift = part(world, "lift");
        const platform = world.get(lift, Transform3D);
        const feet = physics.character(player);
        const riding = feet?.support === lift;
        const position = world.get(player, Transform3D);
        if (world.getField(part(world, "crate"), Transform3D, "y") < -3) {
          requestScene(world, harbor);
          return;
        }
        if (position.y < -3) {
          const start = world.get(part(world, "crate"), Transform3D);
          physics.teleport(player, { x: start.x, y: 0.8, z: 1.95 }, "clear");
          world.set(player, Delivery, { vertical: 0, boarding: 0 });
          return;
        }

        input.vector("move", move);
        const walking = move.x !== 0 || move.y !== 0;
        const jump = !!feet?.grounded && input.buffered("jump", 6);
        if (jump) input.consume("jump");
        const gravity = world.resource(Physics3DSettings).gravityY;
        const y = jump ? 6.9 : feet?.grounded ? 0 : state.vertical + gravity * dt;
        // Launch vertically to clear the platform skin even when pressing against a wall.
        const speed = jump ? 0 : 4.6;
        physics.move(player, { x: move.x * speed, y, z: move.y * speed }, jump);

        // Wait for both feet to clear the lip before raising the deck.
        const boarding = riding && state.phase !== "loading" ? Math.min(16, state.boarding + 1) : 0;
        const goal = boarding === 16 ? liftTop : liftBottom;
        const travel = Math.min(2.3 * dt, Math.abs(goal - platform.y));
        physics.target(lift, {
          x: platform.x,
          y: platform.y + Math.sign(goal - platform.y) * travel,
          z: platform.z,
        });
        if (state.phase === "aiming" && input.justPressed("fire") && !shots.count())
          fire(world, player);
        world.set(player, Delivery, {
          vertical: y,
          boarding,
          elapsed: state.elapsed + Number(state.elapsed > 0 || walking || jump),
          yaw: walking ? detAtan2(move.x, move.y) : state.yaw,
        });
      };
    });

    builder.system("postUpdate", "delivery.resolve", (app) => {
      const { world } = app;
      const physics = app.get(Physics3D);
      const shots = world.query(Flare);
      return () => {
        const player = part(world, "courier");
        if (world.getField(player, Delivery, "phase") === "lit") return;
        const plate = part(world, "plate"),
          crate = part(world, "crate");
        const powered = physics.pairs().some((pair) => touches(pair, plate, crate));
        const angle = powered ? 1.57 : 0;
        world.set(part(world, "hinge"), Joint3D, { max: angle, targetPosition: angle });
        const support = physics.character(player)?.support;
        let phase: "loading" | "boarding" | "riding" | "aiming" | "lit" = "loading";
        if (powered) {
          if (support === part(world, "roof")) phase = "aiming";
          else if (support === part(world, "lift")) phase = "riding";
          else phase = "boarding";
        }
        if (shots.count()) {
          const shot = shots.first(),
            beacon = part(world, "beacon");
          world.events.peek(PhysicsTransition3D, (pair) => {
            if (pair.kind === "contactBegin" && powered && touches(pair, shot, beacon))
              phase = "lit";
          });
        }
        world.setField(player, Delivery, "phase", phase);
      };
    });
  },
};
