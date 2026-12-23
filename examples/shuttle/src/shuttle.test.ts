import { expect, test } from "bun:test";
import { AnimationPlayer } from "@takten/animation";
import { createTestGame } from "@takten/build/testing";
import { PATH_LOOP, PATH_PING_PONG, PathFollow, PathMarkerReached, Paths } from "@takten/path";
import {
  box,
  Collider2D,
  CharacterController2D,
  ContactBegin2D,
  ContactEnd2D,
  DrivePhase2D,
  KinematicDrive2D,
  RigidBody2D,
  Velocity2D,
} from "@takten/physics2d";
import { rapierPhysics2d } from "@takten/physics2d-rapier";
import { recordingFromBytes, ReplayPlayer, replayPlugin, type Recording } from "@takten/replay";
import { sceneEntity } from "@takten/scene/runtime";
import { addTransform, ChildOf, Transform2D } from "@takten/transform";
import { Effect } from "effect";
import { configure, inputs, shuttle } from "./main";

test("path and clip stay in step through reversal, independent draws and replay", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42 });
  let recording: Recording;
  try {
    const { app } = game;
    const { world } = app;
    const path = sceneEntity(world, "path-deck")!;
    const clip = sceneEntity(world, "clip-deck")!;
    for (let step = 0; step < 300; step++) {
      game.step();
      if (step % 3 === 0) app.frame(0);
      const a = world.get(path, KinematicDrive2D);
      const b = world.get(clip, KinematicDrive2D);
      expect(a.targetX).toBeCloseTo(step > 240 ? 360 - step : step - 120, 4);
      expect(a.solvedX).toBeCloseTo(a.targetX, 4);
      expect(b.targetX).toBeCloseTo(a.targetX, 4);
      expect(b.solvedX).toBeCloseTo(a.solvedX, 4);
      expect(a.sampleStep).toBe(step);
      expect(b.solvedStep).toBe(step);
    }
    recording = recordingFromBytes(game.recording());
  } finally {
    await game.close();
  }
  const other = await createTestGame(import.meta.dir, {
    seed: recording.seed,
    record: false,
    configure: (options) => Effect.map(configure(options), (b) => b.use(replayPlugin)),
  });
  try {
    const { codeHash, contentHash } = recording;
    const replay = new ReplayPlayer(other.app, recording, {
      inputs,
      codeHash,
      contentHash,
      strictInputs: true,
    });
    try {
      expect(replay.run({ stopAtDivergence: true })).toBeNull();
      expect(replay.position).toBe(300);
    } finally {
      replay.dispose();
    }
  } finally {
    await other.close();
  }
});

test("a rotated parent turns root translation once and holding the clip contributes no motion", async () => {
  const game = await createTestGame(import.meta.dir, { record: false });
  try {
    const { app } = game;
    const { world } = app;
    const driver = sceneEntity(world, "clip-driver")!;
    const body = sceneEntity(world, "clip-deck")!;
    const parent = world.spawn();
    addTransform(world, parent, { x: 400, y: 50, rotation: Math.PI / 2 });
    world.relate(driver, ChildOf, parent);
    world.set(driver, Transform2D, { x: 10, y: 20 });
    game.step();
    const at = () => world.get(body, Transform2D);
    expect(at().x).toBeCloseTo(380, 4);
    expect(at().y).toBeCloseTo(60, 4);
    game.step();
    expect(at().y).toBeCloseTo(61, 4);
    world.set(driver, AnimationPlayer, { playing: false });
    for (let i = 0; i < 2; i++) {
      game.step();
      const hash = game.stateHash;
      app.frame(0);
      app.frame(0);
      expect(game.stateHash).toBe(hash);
      expect(world.get(body, Velocity2D)).toEqual({ vx: 0, vy: 0, angular: 0 });
      expect(at().y).toBeCloseTo(61, 4);
    }
    world.set(driver, AnimationPlayer, { playing: true });
    game.step();
    expect(at().y).toBeCloseTo(62, 4);
    expect(at().x).toBeCloseTo(380, 4);
  } finally {
    await game.close();
  }
});

for (const stopped of ["waiting", "zero speed"]) {
  test(`shortening an open loop while ${stopped} places the deck without carrying its riders`, async () => {
    const game = await createTestGame(import.meta.dir, { record: false });
    try {
      const { app } = game;
      const { world } = app;
      const driver = sceneEntity(world, "path-driver")!;
      const deck = sceneEntity(world, "path-deck")!;
      const rider = sceneEntity(world, "path-rider")!;
      const crate = sceneEntity(world, "path-crate")!;
      const rail = (length: number) =>
        app.get(Paths).replacePath("rail.path.json", {
          points: [
            { x: -170, y: -64 },
            { x: -170 + length, y: -64 },
          ],
        });
      rail(60);
      const waiting = stopped === "waiting";
      world.set(driver, PathFollow, {
        distance: 50,
        loop: PATH_LOOP,
        speed: waiting ? 60 : 0,
        waiting: waiting ? 62 : 0,
      });
      app.stepN(60);
      const x = (id: typeof deck) => world.getField(id, Transform2D, "x");
      expect(x(deck)).toBeCloseTo(-120);
      expect(world.get(rider, CharacterController2D).ground).toBe(deck);
      const passenger = x(rider);
      const cargo = x(crate);
      rail(30);
      app.step();
      expect(world.get(driver, PathFollow)).toMatchObject({
        distance: 50,
        waiting: waiting ? 1 : 0,
      });
      expect(x(deck)).toBeCloseTo(-140);
      expect(world.get(deck, Velocity2D).vx).toBe(0);
      expect(world.get(deck, KinematicDrive2D).phase).toBe(DrivePhase2D.Placing);
      app.step();
      expect(world.get(deck, KinematicDrive2D).phase).toBe(DrivePhase2D.Holding);
      expect(x(rider)).toBeCloseTo(passenger, 3);
      expect(x(crate)).toBeCloseTo(cargo, 3);
      expect(world.get(crate, Velocity2D).vx).toBeCloseTo(0, 3);
      if (!waiting) world.set(driver, PathFollow, { speed: 60 });
      app.step();
      expect(x(deck)).toBeCloseTo(-149);
      expect(world.get(deck, Velocity2D).vx).toBe(0);
      app.step();
      expect(world.get(deck, Velocity2D).vx).toBeCloseTo(60, 3);
    } finally {
      await game.close();
    }
  });
}

for (const solver of ["box2d", "rapier"]) {
  test(`${solver} restores a marker wait, reversal and open wrap with the same contacts and hashes`, async () => {
    const game = await createTestGame(import.meta.dir, {
      seed: 42,
      record: false,
      configure: solver === "rapier" ? (options) => shuttle(options, rapierPhysics2d()) : configure,
    });
    try {
      const { app } = game;
      const { world } = app;
      const driver = sceneEntity(world, "path-driver")!;
      const body = sceneEntity(world, "path-deck")!;
      const rider = sceneEntity(world, "path-rider")!;
      const paths = app.get(Paths);
      const events: string[] = [];
      app.onStepEvent(PathMarkerReached, (ev) => events.push(ev.name));
      for (const [name, event] of [
        ["begin", ContactBegin2D],
        ["end", ContactEnd2D],
      ] as const)
        app.onStepEvent(event, ({ a, b, tagA, tagB }) =>
          events.push(`${name} ${a}:${tagA} ${b}:${tagB}`),
        );
      const advance = () => {
        events.length = 0;
        app.step();
        const d = world.get(body, KinematicDrive2D);
        return {
          step: app.stepIndex,
          x: d.solvedX,
          vx: d.vx,
          phase: d.phase,
          hash: world.stateHash(),
          events: [...events],
        };
      };
      const compare = (steps: number) => {
        const snapshot = world.snapshot();
        const suffix = Array.from({ length: steps }, advance);
        world.restore(snapshot);
        expect(Array.from({ length: steps }, advance)).toEqual(suffix);
        return suffix;
      };
      world.set(driver, PathFollow, {
        path: paths.define({
          points: [-120, -119, -118, -117].map((x) => ({ x, y: -64 })),
          markers: [
            { at: 1, name: "a" },
            { at: 2, name: "b" },
            { at: 3, name: "stop", wait: 4 },
          ],
        }),
        speed: 240,
        loop: PATH_PING_PONG,
        waiting: 10,
        easeDistance: 0.25,
      });
      app.stepN(10);
      const arrival = advance();
      expect(arrival.events).toEqual(["a", "b", "stop"]);
      expect(arrival.x).toBeCloseTo(-117);
      advance();
      const wait = compare(5);
      expect(wait.slice(0, 3).map((step) => step.vx)).toEqual([0, 0, 0]);
      expect(wait[3]!.step).toBe(arrival.step + 5);
      expect(wait[3]!.vx).toBeLessThan(0);
      expect(wait[3]!.events).toContain("b");
      world.set(driver, PathFollow, {
        path: paths.define({
          points: [
            { x: -720, y: -64 },
            { x: -120, y: -64 },
          ],
        }),
        speed: 60,
        loop: PATH_LOOP,
        backwards: false,
        waiting: 12,
        distance: 600,
        easeDistance: 0,
      });
      world.set(body, KinematicDrive2D, { place: true });
      const crate = world.spawn();
      addTransform(world, crate, { x: -420, y: -64 });
      world.add(crate, RigidBody2D, { gravityScale: 0 });
      world.add(crate, Collider2D, box(10, 10));
      world.add(crate, Velocity2D);
      app.stepN(12);
      expect(world.get(rider, CharacterController2D).ground).toBe(body);
      const before = world.get(rider, Transform2D).x;
      const wrap = compare(3);
      expect(wrap[0]).toMatchObject({ phase: DrivePhase2D.Placing, vx: 0 });
      expect(wrap[0]!.x).toBeCloseTo(-719, 6);
      expect(wrap.some((step) => step.events.some((name) => name.startsWith("end ")))).toBe(true);
      expect(wrap[1]!.vx).toBeCloseTo(60);
      expect(world.get(rider, Transform2D).x).toBeCloseTo(before, 3);
      expect(world.get(rider, CharacterController2D).grounded).toBe(false);
      expect(world.get(crate, Transform2D).x).toBeCloseTo(-420);
      expect(world.get(crate, Velocity2D).vx).toBe(0);
      world.set(driver, PathFollow, {
        path: paths.define({
          closed: true,
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
            { x: 10, y: 10 },
            { x: 0, y: 10 },
          ],
        }),
        distance: 39,
        waiting: 1,
      });
      world.set(body, KinematicDrive2D, { place: true });
      advance();
      expect(advance().phase).toBe(DrivePhase2D.Following);
      expect(world.get(body, Velocity2D).vy).toBeCloseTo(-60, 3);
      world.remove(driver, PathFollow);
      expect(advance().phase).toBe(DrivePhase2D.Released);
      expect(world.get(body, Velocity2D).vy).toBe(0);
    } finally {
      await game.close();
    }
  });
}
