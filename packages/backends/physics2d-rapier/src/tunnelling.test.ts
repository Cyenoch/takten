import { expect, test } from "bun:test";
import { entitySlot, Read, type EntityId } from "@takten/ecs";
import { Collider2D, RigidBody2D, Velocity2D, addJoint, box, circle } from "@takten/physics2d";
import { Transform2D, addTransform } from "@takten/transform";

import { random } from "../../physics2d-box2d/bench/scenes";
import { caveGame, play, type CaveGame } from "../../physics2d-box2d/src/testing/caveGame";
import { newInstance } from "./testing/instances";
import { rapierCave } from "./testing/rapierCave";

const rapier = newInstance();
const backend = (imageBytes = 1_500_000, on = rapier) => rapierCave({ rapier: on, imageBytes });

function bodiesOf({ app }: CaveGame): EntityId[] {
  const bodies: EntityId[] = [];
  app.world.query(Read(RigidBody2D)).each((entity) => bodies.push(entity));
  return bodies;
}

/** Bodies without gravity, and a wall that is so far away that it is not in the simulated world at first. */
function scene(wall: number[], ...bodies: [x: number, y: number][]) {
  const game = caveGame({
    backend: backend(),
    chunks: [[wall]],
    bodies: bodies.map(([x, y]) => [x, y, 0, 0]),
    gravity: 0,
    links: false,
    loadAll: true,
  });
  const ids = bodiesOf(game);
  return {
    game,
    ids,
    slots: ids.map(entitySlot),
    transform: game.app.world.columns(Transform2D),
    velocity: game.app.world.columns(Velocity2D),
  };
}

test("a body at rest that is hit does not pass a wall that was out of its reach", () => {
  const { game, ids, slots, transform, velocity } = scene(
    [300, 320, 200, 2],
    [300, 250],
    [308.7, 258.7],
  );
  // A glancing hit of a heavy ball: nobody's own velocity points to the wall.
  ids.forEach((id, i) =>
    game.app.world.set(id, Collider2D, { ...circle(6), density: i ? 1 : 100 }),
  );
  game.app.step();
  velocity.vx[slots[0]!] = 12_000;
  for (let i = 0; i < 30; i++) {
    game.app.step();
    expect(transform.y[slots[1]!]).toBeLessThan(320);
  }
  expect(transform.y[slots[1]!]).toBeGreaterThan(300);
  expect(game.physics.counts().repeated).toBeGreaterThan(0);
});

test("a body that a joint pulls to a teleported body does not pass a wall", () => {
  const { game, ids, slots, transform } = scene([400, 250, 2, 200], [300, 250], [310, 250]);
  game.app.step();
  addJoint(game.app.world, ids[0]!, ids[1]!, { kind: 1, x: 305, y: 250 });
  game.app.step();
  transform.x[slots[1]!] = 900;
  for (let i = 0; i < 30; i++) {
    game.app.step();
    expect(transform.x[slots[0]!]).toBeLessThan(400);
  }
});

test("fast bodies of every shape stop at a thin wall, also next to a bullet", () => {
  const places = Array.from({ length: 8 }, (_, i): [number, number] => [
    100 + (i % 3) * 37,
    60 + i * 50,
  ]);
  const { game, ids, slots, transform, velocity } = scene([470, 250, 1, 250], ...places);
  for (const [i, id] of ids.entries()) {
    game.app.world.set(id, RigidBody2D, { bullet: i === 3 });
    if (i % 2 === 1) game.app.world.set(id, Collider2D, box(1, 8));
  }
  game.app.step();
  for (const [i, slot] of slots.entries()) velocity.vx[slot] = 3000 + i * 4000;
  for (let i = 0; i < 60; i++) {
    game.app.step();
    for (const slot of slots) expect(transform.x[slot]).toBeLessThan(470);
  }
});

test("steps that are repeated roll back like others, also into another instance", () => {
  const next = random(5);
  const tile = () => 16 + Math.floor(next() * 30) * 16;
  const chunks = Array.from({ length: 16 }, (_, i) => {
    const [left, top] = [(i % 4) * 512, Math.floor(i / 4) * 512];
    const boxes = Array.from({ length: 24 }, () => [
      left + tile(),
      top + tile(),
      8 * (1 + Math.floor(next() * 5)),
      8,
    ]);
    return [...boxes, [left + 256, top + 504, 256, 8]];
  });
  const bodies = Array.from({ length: 60 }, () => [
    100 + next() * 900,
    60 + next() * 900,
    next() * 200 - 100,
    0,
  ]);
  const start = (own: number[][], backwards: boolean, on = rapier) =>
    caveGame({ backend: backend(1_500_000, on), chunks, bodies: own, backwards, gravity: 400 });
  /** Teleports, kicks and removes bodies, then steps. What it does follows from the step alone. */
  const step = (game: CaveGame) => {
    const { world, stepIndex } = game.app;
    const chance = random(stepIndex * 13 + 1);
    const ids = bodiesOf(game);
    const pick = () => entitySlot(ids[Math.floor(chance() * ids.length)]!);
    if (chance() < 0.1) {
      const slot = pick();
      const transform = world.columns(Transform2D);
      transform.x[slot] = 100 + chance() * 1500;
      transform.y[slot] = 60 + chance() * 1500;
    }
    if (chance() < 0.2) world.columns(Velocity2D).vx[pick()] = (chance() - 0.5) * 60_000;
    if (chance() < 0.02 && ids.length > 30)
      world.destroyImmediate(world.entityAtSlot(pick() as never));
    play(game, 1);
  };
  const original = start(bodies, false);
  const other = start(bodies.slice(0, 20), true, newInstance());
  for (let i = 0; i < 60; i++) step(other);
  const choice = random(99);
  while (original.app.stepIndex < 800) {
    const snapshot = original.app.world.snapshot();
    const hashes = Array.from({ length: 1 + Math.floor(choice() * 70) }, () => {
      step(original);
      return original.app.world.stateHash();
    });
    other.app.world.restore(snapshot);
    const again = hashes.map(() => {
      step(other);
      return other.app.world.stateHash();
    });
    expect(again).toEqual(hashes);
  }
  // Otherwise the scene would not test it.
  expect(original.physics.counts().repeated).toBeGreaterThan(50);
  // Each repeated attempt has a world of its own, which has to be freed.
  expect(original.physics.memoryBytes()).toBeLessThan(20_000_000);
}, 30_000);

test("a step with a position that is not a number is refused, changes no component, and the next one goes on", () => {
  const { game, ids, slots, transform } = scene([400, 250, 2, 200], [300, 250], [340, 250]);
  const [a, b] = [slots[0]!, slots[1]!];
  game.app.step();
  transform.rotation[a] = 7;
  transform.x[b] = NaN;
  expect(() => game.app.step()).toThrow(`entity ${ids[1]}: Transform2D is not finite`);
  expect(transform.rotation[a]).toBe(7);
  transform.x[b] = 350;
  game.app.step();
  expect(transform.rotation[a]).toBeCloseTo(7, 3);
  expect(transform.x[b]).toBeCloseTo(350, 3);
});

test("a state that has no room in the Arena is refused without changing a component, and fewer bodies go on", () => {
  const game = caveGame({
    backend: backend(60_000),
    chunks: [[[256, 500, 256, 12]]],
    bodies: Array.from({ length: 20 }, (_, i) => [20 + i * 20, 300, 0, 0]),
    gravity: 400,
    links: false,
    loadAll: true,
  });
  const { world } = game.app;
  game.app.stepN(20);
  const [first] = bodiesOf(game);
  const more = Array.from({ length: 100 }, (_, i) => {
    const entity = world.spawn();
    addTransform(world, entity, { x: 20 + (i % 20) * 20, y: 280 - Math.floor(i / 20) * 20 });
    world.add(entity, RigidBody2D, {});
    world.add(entity, Velocity2D, {});
    world.add(entity, Collider2D, circle(6));
    return entity;
  });
  const before = world.get(first!, Transform2D).y;
  const checkpoint = world.snapshot();
  const fail = () => {
    expect(() => game.app.step()).toThrow("imageBytes");
    expect(world.get(first!, Transform2D).y).toBe(before);
    world.restore(checkpoint);
  };
  for (let i = 0; i < 20; i++) fail();
  const memory = game.physics.memoryBytes();
  for (let i = 0; i < 200; i++) fail();
  expect(game.physics.memoryBytes()).toBe(memory);
  expect(world.get(first!, Transform2D).y).toBe(before);
  for (const entity of more) world.destroyImmediate(entity);
  game.app.step();
  expect(world.get(first!, Transform2D).y).toBeGreaterThan(before);
});
