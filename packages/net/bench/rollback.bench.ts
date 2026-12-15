/**
 * Milliseconds of one correction: restoring the World and running 8 steps again, with copies and hashes.
 * Run: `bun packages/net/bench/rollback.bench.ts`.
 */
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  Collider2D,
  RigidBody2D,
  Velocity2D,
  box,
  circle,
  physics2dPlugin,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { addTransform, transformPlugin } from "@takten/transform";

import { blockInput, Net, netPlugin } from "../src/index";
import { buildGame } from "../src/testGame";
import { Timeline } from "../src/timeline";

const STEPS = 8;
const ROUNDS = 400;
const BODIES = 500;

function physicsGame(gravityY: number, checkpointEvery: number) {
  const input = blockInput({ name: "bench", seats: 2, byteLength: 1, sample: () => {} });
  const push: Plugin = {
    name: "push",
    build: (b) =>
      b.system("update", "push", (app) => {
        const { world } = app;
        const block = input.read(app, 0);
        const bodies = world.query(Velocity2D);
        return () => {
          const [first] = bodies.slots();
          if (first !== undefined) world.col(Velocity2D, "vx")[first] = (block[0] ?? 0) * 10;
        };
      }),
  };
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true, maxEntities: 1024 })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY, sleepTime: 0 } }))
      .use(netPlugin({ mode: "rollback", seats: 2, input, version: "bench", checkpointEvery }))
      .use(push),
  );
  const { world } = app;
  const wall = (x: number, y: number, halfWidth: number, halfHeight: number) => {
    const eid = world.spawn();
    addTransform(world, eid, { x, y });
    world.add(eid, Collider2D, box(halfWidth, halfHeight));
  };
  for (const side of [-1, 1]) {
    wall(0, side * 600, 600, 20);
    wall(side * 600, 0, 20, 600);
  }
  const random = (range: number) => (world.rng.nextFloat() * 2 - 1) * range;
  for (let i = 0; i < BODIES; i++) {
    const eid = world.spawn();
    addTransform(world, eid, { x: random(550), y: random(550) });
    world.add(eid, Collider2D, { ...circle(8), restitution: gravityY === 0 ? 1 : 0 });
    world.add(eid, RigidBody2D);
    world.add(eid, Velocity2D, { vx: random(100), vy: random(100) });
  }
  app.stepN(300);
  return app;
}

const at = (times: readonly number[], share: number) =>
  ([...times].sort((a, b) => a - b)[Math.floor(times.length * share)] ?? 0).toFixed(2);

function measure(name: string, app: ReturnType<typeof physicsGame>) {
  const config = app.get(Net);
  const timeline = new Timeline(app, config);
  const entry = (value: number) => {
    const bytes = new Uint8Array(1 + config.input.byteLength).fill(1);
    bytes[1] = value;
    return bytes;
  };
  const times: number[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    // Seat 0 is missing for 8 steps, then turns out different from the first of them on.
    for (let i = 0; i < STEPS; i++) {
      timeline.streams.slice(1).forEach((stream) => stream.push(entry(1)));
      timeline.advance();
    }
    for (let i = 0; i < STEPS; i++) timeline.streams[0]?.push(entry(round % 2 ? 0 : 2));
    const start = performance.now();
    if (timeline.reconcile() !== STEPS) throw new Error("the correction did not run all steps");
    times.push(performance.now() - start);
  }
  const measured = times.slice(ROUNDS / 2);
  const kb = Math.round(app.world.snapshotByteLength / 1024);
  const hash = app.world.stateHash().toString(16).padStart(8, "0");
  console.log(
    `${name.padEnd(38)} ${at(measured, 0.5)} ms median, ${at(measured, 0.99)} ms p99, ${kb} KiB, hash=0x${hash}`,
  );
}

for (const checkpointEvery of [10, 1]) {
  const suffix = `, checkpointEvery ${checkpointEvery}`;
  measure(`movement only${suffix}`, buildGame({ crowd: BODIES, net: { checkpointEvery } }).app);
  measure(`500 bouncing bodies${suffix}`, physicsGame(0, checkpointEvery));
  measure(`500 bodies in a pile${suffix}`, physicsGame(900, checkpointEvery));
}
