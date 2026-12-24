import { expect, test } from "bun:test";
import { createWorld, defineRawResource, defineRuntimeResource } from "@takten/ecs";
import { createHitHistory, firstCapsuleHit, type CapsulePose, type LagCompensation } from "./index";

function actor(id: number, x = 0) {
  return {
    id,
    life: 1,
    jump: 0,
    alive: true,
    center: { x, y: 1, z: 2 },
    radius: 0.5,
    halfHeight: 1,
  };
}

function poses(history: LagCompensation, tick: number, fraction = 0) {
  const samples: CapsulePose[] = [];
  history.sample(tick, fraction, (pose) => samples.push({ ...pose, center: { ...pose.center } }));
  return samples;
}

function shape(id: number, shapeKey: number, x = 0) {
  return { ...actor(id, x), shapeKey };
}

test("reordered shapes interpolate by actor and key at one instant and resolve ties in that order", () => {
  const history = createHitHistory(2, 2);
  const a = shape(8, 2, 8);
  const b = shape(8, 9, 2);
  const c = shape(12, 2, 6);
  history.record(20, [c, b, a]);
  history.record(21, [
    { ...a, center: { x: 4, y: 3, z: 2 }, radius: 1.5, halfHeight: 0 },
    c,
    { ...b, center: { x: 7, y: 1, z: 2 }, radius: 0.5, halfHeight: 2 },
  ]);
  expect(poses(history, 20, 128)).toEqual([
    { ...a, center: { x: 6, y: 2, z: 2 }, radius: 1, halfHeight: 0.5 },
    { ...b, center: { x: 4.5, y: 1, z: 2 }, halfHeight: 1.5 },
    c,
  ]);
  const ray = {
    origin: { x: 0, y: 1, z: 2 },
    direction: { x: 1, y: 0, z: 0 },
    metres: 10,
    shooter: 1,
    coverDistance: undefined,
    eligible: () => true,
  };
  expect(firstCapsuleHit(history, { tick: 20, fraction: 128 }, ray)).toEqual({
    id: 8,
    life: 1,
    shapeKey: 9,
    distance: 4,
  });
  history.record(22, [shape(12, 0, 6), shape(8, 9, 6), shape(8, 2, 6)]);
  expect(firstCapsuleHit(history, { tick: 22, fraction: 0 }, ray)).toEqual({
    id: 8,
    life: 1,
    shapeKey: 2,
    distance: 5.5,
  });
  const filtered = firstCapsuleHit(
    history,
    { tick: 22, fraction: 0 },
    {
      ...ray,
      eligible: (pose) => pose.shapeKey !== 2,
    },
  );
  expect(filtered?.shapeKey).toBe(9);
  expect(filtered?.id).toBe(8);
});

test("exact casts match the cross sections of a stationary sphere and upright capsule", () => {
  const history = createHitHistory(1, 2);
  const sphere = { ...shape(7, 90, 3), halfHeight: 0 };
  const capsule = { ...shape(7, 10, 6), radius: 1 };
  history.record(37, [sphere, capsule]);
  const view = { tick: 37, fraction: 0 };
  // At each YZ offset, Pythagoras gives the half-chord along X.
  for (let y = -2.25; y <= 2.25; y += 0.25) {
    for (let z = -1.25; z <= 1.25; z += 0.25) {
      const sphereChordSq = 0.25 - y * y - z * z;
      const beyondAxis = Math.max(0, Math.abs(y) - 1);
      const capsuleChordSq = 1 - beyondAxis * beyondAxis - z * z;
      const hit = firstCapsuleHit(history, view, {
        origin: { x: 0, y: 1 + y, z: 2 + z },
        direction: { x: 4, y: 0, z: 0 },
        shooter: 1,
        metres: 6,
        coverDistance: undefined,
        eligible: () => true,
      });
      if (sphereChordSq >= 0) {
        expect(hit?.shapeKey).toBe(90);
        expect(hit?.distance).toBeCloseTo(3 - Math.sqrt(sphereChordSq), 12);
      } else if (capsuleChordSq >= 0) {
        expect(hit?.shapeKey).toBe(10);
        expect(hit?.distance).toBeCloseTo(6 - Math.sqrt(capsuleChordSq), 12);
      } else {
        expect(hit).toBeUndefined();
      }
    }
  }
});

test("a visitor cannot overwrite its borrowed row and a failed visit releases the history", () => {
  const history = createHitHistory(1, 2);
  const rows = [shape(3, 1), shape(3, 2)];
  history.record(1, rows);
  expect(() => history.sample(1, 0, () => poses(history, 1))).toThrow(/during a sample/);
  history.sample(1, 0, () => {
    expect(() => history.reset()).toThrow(/during a sample/);
    expect(() => history.record(2, [])).toThrow(/during a sample/);
  });
  expect(poses(history, 1)).toEqual(rows);
  expect(history.has(2)).toBe(false);
});

test("cover owns equality and every ray checks current life in network order", () => {
  for (const reverse of [false, true]) {
    const history = createHitHistory(5);
    const targets = [actor(10), actor(1, 2), actor(4, 4), actor(3, 4), actor(5, 7)];
    history.record(17, reverse ? targets.reverse() : targets);
    const live = new Map([
      [10, 1],
      [1, 2],
      [3, 1],
      [4, 1],
      [5, 1],
    ]);
    const ray = {
      origin: { x: 0, y: 1, z: 2 },
      direction: { x: 5, y: 0, z: 0 },
      shooter: 10,
      metres: 10,
      eligible: (pose: CapsulePose) => live.get(pose.id) === pose.life,
    };
    const view = { tick: 17, fraction: 0 };
    const cast = (coverDistance?: number) =>
      firstCapsuleHit(history, view, { ...ray, coverDistance });
    expect(cast(0)).toBeUndefined();
    expect(cast(3.5)).toBeUndefined();
    expect(cast(3.500000001)).toEqual({ id: 3, life: 1, distance: 3.5 });
    live.delete(3);
    expect(cast(8)?.id).toBe(4);
    live.delete(4);
    expect(cast(6.5)).toBeUndefined();
    expect(cast()?.id).toBe(5);
    expect(
      firstCapsuleHit(history, view, { ...ray, metres: 6.5, coverDistance: undefined })?.id,
    ).toBe(5);
  }
});

test("16 committed columns own their poses and reject a failed replacement atomically", () => {
  const history = createHitHistory(2);
  const moving = actor(7);
  const other = actor(9);
  for (let tick = 0; tick < 16; tick++) {
    moving.center.x = tick;
    history.record(tick, tick % 2 ? [other, moving] : [moving, other]);
  }
  moving.center.x = 99;
  expect(() => history.record(16, [moving, other, actor(11)])).toThrow(/capacity/);
  expect(() => history.record(16, [moving, moving])).toThrow(/duplicate/);
  expect(() => history.record(16, [moving, { ...other, life: 2 ** 32 }])).toThrow(/life/);
  expect(() => history.record(16, [moving, { ...other, radius: 1e42 }])).toThrow(/radius/);
  expect(poses(history, 16)).toEqual([]);
  expect(poses(history, 0)).toEqual([actor(7), other]);
  expect(poses(history, 15)).toEqual([actor(7, 15), other]);
  history.record(16, [moving]);
  expect(poses(history, 0)).toEqual([]);
  expect(poses(history, 16)).toEqual([moving]);
  history.reset();
  history.record(16, [other]);
  expect(poses(history, 16)).toEqual([other]);
  expect(poses(history, 15)).toEqual([]);
});

test("a fractional sample only joins adjacent living observations of the same identity", () => {
  const history = createHitHistory(6);
  const moving = actor(5, 2);
  history.record(25, [actor(1), actor(2), actor(3), actor(4), moving, actor(6)]);
  Object.assign(moving.center, { x: 4, y: 5, z: -2 });
  moving.radius = 1.5;
  moving.halfHeight = 0;
  history.record(26, [
    { ...actor(6), jump: 1 },
    moving,
    { ...actor(4), alive: false },
    { ...actor(3), life: 2 },
    actor(7),
  ]);
  expect(poses(history, 25, 64)).toEqual([
    { ...actor(5), center: { x: 2.5, y: 2, z: 1 }, radius: 0.75, halfHeight: 0.75 },
  ]);
  expect(poses(history, 26).map((p) => p.id)).toEqual([3, 5, 6, 7]);
  expect(poses(history, 26, 1)).toEqual([]);
  history.record(28, [moving, actor(4)]);
  expect(poses(history, 26, 255)).toEqual([]);
  expect(poses(history, 27)).toEqual([]);
  for (const fraction of [-1, 1.25, 256, NaN]) {
    expect(() => poses(history, 28, fraction)).toThrow(/fraction/);
  }
});

test("missing keys, life changes and jumps omit only the broken pairs across wrap", () => {
  const history = createHitHistory(3, 3);
  const kept = shape(1, 0xffffffff, 4);
  const lost = shape(1, 5, 1);
  const pair = [shape(2, 5), shape(2, 17), shape(3, 5), shape(3, 17)];
  for (let tick = 0; tick < 16; tick++) history.record(tick, [lost, ...pair, kept]);
  const after = [
    shape(1, 0),
    shape(1, 0xffffffff, 6),
    ...pair.map((pose) => (pose.id === 2 ? { ...pose, life: 2 } : { ...pose, jump: 1 })),
  ];
  history.record(16, after);
  expect(history.has(0)).toBe(false);
  expect(poses(history, 0, 128)).toEqual([]);
  expect(poses(history, 15, 128)).toEqual([shape(1, 0xffffffff, 5)]);
  expect(poses(history, 16)).toEqual(after);
  history.record(17, [lost, kept]);
  expect(poses(history, 16, 128)).toEqual([shape(1, 0xffffffff, 5)]);
  expect(poses(history, 17)).toEqual([lost, kept]);
});

test("a rejected column reports the actor, preserves full history and allows a corrected retry", () => {
  const history = createHitHistory(2, 2);
  const one = shape(7, 0);
  const two = shape(7, 8);
  const single = createHitHistory(1);
  expect(() => single.record(0, [shape(7, 1)])).toThrow(/actor 7.*invalid shape key/);
  single.record(0, [one]);
  expect(poses(single, 0)).toEqual([actor(7)]);
  for (let tick = 0; tick < 16; tick++) history.record(tick, [one, two]);
  const before = history.stats;
  const tryRecord =
    (...rows: CapsulePose[]) =>
    () =>
      history.record(16, [actor(1), ...rows]);
  expect(tryRecord(one, actor(7))).toThrow(/actor 7.*duplicate shape key 0/);
  expect(tryRecord(two, one, shape(7, 9))).toThrow(/actor 7.*shape capacity 2/);
  expect(tryRecord(shape(1, 2), two, one, shape(7, 9), shape(7, 10))).toThrow(
    /actor 7.*shape capacity 2/,
  );
  expect(tryRecord(one, actor(8))).toThrow(/actor 8.*actor capacity 2/);
  expect(tryRecord(one, { ...two, radius: 0 })).toThrow(/actor 7.*shape 8.*radius/);
  for (const replacement of [{ life: 2 }, { jump: 2 }, { alive: false }]) {
    expect(tryRecord(one, { ...two, ...replacement })).toThrow(/actor 7.*inconsistent/);
  }
  for (const invalid of [-1, 0.1, 2 ** 32, NaN]) {
    expect(tryRecord(shape(7, invalid))).toThrow(/actor 7.*invalid shape key/);
    expect(() => createHitHistory(1, invalid)).toThrow(/capacity/);
  }
  expect(() => createHitHistory(1, 0)).toThrow(/capacity/);
  expect(history.has(16)).toBe(false);
  expect(history.stats).toEqual(before);
  expect(poses(history, 0)).toEqual([one, two]);
  expect(poses(history, 15)).toEqual([one, two]);
  history.record(16, [two]);
  expect(poses(history, 16)).toEqual([two]);
  expect(history.stats).toMatchObject({ columns: 16, shapes: 31 });
});

test("inspection counts retained shapes and empty commits and charges key storage and scratch", () => {
  const history = createHitHistory(32, 6);
  const full = Array.from({ length: 192 }, (_, i) => shape(i % 32, Math.floor(i / 32)));
  for (let tick = 0; tick < 16; tick++) history.record(tick, full);
  expect(history.stats).toMatchObject({
    maxActors: 32,
    maxShapesPerActor: 6,
    columns: 16,
    capacity: 3072,
    shapes: 3072,
    storageBytes: 3072 * 36,
  });
  expect(history.stats.scratchBytes).toBeGreaterThanOrEqual(192 * 36);
  expect(createHitHistory(32).stats.storageBytes).toBe(16 * 1024);
  history.reset();
  history.record(15, []);
  expect(history.stats).toMatchObject({ columns: 1, shapes: 0 });
  expect(history.has(15)).toBe(true);
});

test("same-tick Arena restore rebuilds only the matching prefix with its original keys", () => {
  const keys = defineRawResource("Keys", 2);
  const cache = defineRuntimeResource("History", {
    create: () => createHitHistory(1, 2),
    onRestore: (history, world) => {
      history.reset();
      const [a, b] = world.readRawResource(keys);
      history.record(world.tick - 1, [shape(3, a!, 2)]);
      history.record(world.tick, [shape(3, a!, 4), shape(3, b!, 6)]);
    },
  });
  const world = createWorld({ maxEntities: 1, resources: [keys, cache] });
  const history = world.getResource(cache);
  world.advanceTick();
  world.advanceTick();
  world.rawResource(keys).set([3, 8]);
  const checkpoint = world.snapshot();
  world.rawResource(keys).fill(9);
  for (let tick = 0; tick <= world.tick; tick++) history.record(tick, [shape(3, 9)]);
  world.restore(checkpoint);
  expect(world.tick).toBe(2);
  expect(history.has(0)).toBe(false);
  expect(poses(history, 1, 128)).toEqual([shape(3, 3, 3)]);
  expect(poses(history, 2)).toEqual([shape(3, 3, 4), shape(3, 8, 6)]);
  expect(history.stats).toMatchObject({ columns: 2, shapes: 3 });
});
