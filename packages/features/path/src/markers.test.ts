import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import {
  PATH_LOOP,
  PATH_PING_PONG,
  PathEndReached,
  PathFollow,
  PathMarkerReached,
  Paths,
  followPath,
  pathPlugin,
  type FollowOptions,
  type PathDef,
  type PathMarker,
} from "./index";

/** A straight line of 100 with a point every 10. */
const line = (markers: readonly PathMarker[]): PathDef => ({
  points: Array.from({ length: 11 }, (_, i) => ({ x: i * 10, y: 0 })),
  markers,
});
/** A square with sides of 30. */
const square = (markers: readonly PathMarker[]): PathDef => ({
  closed: true,
  points: [
    { x: 0, y: 0 },
    { x: 30, y: 0 },
    { x: 30, y: 30 },
    { x: 0, y: 30 },
  ],
  markers,
});

function setup(path: PathDef, options: FollowOptions) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(pathPlugin()),
  );
  const { world } = app;
  /** `<step>:<what>` */
  const events: string[] = [];
  app.onStepEvent(PathMarkerReached, (ev) => events.push(`${app.stepIndex + 1}:${ev.name}`));
  app.onStepEvent(PathEndReached, (ev) =>
    events.push(`${app.stepIndex + 1}:${ev.atStart ? "(start)" : "(end)"}`),
  );
  const e = world.spawn();
  addTransform(world, e);
  followPath(app, e, app.get(Paths).define(path), options);
  return { app, world, e, events, x: () => world.getField(e, Transform2D, "x") };
}

test("a step that passes several markers reports each, in the order it passes them", () => {
  const markers = [
    { at: 4, name: "c" },
    { at: 2, name: "a" },
    { at: 3, name: "b" },
    { at: 3, name: "b2" },
  ];
  const there = setup(line(markers), { speed: 50 * 60 });
  there.app.stepN(3);
  expect(there.events).toEqual(["1:a", "1:b", "1:b2", "1:c", "2:(end)"]);
  const back = setup(line(markers), { speed: -50 * 60, distance: 60 });
  back.app.stepN(3);
  expect(back.events).toEqual(["1:c", "1:b", "1:b2", "1:a", "2:(start)"]);
});

test("a marker is reported once per pass, also one exactly where a step ends and one at the ends of a loop", () => {
  const ends = [
    { at: 0, name: "home" },
    { at: 10, name: "far" },
  ];
  const run = (path: PathDef, options: FollowOptions) => {
    const { app, events } = setup(path, options);
    app.stepN(48);
    return events.filter((event) => !event.includes("("));
  };
  expect(run(square([{ at: 0, name: "home" }]), { speed: 5 * 60, loop: PATH_LOOP })).toEqual([
    "24:home",
    "48:home",
  ]);
  expect(run(square([{ at: 0, name: "home" }]), { speed: -5 * 60, loop: PATH_LOOP })).toEqual([
    "24:home",
    "48:home",
  ]);
  expect(run(line(ends), { speed: 5 * 60, loop: PATH_PING_PONG })).toEqual(["20:far", "40:home"]);
  // At the end it is still there. It starts over with the next step.
  expect(run(line(ends), { speed: 5 * 60, loop: PATH_LOOP })).toEqual([
    "20:far",
    "21:home",
    "40:far",
    "41:home",
  ]);
});

test("rounding neither delays a marker nor reports it twice", () => {
  // 100 steps of 0.1 add up to a little less than 10.
  const { app, events } = setup(line([{ at: 1, name: "a" }]), { speed: 6 });
  app.stepN(110);
  expect(events).toEqual(["100:a"]);
});

test("a platform slows down to a marker, stops exactly on it, waits its steps and speeds up again", () => {
  const speed = 120;
  const easeDistance = 20;
  const { app, events, x } = setup(line([{ at: 5, name: "stop", wait: 30 }]), {
    speed,
    easeDistance,
    loop: PATH_PING_PONG,
  });
  const positions = [x()];
  for (let i = 0; i < 400; i++) {
    app.step();
    positions.push(x());
  }
  const arrival = positions.indexOf(50);
  expect(events[0]).toBe(`${arrival}:stop`);
  // 20 steps for each of the two distances of 20, and 5 steps for the 10 between them.
  expect(arrival).toBe(45);
  expect(new Set(positions.slice(arrival, arrival + 31))).toEqual(new Set([50]));
  expect(positions[arrival + 31]).toBeGreaterThan(50);
  expect(events.filter((event) => event.endsWith("stop")).length).toBeGreaterThan(2);
  expect(Math.max(...positions)).toBe(100);

  // Constant acceleration: the speed of a step never changes by more than a step's worth of it.
  const acceleration = speed ** 2 / (2 * easeDistance);
  for (let i = 2; i < positions.length; i++) {
    const [a, b, c] = positions.slice(i - 2, i + 1) as [number, number, number];
    expect(Math.abs(c - b)).toBeLessThan(speed / 60 + 1e-9);
    expect(Math.abs(c - b - (b - a))).toBeLessThan(acceleration / 60 ** 2 + 1e-9);
  }
});

test("stops closer together than the easing distance are all reached", () => {
  const stops = [2, 3, 6].map((at) => ({ at, name: `at ${at}`, wait: 5 }));
  const { app, events, x } = setup(line(stops), { speed: 90, easeDistance: 60, loop: PATH_LOOP });
  const seen = new Set<number>();
  for (let i = 0; i < 1000; i++) {
    const before = x();
    app.step();
    if (x() === before) seen.add(before);
  }
  // Only the stops: at the ends of a loop it goes on.
  expect([...seen].sort((a, b) => a - b)).toEqual([20, 30, 60]);
  const names = events.filter((event) => !event.includes("(")).map((event) => event.split(":")[1]);
  expect(names.slice(0, 4)).toEqual(["at 2", "at 3", "at 6", "at 2"]);
});

test("a loop waits at the end of an open path and then at its start", () => {
  const ends = [
    { at: 0, name: "in", wait: 3 },
    { at: 10, name: "out", wait: 2 },
  ];
  for (const easeDistance of [0, 10]) {
    const { app, events, x } = setup(line(ends), { speed: 600, loop: PATH_LOOP, easeDistance });
    while (!events.some((event) => event.endsWith("out"))) app.step();
    const positions = Array.from({ length: 7 }, () => {
      const at = x();
      app.step();
      return at;
    });
    expect(positions.slice(0, 7)).toEqual([100, 100, 100, 0, 0, 0, 0]);
    expect(x()).toBeGreaterThan(0);
  }
});

test("a snapshot taken while it waits replays to the same states and events", () => {
  const { app, world, e, events } = setup(square([{ at: 2, name: "stop", wait: 20 }]), {
    speed: 70,
    easeDistance: 12,
    loop: PATH_LOOP,
  });
  while (world.getField(e, PathFollow, "waiting") !== 11) app.step();
  const snapshot = world.snapshot();
  const play = () => {
    events.length = 0;
    const hashes = Array.from({ length: 300 }, () => {
      app.step();
      return world.stateHash();
    });
    return { hashes, events: [...events] };
  };
  const first = play();
  expect(first.events.length).toBeGreaterThan(1);
  world.restore(snapshot);
  expect(play()).toEqual(first);
});

test("a marker that has no point or no name is refused with its place", () => {
  expect(() => setup(line([{ at: 11, name: "x" }]), { speed: 1 })).toThrow(/markers\[0\]\.at/);
  expect(() => setup(line([{ at: 1, name: "" }]), { speed: 1 })).toThrow(/markers\[0\]\.name/);
});
