import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { Animations, AnimationPlayer, animationPlugin, play } from "@takten/animation";
import { compileClip } from "@takten/animation/documents";
import { Assets, assetsPlugin } from "@takten/assets";
import { EditSession, parseData } from "@takten/commands";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { closestDistanceOnCurve2d, sampleCurve2d } from "@takten/math";
import { ComponentRegistry, buildScene, parseDocument } from "@takten/scene";
import {
  currentScene,
  enterScene,
  prepareScene,
  provideScenes,
  requestScene,
  sceneEntity,
  scenesPlugin,
} from "@takten/scene/runtime";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Deferred, Effect } from "effect";

import { authoring, pathKind } from "./authoring";
import {
  PATH_LOOP,
  PATH_ONCE,
  PATH_PING_PONG,
  PathEndReached,
  PathFollow,
  Paths,
  followPath,
  pathPlugin,
  type FollowOptions,
  type PathDef,
} from "./index";

/** Short and long handles next to each other, and a corner: the Bezier parameter runs very unevenly. */
const UNEVEN: PathDef = {
  points: [
    { x: 0, y: 0, out: { x: 5, y: 0 } },
    { x: 100, y: 50, in: { x: -300, y: 20 }, out: { x: 2, y: 1 } },
    { x: 130, y: 60 },
    { x: 400, y: -80, in: { x: -10, y: -200 } },
  ],
};
const LINE: PathDef = {
  points: [
    { x: 0, y: 0 },
    { x: 60, y: 0 },
  ],
};

function setup(file?: string) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(
        pathPlugin(file === undefined ? {} : { files: { fetchText: () => Effect.succeed(file) } }),
      ),
  );
  const events: string[] = [];
  app.onStepEvent(PathEndReached, (ev) =>
    events.push(`${app.stepIndex + 1}:${ev.atStart ? "start" : "end"}`),
  );
  const follow = (path: number, options: FollowOptions) => {
    const e = app.world.spawn();
    addTransform(app.world, e);
    followPath(app, e, path, options);
    return e;
  };
  return { app, events, follow, paths: app.get(Paths) };
}

test("a follower covers the same distance every step, whatever the handles", () => {
  const { app, follow, paths } = setup();
  const path = paths.define(UNEVEN);
  const e = follow(path, { speed: 60 });
  const { length } = paths.curve(path);
  // Measured on a fine polyline, independently of the arc-length table: 1/1024 of a step at a time.
  for (let step = 0; step < Math.floor(length) - 1; step++) {
    let travelled = 0;
    let { x, y } = app.world.get(e, Transform2D);
    for (let i = 1; i <= 1024; i++) {
      const s = sampleCurve2d(paths.curve(path), step + i / 1024, {
        x: 0,
        y: 0,
        tangentX: 0,
        tangentY: 0,
      });
      travelled += Math.hypot(s.x - x, s.y - y);
      ({ x, y } = s);
    }
    expect(Math.abs(travelled - 1)).toBeLessThan(0.0005);
    app.step();
    const t = app.world.get(e, Transform2D);
    expect(Math.hypot(t.x - x, t.y - y)).toBeLessThan(1e-6);
  }
});

test("the length of a circle and the closest point on it are right", () => {
  const { paths } = setup();
  // The usual four-point approximation of a circle of radius 100.
  const k = 55.22847498;
  const circle = paths.curve(
    paths.define({
      closed: true,
      points: [
        { x: 100, y: 0, in: { x: 0, y: -k }, out: { x: 0, y: k } },
        { x: 0, y: 100, in: { x: k, y: 0 }, out: { x: -k, y: 0 } },
        { x: -100, y: 0, in: { x: 0, y: k }, out: { x: 0, y: -k } },
        { x: 0, y: -100, in: { x: -k, y: 0 }, out: { x: k, y: 0 } },
      ],
    }),
  );
  expect(circle.length / (200 * Math.PI)).toBeCloseTo(1, 3);
  const d = closestDistanceOnCurve2d(circle, 30, 40);
  const s = sampleCurve2d(circle, d, { x: 0, y: 0, tangentX: 0, tangentY: 0 });
  expect(s.x).toBeCloseTo(60, 0);
  expect(s.y).toBeCloseTo(80, 0);
  expect(s.tangentX).toBeCloseTo(-0.8, 2);
  expect(s.tangentY).toBeCloseTo(0.6, 2);
});

test("once stops at the end, loop starts over, ping-pong turns round; each arrival is reported on its step", () => {
  const run = (loop: FollowOptions["loop"]) => {
    const { app, events, follow, paths } = setup();
    const e = follow(paths.define(LINE), { speed: 60, loop, offset: 5 });
    app.stepN(90);
    const { x, y, rotation } = app.world.get(e, Transform2D);
    return { events, x: Math.round(x * 1e6) / 1e6, y, turned: Math.abs(rotation) > 3 };
  };
  expect(run(PATH_ONCE)).toEqual({ events: ["60:end"], x: 60, y: 5, turned: false });
  expect(run(PATH_LOOP)).toEqual({ events: ["60:end"], x: 30, y: 5, turned: false });
  expect(run(PATH_PING_PONG)).toEqual({ events: ["60:end"], x: 30, y: 5, turned: true });

  const { app, events, follow, paths } = setup();
  follow(paths.define(LINE), { speed: -60, loop: PATH_PING_PONG, distance: 30 });
  app.stepN(150);
  expect(events).toEqual(["30:start", "90:end", "150:start"]);
});

test("restoring a snapshot taken on the way back replays to the same state and events", () => {
  const { app, events, follow, paths } = setup();
  const path = paths.define(UNEVEN);
  const e = follow(path, { speed: 400, loop: PATH_PING_PONG, offset: -8 });
  while (!app.world.getField(e, PathFollow, "backwards")) app.step();
  app.stepN(10);
  const snapshot = app.world.snapshot();

  const play = () => {
    events.length = 0;
    app.stepN(400);
    return { hash: app.world.stateHash(), events: [...events] };
  };
  const first = play();
  expect(first.events.length).toBeGreaterThan(1);
  app.world.restore(snapshot);
  expect(play()).toEqual(first);
});

test("a scene whose path has not loaded is not entered: the old scene stays, and the switch works afterwards", async () => {
  await runTest(
    Effect.gen(function* () {
      const file = yield* Deferred.make<string>();
      const app = buildTestApp(
        createApp({ seed: 7, rollback: true })
          .use(scenesPlugin)
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(pathPlugin({ files: { fetchText: () => Deferred.await(file) } })),
      );
      const { world } = app;
      const registry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
        transformAuthoring,
        authoring,
      );
      const scene = (name: string, entities: object) =>
        parseDocument(JSON.stringify({ entities }), name, registry);
      const documents = new Map([
        ["hall.scene", scene("hall.scene", { door: { Transform2D: { x: 5 } } })],
        [
          "cave.scene",
          scene("cave.scene", {
            bat: { Transform2D: {}, PathFollow: { path: "patrol.path.json", speed: 60 } },
          }),
        ],
      ]);
      const scenes = [...documents.keys()].map((name) => buildScene(name, { documents, registry }));
      provideScenes(app, scenes, { resolveAsset: app.get(Assets).byPath });
      enterScene(world, "hall.scene");
      app.step();
      const door = sceneEntity(world, "door") as EntityId;

      requestScene(world, "cave.scene");
      const before = world.stateHash();
      expect(() => app.step()).toThrow(
        /cannot switch to cave\.scene without "patrol\.path\.json" \(it is still loading\)/,
      );
      expect(world.stateHash()).toBe(before);
      expect(currentScene(world)).toEqual({ file: "hall.scene", switches: 1 });
      expect(world.getField(door, Transform2D, "x")).toBe(5);

      yield* Deferred.succeed(file, JSON.stringify(LINE));
      yield* prepareScene(app, "cave.scene");
      app.stepN(10);
      expect(currentScene(world).file).toBe("cave.scene");
      expect(world.isAlive(door)).toBe(false);
      expect(
        world.getField(sceneEntity(world, "bat") as EntityId, Transform2D, "x"),
      ).toBeGreaterThan(5);
    }),
  );
});

test("a path file is usable once loaded, and errors name the file and the place", async () => {
  const { app, follow, paths } = setup(JSON.stringify(LINE));
  const path = paths.file("patrol.path.json");
  expect(() => follow(path, { speed: 1 })).toThrow(/"patrol.path.json" is pending/);
  // A scene with it is refused until then, and one with a path written in code is not.
  const assets = app.get(Assets);
  const missing = () => assets.missingInSteps([path, paths.define(LINE)]).map((m) => m.path);
  expect(missing()).toEqual(["patrol.path.json"]);
  await runTest(assets.whenLoaded());
  expect(missing()).toEqual([]);
  follow(path, { speed: 1 });

  expect(() =>
    paths.define({
      points: [
        { x: 1, y: 1 },
        { x: 1, y: 1 },
      ],
    }),
  ).toThrow(/points: a curve needs at least two different points/);
});

for (const order of ["animation first", "path first"]) {
  test(`a follower whose distance is animated is there in the same step (${order})`, () => {
    const registry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
      transformAuthoring,
      authoring,
    );
    const animation = animationPlugin();
    const plugins = [animation, pathPlugin()];
    if (order === "path first") plugins.reverse();
    const builder = createApp({ rollback: true, deterministic: true })
      .use(assetsPlugin)
      .use(transformPlugin);
    for (const plugin of plugins) builder.use(plugin);
    const app = buildTestApp(builder);
    const { world } = app;
    const e = world.spawn();
    addTransform(world, e);
    world.add(e, AnimationPlayer);
    followPath(app, e, app.get(Paths).define(LINE), { speed: 0, rotate: false });
    const doc = {
      length: 1,
      tracks: {
        "PathFollow.distance": { keys: { 0: 0, 1: 60 } },
        "PathFollow.offset": { keys: { 0: 0, 1: 20 } },
      },
    };
    const clip = app
      .get(Animations)
      .defineClip("ride", compileClip(doc, "ride.clip.json", { registry }));
    play(app, e, clip);

    const ride = (steps: number) =>
      Array.from({ length: steps }, () => {
        app.step();
        const { distance, offset } = world.get(e, PathFollow);
        const { x, y } = world.get(e, Transform2D);
        // One step late would be off by 1.
        expect(x).toBeCloseTo(distance, 9);
        expect(y).toBeCloseTo(offset, 9);
        return world.stateHash();
      });
    ride(20);
    const snapshot = world.snapshot();
    const first = ride(40);
    expect(world.getField(e, Transform2D, "x")).toBeGreaterThan(55);
    world.restore(snapshot);
    expect(ride(40)).toEqual(first);
  });
}

test("a path file is edited with undo, bad values are refused with their place, and the game follows the result", async () => {
  const file = "maps/patrol.path.json";
  const session = new EditSession({
    registry: new ComponentRegistry(),
    documents: new Map(),
    kinds: [pathKind],
    data: new Map([[file, parseData(pathKind, JSON.stringify(LINE), file)]]),
  });
  const set = (path: string[], value: string | number) =>
    session.run("data.set", { file, path, value }, "user:me");
  const text = () => pathKind.serialize(session.data.get(file)!);
  const before = text();
  set(["points", "1", "x"], 90);
  const moved = text();
  expect(() => set(["points", "1", "y"], "low")).toThrow(/patrol\.path\.json.*\/points\/1\/y/s);
  // Both points in one place are no curve.
  expect(() => set(["points", "1", "x"], 0)).toThrow(/at least two different points/);
  session.undo("user:me");
  expect(text()).toBe(before);
  session.redo("user:me");
  expect(text()).toBe(moved);

  const { app, follow, paths } = setup(moved);
  const path = paths.file(file);
  await runTest(app.get(Assets).whenLoaded());
  const e = follow(path, { speed: 60 });
  app.stepN(100);
  expect(app.world.getField(e, Transform2D, "x")).toBe(90);
});

test("replacePath swaps a path between steps, keeps the handle, rejects bad defs, and handles followers beyond the new length", async () => {
  const { app, events, follow, paths } = setup(JSON.stringify(LINE));
  const file = "rail.path.json";
  const handle = paths.file(file);
  await runTest(app.get(Assets).whenLoaded());

  const once = follow(handle, { speed: 60, loop: PATH_ONCE, distance: 50 });
  const loop = follow(handle, { speed: 60, loop: PATH_LOOP, distance: 50 });
  const ping = follow(handle, { speed: 60, loop: PATH_PING_PONG, distance: 50 });
  const still = follow(handle, { speed: 0, loop: PATH_ONCE, distance: 50 });

  // Invalid replacement throws and leaves the old path untouched.
  expect(() => paths.replacePath(file, { points: [{ x: 0, y: 0 }] })).toThrow(
    /"rail\.path\.json".*at least two different points/s,
  );
  expect(paths.curve(handle).length).toBe(60);

  // Replace with a shorter path (length 30) along y = 10.
  const shorter: PathDef = {
    points: [
      { x: 0, y: 10 },
      { x: 30, y: 10 },
    ],
    markers: [{ at: 1, name: "stop", wait: 5 }],
  };
  expect(paths.replacePath(file, shorter)).toBe(handle);
  expect(paths.curve(handle).length).toBe(30);
  expect(paths.places(handle)).toEqual([{ distance: 30, names: ["stop"], wait: 5 }]);

  app.step();
  // PATH_ONCE: distance 50 clamped to 30, end event reported once.
  expect(app.world.getField(once, PathFollow, "distance")).toBe(30);
  expect(app.world.getField(once, Transform2D, "x")).toBe(30);
  expect(app.world.getField(once, Transform2D, "y")).toBe(10);
  expect(events).toEqual(["1:end"]);
  // PATH_LOOP: 50 mod 30 = 20, then moves +1 to 21.
  expect(app.world.getField(loop, PathFollow, "crossedGap")).toBeTrue();
  expect(app.world.getField(loop, PathFollow, "distance")).toBeCloseTo(21, 9);
  expect(app.world.getField(loop, Transform2D, "x")).toBeCloseTo(21, 9);
  // PATH_PING_PONG: 50 in [0, 60) folds to 60 - 50 = 10 going backwards, then moves -1 to 9.
  expect(app.world.getField(ping, PathFollow, "crossedGap")).toBeFalse();
  expect(app.world.getField(ping, PathFollow, "backwards")).toBe(true);
  expect(app.world.getField(ping, PathFollow, "distance")).toBeCloseTo(9, 9);
  // speed === 0: distance stays 50, sampleCurve2d clamps position to end of new open path.
  expect(app.world.getField(still, PathFollow, "distance")).toBe(50);
  expect(app.world.getField(still, Transform2D, "x")).toBe(30);
  expect(app.world.getField(still, Transform2D, "y")).toBe(10);

  // Snapshot and rollback after replacePath remain bit-identical.
  const snapshot = app.world.snapshot();
  const play = () => {
    events.length = 0;
    app.stepN(40);
    return { hash: app.world.stateHash(), events: [...events] };
  };
  const first = play();
  app.world.restore(snapshot);
  expect(play()).toEqual(first);
});

test("replacePath makes an unsaved path usable immediately without disk access", async () => {
  const { app, follow, paths } = setup();
  const handle = paths.replacePath("unsaved/new.path.json", {
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 120 },
    ],
  });
  expect(paths.file("unsaved/new.path.json")).toBe(handle);
  await runTest(app.get(Assets).whenLoaded([handle]));
  const e = follow(handle, { speed: 60, rotate: false });
  app.stepN(30);
  expect(app.world.getField(e, Transform2D, "y")).toBeCloseTo(30, 9);
});

test("removePath hides a loaded path from readers and follower stepping until replacePath restores it", async () => {
  const { app, follow, paths } = setup(JSON.stringify(LINE));
  const file = "patrol.path.json";
  const handle = paths.file(file);
  await runTest(app.get(Assets).whenLoaded([handle]));

  const follower = follow(handle, { speed: 60, rotate: false });
  app.stepN(10);
  expect(app.world.getField(follower, Transform2D, "x")).toBeCloseTo(10, 9);
  expect(paths.tryCurve(handle)?.length).toBe(60);
  expect(paths.tryPlaces(handle)).toEqual([]);

  // Removing the path clears non-throwing reads, refuses stale curve reads, and skips follower updates cleanly.
  paths.removePath(file);
  expect(paths.isRemoved(handle)).toBe(true);
  expect(paths.tryCurve(handle)).toBeUndefined();
  expect(paths.tryPlaces(handle)).toBeUndefined();
  expect(() => paths.curve(handle)).toThrow(/"patrol\.path\.json" was removed/);
  expect(() => paths.places(handle)).toThrow(/"patrol\.path\.json" was removed/);

  app.stepN(5);
  expect(app.world.getField(follower, Transform2D, "x")).toBeCloseTo(10, 9);

  // Invalid replacement throws and keeps the path removed.
  expect(() => paths.replacePath(file, { points: [{ x: 0, y: 0 }] })).toThrow(
    /at least two different points/,
  );
  expect(paths.isRemoved(handle)).toBe(true);
  expect(paths.tryCurve(handle)).toBeUndefined();

  // Valid replacement restores reads and resumes follower stepping on the new curve.
  const restored: PathDef = {
    points: [
      { x: 0, y: 20 },
      { x: 100, y: 20 },
    ],
    markers: [{ at: 1, name: "end" }],
  };
  expect(paths.replacePath(file, restored)).toBe(handle);
  expect(paths.isRemoved(handle)).toBe(false);
  expect(paths.tryCurve(handle)?.length).toBeCloseTo(100, 9);
  const restoredPlaces = paths.tryPlaces(handle);
  expect(restoredPlaces).toHaveLength(1);
  expect(restoredPlaces![0]!.distance).toBeCloseTo(100, 9);
  expect(restoredPlaces![0]!.names).toEqual(["end"]);
  expect(restoredPlaces![0]!.wait).toBe(0);

  app.stepN(10);
  expect(app.world.getField(follower, Transform2D, "x")).toBeCloseTo(20, 9);
  expect(app.world.getField(follower, Transform2D, "y")).toBeCloseTo(20, 9);
});
