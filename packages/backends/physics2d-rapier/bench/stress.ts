/**
 * Many steps with kicks up to 5000 px/s, and a rollback of 8 steps every 101 that has to end in the same state. `busy`
 * has 120 bodies, joints, digging and loading of chunks, `quiet` 1 to 5 bodies in a cave that nobody changes, where none
 * may get into the rock. Exits with 1 on a failure.
 *
 *     bun packages/backends/physics2d-rapier/bench/stress.ts busy|quiet <seed> <steps>
 */
import { entitySlot, Read, type EntityId } from "@takten/ecs";
import { ContactBegin2D, RigidBody2D, Velocity2D } from "@takten/physics2d";
import { Transform2D } from "@takten/transform";

import { makeCave, random } from "../../physics2d-box2d/bench/scenes";
import { caveGame, play } from "../../physics2d-box2d/src/testing/caveGame";
import { newInstance } from "../src/testing/instances";
import { rapierCave } from "../src/testing/rapierCave";

const SIZE = 128;
const CELL = 16;

const [mode, seedText, stepsText] = process.argv.slice(2);
const seed = Number(seedText);
const steps = Number(stepsText);
const quiet = mode === "quiet";
const cave = makeCave(SIZE);
const next = random(seed * 31);
const first = (seed * 7) % 60;

const game = caveGame({
  backend: rapierCave({ rapier: newInstance(), imageBytes: 1_500_000 }),
  chunks: cave.boxes,
  bodies: cave.bodies.slice(first, first + (quiet ? 1 + (seed % 5) : 120)),
  gravity: 980,
  links: !quiet,
  loadAll: quiet,
});
const { app } = game;
const { world } = app;
const transform = world.columns(Transform2D);
const velocity = world.columns(Velocity2D);
const query = world.query(Read(RigidBody2D));

const solid = new Uint8Array(SIZE * SIZE);
for (const [x, y, w, h] of cave.boxes.flat()) {
  for (let row = (y! - h!) / CELL; row < (y! + h!) / CELL; row++) {
    solid.fill(1, row * SIZE + (x! - w!) / CELL, row * SIZE + (x! + w!) / CELL);
  }
}
const inRock = (x: number, y: number) =>
  solid[Math.floor(y / CELL) * SIZE + Math.floor(x / CELL)] === 1;

const run = (count: number) => (quiet ? app.stepN(count) : play(game, count));

let contacts = 0;
app.onStepEvent(ContactBegin2D, () => contacts++);
let kicks = 0;
let rollbacks = 0;

for (let step = 0; step < steps; step++) {
  const bodies: EntityId[] = [];
  query.each((entity) => bodies.push(entity));
  if (step % (quiet ? 40 : 7) === 0) {
    const slot = entitySlot(bodies[Math.floor(next() * bodies.length)]!);
    const fast = next() < 0.15;
    velocity.vx[slot] = (next() - 0.5) * (fast ? 10_000 : 600);
    velocity.vy[slot] = -next() * (fast ? 3000 : 400);
    kicks++;
  }
  if (step % 101 === 100) {
    const snapshot = world.snapshot();
    run(8);
    const hash = world.stateHash();
    world.restore(snapshot);
    run(8);
    if (world.stateHash() !== hash) throw new Error(`step ${step}: another state after a rollback`);
    world.restore(snapshot);
    rollbacks++;
  }
  run(1);
  for (const entity of bodies) {
    if (!world.isAlive(entity)) continue;
    const slot = entitySlot(entity);
    const [x, y] = [transform.x[slot]!, transform.y[slot]!];
    if (!Number.isFinite(x + y)) throw new Error(`step ${step}: entity ${entity} is nowhere`);
    if (quiet && inRock(x, y)) throw new Error(`step ${step}: entity ${entity} is in rock`);
  }
}
console.log(
  `${mode}, seed ${seed}: ${steps} steps, ${contacts} contacts begun, ${kicks} kicks, ${rollbacks} rollbacks, ${game.terrainChanges()} changes of chunks, ${game.physics.counts().repeated} repeated attempts, ${(game.physics.memoryBytes() / 1e6).toFixed(1)} MB of WASM`,
);
