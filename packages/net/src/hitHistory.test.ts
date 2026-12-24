import { expect, test } from "bun:test";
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
