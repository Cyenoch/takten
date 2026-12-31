// NODE_ENV=production bun packages/backends/physics3d-rapier/bench/spatial.ts
import { loadavg } from "node:os";
import { buildApp, createApp } from "@takten/core";
import { createRng } from "@takten/math";
import {
  CharacterController3D,
  CharacterMotor3D,
  Collider3D,
  Physics3D,
  PhysicsTransition3D,
  RigidBody3D,
  createHitBuffer3D,
  driveMotor3D,
  physics3dPlugin,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, ChildOf, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { SPATIAL_RECIPE, summarizeWindow } from "../../../features/debug/src/benchmark";
import { rapierPhysics3d } from "../src/index";
import { Native } from "../src/native";

const { seed, steps, rounds, units } = SPATIAL_RECIPE;
const platform = headlessPlatform({ readFile: (path) => Bun.file(path).bytes() });
const measure = Effect.fnUntraced(function* (profile: boolean) {
  const app = yield* buildApp(
    createApp({ seed, maxEntities: 2048, deterministic: true, rollback: true })
      .use(transformPlugin)
      .use(
        physics3dPlugin({ backend: rapierPhysics3d(), motors: true, settings: { gravityY: -18 } }),
      ),
  );
  const { world, stepDt } = app;
  const physics = app.get(Physics3D);
  const system = app.systems.find((s) => s.name === "physics3d.step")!;
  function body(
    x: number,
    y: number,
    z: number,
    type: "fixed" | "dynamic" | "kinematic" = "fixed",
  ) {
    const id = world.spawn();
    addTransform3D(world, id, { x, y, z });
    world.add(id, RigidBody3D, { type });
    return id;
  }
  const random = createRng(seed);
  world.add(body(0, -0.5, 0), Collider3D, { hx: 100, hz: 100 });
  for (let row = 0; row < 40; row++) {
    const group = body(0, 1, 4 * row - 78);
    for (let col = 0; col < 40; col++) {
      const post = world.spawn();
      world.relate(post, ChildOf, group);
      world.add(post, Collider3D, {
        x: 4 * col - 78,
        hx: 0.3 + random(),
        hy: 1,
        hz: 0.3 + random(),
      });
    }
  }
  const crate = body(0, 2, -4, "dynamic");
  world.add(crate, Collider3D, { membership: 4, filter: 1 });
  const actors = Array.from({ length: units }, (_, slot) => {
    const z = 4 * slot - 62;
    world.add(body(0, 1, z), Collider3D, { sensor: true, hy: 1, hz: 1 });
    const id = body(-4, 0.836, z, "kinematic");
    world.add(id, Collider3D, {
      shape: "capsule",
      radius: 0.44,
      halfHeight: 0.38,
      membership: 2,
      filter: 1,
    });
    world.add(id, CharacterController3D, { skin: 0.016, snap: 0.12 });
    world.add(id, CharacterMotor3D, { acceleration: 42, braking: 53 });
    return {
      id,
      phase: Math.floor(random() * 30),
      generation: world.getField(id, CharacterMotor3D, "generation"),
    };
  });
  app.step();
  const transitions: string[] = [];
  app.onStepEvent(PhysicsTransition3D, (event) =>
    transitions.push(JSON.stringify([world.tick, event])),
  );
  const hit = createHitBuffer3D();
  const filter = { layers: 1 };
  const right = { x: 1, y: 0, z: 0 };
  const intent = { x: 0, z: 0 };
  const poses: number[] = [];
  const timings: number[] = [];
  if (profile) app.setProfiler(() => performance.now());
  function advance(i: number) {
    if (i === 480) physics.impulse(crate, { x: 0, y: 3, z: 0 });
    for (const actor of actors) {
      const t = (i + actor.phase) % 240;
      intent.x = t < 120 ? 6 : -6;
      intent.z = t % 120 < 60 ? 2 : -2;
      const motor = physics.staticMotor(actor.id);
      const state = motor.checkpoint();
      physics.rayFirst(state.center, right, 12, hit, filter);
      motor.advance(state, intent, stepDt);
      if (!driveMotor3D(world, actor.id, actor.generation, intent))
        throw new Error("Revoked motor");
    }
    app.step();
  }
  let checkpoint: Uint8Array | undefined;
  let eventsAtCheckpoint = 0;
  for (let i = 0; i < steps; i++) {
    if (i === steps - 10) {
      checkpoint = world.snapshot();
      eventsAtCheckpoint = transitions.length;
    }
    advance(i);
    timings.push(system.lastMs);
    for (const { id } of actors) {
      const pose = world.get(id, Transform3D);
      poses.push(pose.x, pose.y, pose.z);
    }
  }
  const work = physics.queryStats();
  const end = world.snapshot();
  const hash = world.stateHash();
  const events = transitions.slice();
  if (
    !checkpoint ||
    !events.length ||
    work.reusedSweeps !== units * steps ||
    work.jsAllocs ||
    !work.narrowTests ||
    work.wasmAllocs ||
    work.resultWrappers
  )
    throw new Error("Incomplete trace or transient query allocations");
  world.restore(checkpoint);
  transitions.length = eventsAtCheckpoint;
  for (let i = steps - 10; i < steps; i++) advance(i);
  if (
    world.stateHash() !== hash ||
    !Bun.deepEquals(world.snapshot(), end) ||
    !Bun.deepEquals(transitions, events)
  )
    throw new Error("Ten-step correction diverged");
  return { end, hash, poses, events, timing: summarizeWindow(timings), work };
});

const initial = Native.liveResources;
const run = (profile: boolean) =>
  Effect.runPromise(Effect.scoped(measure(profile)).pipe(Effect.provide(platform)));
const reference = await run(false);
const means: number[] = [];
const tails: number[] = [];
for (let round = 1; round <= rounds; round++) {
  const sample = await run(true);
  if (Native.liveResources !== initial) throw new Error("Native resources survived App closure");
  if (
    sample.hash !== reference.hash ||
    !Bun.deepEquals(sample.end, reference.end) ||
    !Bun.deepEquals(sample.poses, reference.poses) ||
    !Bun.deepEquals(sample.events, reference.events)
  )
    throw new Error("Profiling changed the trace in round " + round);
  means.push(sample.timing.mean);
  tails.push(sample.timing.p95);
  console.log(
    JSON.stringify({ round, load: loadavg()[0], timing: sample.timing, work: sample.work }),
  );
}
const mean = summarizeWindow(means).p50;
const p95 = summarizeWindow(tails).p50;
console.log(
  JSON.stringify({
    seed,
    steps,
    units,
    rounds,
    hash: reference.hash,
    events: reference.events.length,
    mean,
    p95,
  }),
);
if (mean > 0.7 || p95 > 1.1) throw new Error("Physics step exceeded its median run budget");
