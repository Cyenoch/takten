import { expect, test } from "bun:test";
import { entitySlot, Read, SnapshotBuffer, type EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  addJoint,
  box,
  capsule,
  chain,
  circle,
  Collider2D,
  Physics2DSettings,
  polygon,
  RigidBody2D,
  segment,
  StaticGround2D,
  Velocity2D,
  physics2dPlugin,
  type StaticShape2D,
} from "@takten/physics2d";
import { Scene } from "@takten/physics2d/testing";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import { random } from "../bench/scenes";
import { backendOn } from "./backend";
import { IMPORTS } from "./native";
import { box2dCave, type Box2DCaveWorld } from "./testing/box2dCave";
import { caveGame, play, type CaveGame } from "./testing/caveGame";

const wasm = new WebAssembly.Module(
  await Bun.file(new URL("../box2d.wasm", import.meta.url)).arrayBuffer(),
);
const instantiate = () => new WebAssembly.Instance(wasm, IMPORTS);
const backend = () => box2dCave({ instantiate, imageBytes: 3_000_000 });

function bodiesOf({ app }: CaveGame): EntityId[] {
  const bodies: EntityId[] = [];
  app.world.query(Read(RigidBody2D)).each((entity) => bodies.push(entity));
  return bodies;
}

/** Two bodies without gravity, and a thin wall that is too far away for either to have a copy of it. */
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

/** One chunk of static ground that only the test changes. */
function level(settings?: ConstructorParameters<typeof Scene>[1]) {
  const s = new Scene(backendOn(instantiate()), settings);
  let shapes: readonly StaticShape2D[] = [];
  const chunks = s.app.get(StaticGround2D).addSource({ shapesOf: () => shapes });
  const owner = s.app.world.spawn();
  addTransform(s.app.world, owner);
  const put = (...next: readonly StaticShape2D[]) => {
    shapes = next;
    chunks.put(owner, 0, 0);
  };
  return { s, owner, put };
}

const floor: StaticShape2D = { ...box(80, 8), offsetY: 8 };

test("a body whose collider was off for a while rests on the same ground again, also after a rollback", () => {
  const off = {
    "a sensor": (s: Scene, e: EntityId) => s.app.world.set(e, Collider2D, { isSensor: true }),
    "no collider": (s: Scene, e: EntityId) => s.app.world.remove(e, Collider2D),
  };
  for (const [name, turnOff] of Object.entries(off)) {
    const run = (goBack: boolean) => {
      const { s, put } = level();
      const { world } = s.app;
      put(floor);
      const e = s.body({ x: 0, y: -8 }, box(8, 8), { gravityScale: 0 });
      s.app.stepN(3);
      turnOff(s, e);
      // Long enough for the copies of the ground to be removed.
      s.app.stepN(20);
      const snapshot = world.snapshot();
      const turnOn = () => {
        world.remove(e, Collider2D);
        world.add(e, Collider2D, box(8, 8));
        world.set(e, RigidBody2D, { gravityScale: 1 });
        s.app.stepN(60);
      };
      turnOn();
      if (goBack) {
        world.restore(snapshot);
        turnOn();
      }
      expect({ name, y: Math.round(s.at(e).y) }).toEqual({ name, y: -8 });
      return world.stateHash();
    };
    expect(run(true)).toBe(run(false));
  }
});

test("which ground is too small follows from unitsPerMeter, from the first step on and whatever the instance did before", () => {
  const edge = (length: number) =>
    chain([0, 0, 60, 0, 60 + length, 0, 120, 0, 120, 60, 0, 60], { closed: true })[0]!;
  for (const length of [0.02, 0.1, 0.3, 0.5]) {
    const { s, owner, put } = level();
    s.body({ x: 60, y: -20 }, circle(6));
    const checkpoint = s.app.world.snapshot();
    put(edge(length));
    expect(() => s.app.step()).toThrow(`static ground of entity ${owner}, chunk 0, 0, shape 0`);
    s.app.world.restore(checkpoint);
    put(edge(2));
    s.app.stepN(60);
  }

  const start = (unitsPerMeter: number) => {
    const { s, put } = level({ unitsPerMeter });
    put(segment(0, 0, 0.9, 0), floor);
    return s;
  };
  const original = start(32);
  original.body({ x: 0, y: -10 }, circle(5));
  const snapshot = original.app.world.snapshot();
  original.app.stepN(10);
  for (const before of [1, 1000]) {
    const other = start(before);
    if (before === 1) other.app.stepN(3);
    else expect(() => other.app.step()).toThrow("too small");
    other.app.world.restore(snapshot);
    other.app.stepN(10);
    expect(other.app.world.stateHash()).toBe(original.app.world.stateHash());
  }
  // A shape that was large enough for the old units.
  const { s, put } = level({ unitsPerMeter: 1 });
  put(segment(0, 0, 0.9, 0));
  s.app.step();
  s.app.world.resource(Physics2DSettings).unitsPerMeter = 1000;
  s.body({ x: 0, y: -10 }, circle(5));
  expect(() => s.app.step()).toThrow("too small");
});

test("what Box2D would refuse or take for something else is refused with its name, and the next step goes on", () => {
  const { s, put } = level();
  const { world } = s.app;
  put(floor);
  const e = s.body({ x: 0, y: -8 }, box(8, 8));
  s.app.stepN(5);
  const settings = world.resource(Physics2DSettings);
  const wrong: [name: string, set: (value: number) => void, good: number, bad: number[]][] = [
    ["Collider2D", (friction) => world.set(e, Collider2D, { friction }), 0.5, [NaN, 1e39]],
    ["friction", (friction) => world.set(e, Collider2D, { friction }), 0.5, [-0.1]],
    ["restitution", (restitution) => world.set(e, Collider2D, { restitution }), 0, [-1]],
    ["mass", (mass) => world.set(e, RigidBody2D, { mass }), 0, [NaN, -Infinity, -5, 1e39, 1e-50]],
    ["rotation", (rotation) => world.set(e, Transform2D, { rotation }), 0, [1e12]],
    ["gravityY", (y) => void (settings.gravityY = y), 980, [NaN, 1e39, -1e39]],
    ["unitsPerMeter", (units) => void (settings.unitsPerMeter = units), 100, [NaN, 0, 1e39]],
  ];
  for (const [name, set, good, bad] of wrong) {
    for (const value of bad) {
      const checkpoint = world.snapshot();
      set(value);
      let message = "";
      try {
        s.app.step();
      } catch (error) {
        message = (error as Error).message;
      }
      expect({ value, message }).toEqual({ value, message: expect.stringContaining(name) });
      if (!/gravity|units/.test(name)) expect(message).toContain(`entity ${e}`);
      world.restore(checkpoint);
      set(good);
      s.app.step();
    }
  }
  s.app.stepN(60);
  expect(s.at(e).y).toBeCloseTo(-8, 0);
});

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

test("no body ever leaves the area whose tiles are copied, and repeated steps roll back like others", () => {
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
    // A floor, and one tile twice.
    return [...boxes, [left + 256, top + 504, 256, 8], boxes[3]!];
  });
  const bodies = Array.from({ length: 60 }, () => [
    100 + next() * 900,
    60 + next() * 900,
    next() * 200 - 100,
    0,
  ]);
  const start = (own: number[][], backwards: boolean) =>
    caveGame({ backend: backend(), chunks, bodies: own, backwards, gravity: 400 });

  const controls = (seat: number) => (step: number) => {
    const of = random(step * 7 + seat);
    const third = () => Math.floor(of() * 3);
    return [third(), third(), +(of() < 0.08), +(of() < 0.05)] as const;
  };
  /** Teleports, pushes and removes bodies, then steps. What it does follows from the step alone. */
  const step = (game: CaveGame<Box2DCaveWorld>) => {
    const { world, stepIndex } = game.app;
    const chance = random(stepIndex * 13 + 1);
    const ids = bodiesOf(game);
    const pick = () => ids[Math.floor(chance() * ids.length)]!;
    if (chance() < 0.1) {
      const slot = entitySlot(pick());
      const transform = world.columns(Transform2D);
      transform.x[slot] = 100 + chance() * 1500;
      transform.y[slot] = 60 + chance() * 1500;
      transform.rotation[slot] = chance() * 6 - 3;
    }
    if (chance() < 0.1) {
      const slot = entitySlot(pick());
      const velocity = world.columns(Velocity2D);
      velocity.vy[slot] = -chance() * 500;
      velocity.angular[slot] = chance() * 10;
    }
    if (chance() < 0.02 && ids.length > 30) world.destroyImmediate(pick());
    play(game, 1, controls);
    expect(game.physics.counts().outside).toBe(0);
  };

  const original = start(bodies, false);
  const used = start(bodies.slice(0, 20), true);
  for (let i = 0; i < 150; i++) step(used);
  const choice = random(99);
  while (original.app.stepIndex < 1500) {
    const snapshot = original.app.world.snapshot();
    const hashes = Array.from({ length: 1 + Math.floor(choice() * 70) }, () => {
      step(original);
      return original.app.world.stateHash();
    });
    const other = choice() < 0.3 ? start([[200, 200, 0, 0]], true) : used;
    other.app.world.restore(snapshot);
    const again = hashes.map(() => {
      step(other);
      return other.app.world.stateHash();
    });
    expect(again).toEqual(hashes);
  }
  // Otherwise the scene would not test it.
  expect(original.physics.counts().repeated).toBeGreaterThan(50);
}, 30_000);

test("with chunks loaded only around bodies, kicked and teleported ones end where they do with all of them", () => {
  const next = random(8);
  const tile = () => 16 + Math.floor(next() * 30) * 16;
  const chunks = Array.from({ length: 36 }, (_, i) => {
    const [left, top] = [(i % 6) * 512, Math.floor(i / 6) * 512];
    const boxes = Array.from({ length: 20 }, () => [left + tile(), top + tile(), 8, 24]);
    return [...boxes, [left + 256, top + 504, 256, 8]];
  });
  const bodies = Array.from({ length: 12 }, () => [1300 + next() * 400, 1300 + next() * 400, 0, 0]);
  const run = (loadAll: boolean) => {
    const game = caveGame({
      backend: backend(),
      chunks,
      bodies,
      gravity: 400,
      links: false,
      loadAll,
    });
    const slots = bodiesOf(game).map(entitySlot);
    const transform = game.app.world.columns(Transform2D);
    const velocity = game.app.world.columns(Velocity2D);
    const chance = random(3);
    for (let i = 0; i < 1000; i++) {
      const slot = slots[i % slots.length]!;
      if (i % 9 === 0) {
        velocity.vx[slot] = chance() < 0.5 ? -40_000 : 40_000;
        velocity.vy[slot] = chance() * 4000 - 3000;
      } else if (i % 31 === 1) {
        transform.x[slot] = 200 + chance() * 2600;
        transform.y[slot] = 200 + chance() * 2600;
      }
      game.app.step();
    }
    return { poses: slots.map((slot) => [transform.x[slot], transform.y[slot]]), game };
  };
  const all = run(true);
  const streamed = run(false);
  expect(streamed.game.loadedChunks()).toBeLessThan(36);
  expect(streamed.game.terrainChanges()).toBeGreaterThan(50);
  expect(streamed.poses).toEqual(all.poses);
});

test("a fast body lands on the surface wherever a step left it just before", () => {
  for (const shape of [box(6, 6), polygon([-10, 6, 0, -11, 12, 8])]) {
    for (let i = 0; i < 60; i++) {
      const s = new Scene(backendOn(instantiate()));
      try {
        s.fixed({ x: 0, y: 8 }, box(60, 8));
        const e = s.body({ x: 0, y: i * 0.3 - 40, rotation: i * 0.1 }, shape, {}, { vy: 500 });
        for (let step = 0; step < 12; step++) {
          s.app.step();
          const { x, y, rotation } = s.at(e);
          for (const { depth } of s.physics.penetrations(e, x, y, rotation)) {
            expect(depth).toBeLessThan(1);
          }
        }
      } finally {
        s.dispose();
      }
    }
  }
});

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

test("a step that ten repetitions cannot save ends with an error, changes no component, and the next one goes on", () => {
  const { s, put } = level({ gravityY: 0 });
  const { world } = s.app;
  put(floor);
  const [a, b] = [0, 10].map((x) => s.body({ x, y: -50 }, circle(5)));
  addJoint(world, a!, b!, { kind: 1, x: 5, y: -50 });
  s.app.step();
  // So far out that numbers of 32 bits are too coarse for the area around the body.
  world.set(b!, Transform2D, { x: 1e9 });
  const before = [a!, b!].map((e) => ({ ...s.at(e) }));
  expect(() => s.app.step()).toThrow(/entity \d+ moved \d+ units in one step/);
  expect([a!, b!].map((e) => ({ ...s.at(e) }))).toEqual(before);
  world.set(b!, Transform2D, { x: 10 });
  s.app.stepN(10);
  expect(s.at(a!).x).toBeCloseTo(0, 0);
});

test("joints that no solver can hold end the step with an error, change no component, and the next one goes on", () => {
  const s = new Scene(backendOn(instantiate()));
  const bodies = [0, 300, 0].map((vy, i) => s.body({ x: i * 30, y: 0 }, circle(4), {}, { vy }));
  const joints = [500, -470].map((x, i) =>
    addJoint(s.app.world, bodies[i]!, bodies[i + 1]!, { kind: 1, x, y: 500 }),
  );
  let before: ReturnType<typeof s.at>[] = [];
  const checkpoint = new SnapshotBuffer();
  expect(() => {
    for (let step = 0; step < 200; step++) {
      checkpoint.capture(s.app.world);
      before = bodies.map((body) => ({ ...s.at(body) }));
      s.app.step();
    }
  }).toThrow(/entity \d+ got out of all bounds/);
  expect(bodies.map((body) => ({ ...s.at(body) }))).toEqual(before);
  s.app.world.restore(checkpoint.bytes);
  for (const joint of joints) s.app.world.destroyImmediate(joint);
  s.app.step();
  for (const body of bodies) expect(Number.isFinite(s.at(body).x)).toBe(true);
});

test("a state that has no room in the Arena is refused without changing a component, and fewer bodies go on", () => {
  const game = caveGame({
    backend: box2dCave({ instantiate, imageBytes: 35_000 }),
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
  expect(() => game.app.step()).toThrow("imageBytes");
  expect(world.get(first!, Transform2D).y).toBe(before);
  world.restore(checkpoint);
  for (const entity of more) world.destroyImmediate(entity);
  game.app.step();
  expect(world.get(first!, Transform2D).y).toBeGreaterThan(before);
});

test("a row of joints that Box2D lets spin away ends with an error, changes no component, and the game goes on without it", () => {
  const s = new Scene(backendOn(instantiate()), { unitsPerMeter: 32, gravityY: 600 });
  const { world } = s.app;
  const moving: Record<number, [vx: number, angular: number]> = { 4: [109, 3], 7: [-131, 0] };
  const bodies = Array.from({ length: 9 }, (_, i) => {
    const [vx, angular] = moving[i] ?? [0, 0];
    return s.body(
      { x: i * 20, y: 0 },
      i in moving ? capsule(5, 4) : box(7, 7),
      {},
      { vx, angular },
    );
  });
  // Plain Box2D 3.2 spins body 5 at 2e7 rad/s in step 13 of this scene as well.
  const rows = [
    [2, 1, 23, -20, 0, 0.6],
    [3, 2, 50, 2, 3, 0.1],
    [4, 2, 90, 28, 0, 0.7],
    [5, 4, 100, -26, 2, 0.6],
    [6, 4, 101, -17, 0, 0.5],
    [7, 0, 189, -12, 0, 0.9],
  ] as const;
  const joints = rows.map(([a, kind, x, y, hertz, damping]) =>
    addJoint(world, bodies[a]!, bodies[a + 1]!, {
      kind,
      x,
      y,
      endX: x + (kind === 0 ? 10 : 0),
      endY: y,
      hertz,
      damping,
    }),
  );
  const state = () => bodies.map((e) => [{ ...s.at(e) }, { ...s.velocity(e) }]);
  let before = state();
  let error = "";
  const checkpoint = new SnapshotBuffer();
  for (let step = 0; step < 600 && !error; step++) {
    checkpoint.capture(world);
    before = state();
    try {
      s.app.step();
    } catch (e) {
      error = (e as Error).message;
    }
  }
  expect(error).toContain(`entity ${bodies[5]} got out of all bounds`);
  expect(state()).toEqual(before);
  world.restore(checkpoint.bytes);
  for (const joint of joints) world.destroyImmediate(joint);
  for (const body of bodies) world.set(body, Velocity2D, { vx: 0, vy: 0, angular: 0 });
  s.app.stepN(60);
  for (const body of bodies) expect(Math.abs(s.at(body).y)).toBeLessThan(1e5);
});

test("an App full of bodies in a pile runs with the default imageBytes", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 512 })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: backendOn(instantiate()) })),
  );
  const { world } = app;
  const add = (x: number, y: number, collider: ReturnType<typeof box>) => {
    const e = world.spawn();
    addTransform(world, e, { x, y });
    world.add(e, Collider2D, collider);
    return e;
  };
  add(260, 400, box(270, 8));
  add(-18, 200, box(8, 200));
  add(538, 200, box(8, 200));
  const shapes = [box(6, 6), circle(6), capsule(3, 4)];
  for (let i = 0; world.aliveCount < world.maxEntities; i++) {
    const e = add(8 + (i % 40) * 13, 385 - Math.floor(i / 40) * 13, shapes[i % 3]!);
    world.add(e, RigidBody2D, { canSleep: false });
    world.add(e, Velocity2D);
  }
  app.stepN(120);
});
