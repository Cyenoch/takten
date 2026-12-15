import type { EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  Collider2D,
  Physics2D,
  RigidBody2D,
  Velocity2D,
  addJoint,
  box,
  capsule,
  circle,
  physics2dPlugin,
  polygon,
  type Physics2DBackend,
} from "@takten/physics2d";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import {
  FRICTION,
  STEP_RATE,
  SUBSTEPS,
  UNITS_PER_METER,
  type Engine,
  type Material,
  type Shape,
} from "./engine";

function collider(shape: Shape) {
  switch (shape.kind) {
    case "circle":
      return circle(shape.radius);
    case "box":
      return box(shape.halfWidth, shape.halfHeight);
    case "capsule":
      return capsule(shape.halfLength, shape.radius);
    case "polygon":
      return polygon(shape.points);
  }
}

/** A backend as games use it: with components, events and transforms. */
export const inEcs =
  (makeBackend: (maxEntities: number) => Physics2DBackend): Engine =>
  ({ gravity, sleep, maxEntities = 2048 }) => {
    const app = buildTestApp(
      createApp({
        maxEntities,
        rollback: true,
        deterministic: true,
        stepRate: STEP_RATE,
      })
        .use(transformPlugin)
        .use(
          physics2dPlugin({
            backend: makeBackend(maxEntities),
            settings: {
              gravityY: gravity,
              unitsPerMeter: UNITS_PER_METER,
              sleepTime: sleep ? 0.5 : 0,
              substeps: SUBSTEPS,
            },
          }),
        ),
    );
    const { world } = app;
    const physics = app.get(Physics2D);
    const bodies: EntityId[] = [];
    const boxes: EntityId[] = [];
    const poses = new Float64Array(6 * maxEntities);

    const spawn = (x: number, y: number, shape: Shape, material: Material) => {
      const entity = world.spawn();
      addTransform(world, entity, { x, y });
      world.add(entity, Collider2D, {
        ...collider(shape),
        friction: material.friction ?? FRICTION,
        restitution: material.restitution ?? 0,
        density: material.density ?? 1,
      });
      return entity;
    };
    return {
      poses,
      read() {
        bodies.forEach((entity, i) => {
          const { x, y, rotation } = world.get(entity, Transform2D);
          const { vx, vy, angular } = world.get(entity, Velocity2D);
          poses.set([x, y, rotation, vx, vy, angular], 6 * i);
        });
      },
      addBox: (x, y, halfWidth, halfHeight, material = {}) =>
        boxes.push(spawn(x, y, { kind: "box", halfWidth, halfHeight }, material)) - 1,
      removeBox: (id) => world.destroyImmediate(boxes[id]!),
      addBody(x, y, shape, material = {}) {
        const entity = spawn(x, y, shape, material);
        world.add(entity, RigidBody2D, { type: material.kinematic ? 1 : 2 });
        world.add(entity, Velocity2D, { vx: material.vx ?? 0, vy: material.vy ?? 0 });
        return bodies.push(entity) - 1;
      },
      addRevolute: (a, b, x, y) => void addJoint(world, bodies[a]!, bodies[b]!, { kind: 1, x, y }),
      setVelocity(body, vx, vy) {
        world.setField(bodies[body]!, Velocity2D, "vx", vx);
        world.setField(bodies[body]!, Velocity2D, "vy", vy);
      },
      step: () => app.step(),
      castRays(rays) {
        physics.batch(() => {
          for (let i = 0; i < rays.length; i += 4) {
            const [x0, y0, x1, y1] = rays.subarray(i, i + 4);
            rays[i] = physics.raycast(x0!, y0!, x1!, y1!)?.fraction ?? 1;
          }
        });
      },
      snapshot: () => world.snapshot(),
      restore: (snapshot) => world.restore(snapshot),
    };
  };
