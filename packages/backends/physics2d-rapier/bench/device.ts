/** What `runtimes.ts` bundles and runs in each runtime. */
import * as glue from "@dimforge/rapier2d-deterministic/rapier_wasm2d_bg.js";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  JointKind,
  RigidBody2D,
  Velocity2D,
  Collider2D,
  addJoint,
  box,
  capsule,
  physics2dPlugin,
} from "@takten/physics2d";
import { addTransform, transformPlugin } from "@takten/transform";

import { makeCave } from "../../physics2d-box2d/bench/scenes";
import { caveGame, play } from "../../physics2d-box2d/src/testing/caveGame";
import { backendOf } from "../src/backend";
import { connect, type Rapier } from "../src/rapier";
import { rapierCave } from "../src/testing/rapierCave";

const CHECKED = [1, 60, 150, 300, 1200];
const RESTORED_AT = 150;

/** A cave with two players, digging and loading of chunks. `from`: a snapshot at `RESTORED_AT` of another instance. */
function cave(rapier: Rapier, from?: Uint8Array) {
  const { bodies, boxes } = makeCave(128);
  const game = caveGame({
    backend: rapierCave({ rapier, imageBytes: 1_000_000 }),
    chunks: boxes,
    // The instance that takes over has another history.
    bodies: from ? bodies.slice(30, 90) : bodies.slice(0, 100),
    gravity: 400,
    backwards: from !== undefined,
  });
  const { world } = game.app;
  if (from) {
    play(game, 41);
    world.restore(from);
  }
  const hashes: string[] = [];
  let snapshot: Uint8Array | undefined;
  for (const step of CHECKED) {
    if (from && step < RESTORED_AT) continue;
    while (game.app.stepIndex < step) play(game, 1);
    hashes.push(`${step}:${world.stateHash()}`);
    if (step === RESTORED_AT) snapshot = world.snapshot();
  }
  return { hashes: hashes.join(" "), snapshot };
}

/** 60 pairs of bodies, held together by every kind of joint with limits, motors and springs. */
function joints(rapier: Rapier): string {
  const app = buildTestApp(
    createApp({ seed: 1, rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: backendOf(rapier), settings: { gravityY: 980 } })),
  );
  const { world } = app;
  const floor = world.spawn();
  addTransform(world, floor, { x: 0, y: 500 });
  world.add(floor, Collider2D, box(2000, 20));
  const body = (x: number, y: number, shape: ReturnType<typeof box>) => {
    const entity = world.spawn();
    addTransform(world, entity, { x, y, rotation: x * 0.37 });
    world.add(entity, Collider2D, { ...shape, restitution: 0.3 });
    world.add(entity, RigidBody2D);
    world.add(entity, Velocity2D, { vx: x % 50 });
    return entity;
  };
  const kinds = [
    { kind: JointKind.Distance, hertz: 3, damping: 0.1 },
    { kind: JointKind.Revolute, limited: true, lower: -0.9, upper: 1.1 },
    { kind: JointKind.Revolute, motorSpeed: 6, motorMax: 1e6 },
    { kind: JointKind.Prismatic, axis: 0.6, limited: true, lower: -12, upper: 20, hertz: 2 },
    { kind: JointKind.Weld, breakForce: 5e6 },
    { kind: JointKind.Groove, axis: 1.2, hertz: 4, damping: 0.5 },
  ];
  for (let i = 0; i < 60; i++) {
    const [x, y] = [-900 + i * 30, 100 + (i % 7) * 20];
    const a = body(x, y, box(6, 3));
    const b = body(x + 10, y + 20, capsule(4, 3));
    addJoint(world, a, b, { x, y, endX: x + 10, endY: y + 20, ...kinds[i % kinds.length]! });
  }
  app.stepN(1500);
  return `joints:${world.stateHash()}`;
}

/** This module has to be evaluated once per instance. */
export function run(module: WebAssembly.Module, from?: Uint8Array) {
  const { imports, ready } = connect(glue);
  const rapier = ready(new WebAssembly.Instance(module, imports));
  const { hashes, snapshot } = cave(rapier, from);
  return { text: from ? hashes : `${hashes} ${joints(rapier)}`, snapshot };
}
