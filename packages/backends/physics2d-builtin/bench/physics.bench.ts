/**
 * Milliseconds per simulation step. Run: `bun packages/backends/physics2d-builtin/bench/physics.bench.ts`.
 * `pile`: everything in contact and kept awake, the worst case. `topdown`: an open arena without gravity, few contacts.
 */
import type { ComponentInit } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  Collider2D,
  Physics2D,
  RigidBody2D,
  Velocity2D,
  box,
  capsule,
  circle,
  physics2dPlugin,
  polygon,
} from "@takten/physics2d";
import { addTransform, transformPlugin } from "@takten/transform";

import { builtinPhysics2d } from "../src/index";

const WARMUP_STEPS = 600;
const MEASURED_STEPS = 600;
const SHAPES = [circle(8), box(8, 8), capsule(5, 5), polygon([-9, 6, 0, -9, 9, 6])];

type ColliderInit = ComponentInit<(typeof Collider2D)["schema"]>;

function scene(
  gravityY: number,
  bodies: number,
  statics: number,
  halfWidth: number,
  sleepTime: number,
) {
  const app = buildTestApp(
    createApp({ maxEntities: 4096 })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: builtinPhysics2d(), settings: { gravityY, sleepTime } })),
  );
  const { world } = app;
  const fixed = (x: number, y: number, collider: ColliderInit) => {
    const e = world.spawn();
    addTransform(world, e, { x, y });
    world.add(e, Collider2D, collider);
    return e;
  };
  for (const side of [-1, 1]) {
    fixed(0, side * halfWidth, box(halfWidth, 20));
    fixed(side * halfWidth, 0, box(20, halfWidth));
  }
  // Scenery far outside: what static colliders cost when nothing is near them.
  for (let i = 0; i < statics; i++)
    fixed((i % 50) * 32, 5000 + Math.floor(i / 50) * 32, box(16, 16));
  const random = (range: number) => (world.rng.nextFloat() * 2 - 1) * range;
  for (let i = 0; i < bodies; i++) {
    const e = fixed(random(halfWidth - 40), random(halfWidth - 40), {
      ...SHAPES[i % SHAPES.length],
      restitution: gravityY === 0 ? 1 : 0,
      friction: gravityY === 0 ? 0 : 0.5,
    });
    world.add(e, RigidBody2D);
    world.add(e, Velocity2D, { vx: random(150), vy: random(150) });
  }
  return app;
}

function report(name: string, samples: number[]): void {
  samples.sort((a, b) => a - b);
  const mean = samples.reduce((sum, v) => sum + v, 0) / samples.length;
  const p99 = samples[Math.floor(samples.length * 0.99)]!;
  console.log(`${name.padEnd(34)} mean ${mean.toFixed(3)} ms   p99 ${p99.toFixed(3)} ms`);
}

for (const [name, gravityY, bodies, statics, halfWidth, sleepTime] of [
  ["pile, 500 bodies", 980, 500, 0, 250, 0],
  ["pile, 500 bodies, 2000 statics", 980, 500, 2000, 250, 0],
  ["pile, 500 bodies, asleep", 980, 500, 0, 250, 0.5],
  ["topdown, 500 bodies", 0, 500, 0, 600, 0],
] as const) {
  const app = scene(gravityY, bodies, statics, halfWidth, sleepTime);
  app.stepN(WARMUP_STEPS);
  const samples: number[] = [];
  for (let i = 0; i < MEASURED_STEPS; i++) {
    const start = performance.now();
    app.step();
    samples.push(performance.now() - start);
  }
  report(name, samples);
}

{
  const app = scene(0, 500, 500, 600, 0);
  const physics = app.get(Physics2D);
  app.stepN(60);
  const casts = () => {
    for (let i = 0; i < 1000; i++) physics.raycast(0, 0, 500 - i, i - 500);
  };
  for (const [name, run] of [
    ["1000 raycasts, one by one", casts],
    ["1000 raycasts, in a batch", () => physics.batch(casts)],
  ] as const) {
    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      run();
      if (i >= 50) samples.push(performance.now() - start);
    }
    report(name, samples);
  }
}
