import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  Collider2D,
  RigidBody2D,
  Velocity2D,
  box,
  circle,
  physics2dPlugin,
  type Physics2DBackend,
} from "@takten/physics2d";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

export function stepFallingBall(app: App): {
  readonly y: number;
  readonly hash: number;
} {
  const { world } = app;
  const floor = world.spawn();
  addTransform(world, floor, { x: 0, y: 200 });
  world.add(floor, Collider2D, box(300, 10));
  const ball = world.spawn();
  addTransform(world, ball, { x: 0, y: 0 });
  world.add(ball, Collider2D, circle(10));
  world.add(ball, RigidBody2D);
  world.add(ball, Velocity2D);
  app.stepN(120);
  return { y: world.get(ball, Transform2D).y, hash: world.stateHash() };
}

/** A ball that lands on a floor whose top is at 190. The same in a test and in a built game. */
export function fallingBall(backend: Physics2DBackend): {
  readonly y: number;
  readonly hash: number;
} {
  const app = buildTestApp(
    createApp({ seed: 1, rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend, settings: { gravityY: 980 } })),
  );
  return stepFallingBall(app);
}
