import { buildApp, createApp } from "@takten/core";
import { SnapshotRing } from "@takten/ecs";
import { blockInput, netPlugin, Net } from "@takten/net";
import {
  Collider3D,
  Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  RigidBody3D,
  physics3dPlugin,
  Physics3D,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Timeline } from "../../../net/src/timeline";
import { rapierPhysics3d } from "../src/index";
import { Native } from "../src/native";
import { Assembly } from "../src/assembly";

const count = Number(process.argv[2] ?? 100);
const entry = (step: number) => Uint8Array.of(1, step % 251);
function summarize(values: number[]) {
  values.sort((a, b) => a - b);
  return {
    p50: values[Math.floor(values.length / 2)],
    p95: values[Math.ceil(values.length * 0.95) - 1],
  };
}

const bench = Effect.gen(function* () {
  const input = blockInput({
    seats: 2,
    name: "stack",
    byteLength: 1,
    sample: (_app, step, out) => {
      out[0] = step % 251;
    },
  });
  const app = yield* buildApp(
    createApp({ maxEntities: 512, rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(physics3dPlugin({ backend: rapierPhysics3d() }))
      .use(
        netPlugin({
          mode: "rollback",
          seats: 2,
          input,
          version: "stack",
          maxPrediction: 8,
          checkpointEvery: 10,
        }),
      ),
  );
  const { world } = app;
  const physics = app.get(Physics3D);
  function body(x: number, y: number, z: number, fixed = false, ball = false) {
    const e = world.spawn();
    addTransform3D(world, e, { x, y, z });
    world.add(e, RigidBody3D, { type: fixed ? "fixed" : "dynamic", canSleep: false });
    world.add(e, Collider3D, fixed ? { hx: 12, hz: 12 } : ball ? { shape: "sphere" } : {});
    return e;
  }
  const floor = body(0, -0.5, 0, true);
  for (let i = 0; i < count; i++)
    body(((i % 5) - 2) * 1.2, 0.5 + Math.floor(i / 25) * 1.01, ((Math.floor(i / 5) % 5) - 2) * 1.2);
  const ball = body(6, 2, 0, false, true);
  const joint = world.spawn();
  world.add(joint, Joint3D, { type: "revolute", axisY: 0, axisZ: 1, ax: 6, ay: 3.5, by: 1 });
  world.relate(joint, JointBodyA3D, floor);
  world.relate(joint, JointBodyB3D, ball);
  const timeline = new Timeline(app, app.get(Net));
  const [first, late] = timeline.streams;
  const ring = new SnapshotRing(world, 40);
  const warm = () => {
    first!.push(entry(timeline.step));
    late!.push(entry(timeline.step + 1));
    timeline.advance();
  };
  for (let i = 0; i < 120; i++) warm();
  const corrections = [];
  for (let round = 0; round < 60; round++) {
    const from = timeline.step;
    for (let i = 0; i < 8; i++) {
      first!.push(entry(from + i));
      timeline.advance();
    }
    for (let i = 0; i < 8; i++) late!.push(entry(from + i + 1));
    const start = performance.now();
    const steps = timeline.reconcile();
    corrections.push(performance.now() - start);
    if (steps !== 8) throw new Error(`Expected eight corrected steps, received ${steps}`);
  }
  // Observe public stage boundaries only in the separate timing pass.
  const sync: number[] = [],
    solve: number[] = [],
    serialize: number[] = [],
    steps: number[] = [];
  const originalSync = Assembly.prototype.reconcile,
    originalSolve = Native.prototype.solve,
    originalSerialize = Native.prototype.serialize;
  Assembly.prototype.reconcile = function (...args) {
    const t = performance.now();
    originalSync.call(this, ...args);
    sync.push(performance.now() - t);
  };
  Native.prototype.solve = function () {
    const t = performance.now();
    originalSolve.call(this);
    solve.push(performance.now() - t);
  };
  Native.prototype.serialize = function () {
    const t = performance.now();
    const result = originalSerialize.call(this);
    serialize.push(performance.now() - t);
    return result;
  };
  try {
    for (let i = 0; i < 120; i++) {
      const t = performance.now();
      warm();
      steps.push(performance.now() - t);
      ring.capture(world);
    }
  } finally {
    Assembly.prototype.reconcile = originalSync;
    Native.prototype.solve = originalSolve;
    Native.prototype.serialize = originalSerialize;
  }
  return {
    count,
    ...physics.stats(),
    pairs: physics.pairs().length,
    history: ring.byteLength,
    world: world.snapshotByteLength,
    correction: summarize(corrections),
    advance: summarize(steps),
    sync: summarize(sync),
    solve: summarize(solve),
    serialize: summarize(serialize),
  };
});
const result = await Effect.runPromise(
  Effect.scoped(
    bench.pipe(Effect.provide(headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }))),
  ),
);
console.log(JSON.stringify(result));
if (count === 100 && result.history > 64_000_000)
  throw new Error(`40-slot physics history exceeds 64,000,000 bytes (received ${result.history})`);
