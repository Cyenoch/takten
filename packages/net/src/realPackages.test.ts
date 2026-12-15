import { describe, expect, test } from "bun:test";
import { SnapshotRing } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { button, defineActions, inputPlugin, readInput } from "@takten/input";
import {
  box,
  Collider2D,
  ContactBegin2D,
  physics2dPlugin,
  RigidBody2D,
  Velocity2D,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { headlessForTests } from "@takten/platform/testing";
import { addTransform, transformPlugin } from "@takten/transform";

import {
  hostGame,
  joinGame,
  MemoryNetwork,
  type ClientSession,
  type HostSession,
  type MemoryNetworkOptions,
  type NetOptions,
} from "./index";
import { arenaMachine } from "./arena.test-support";
import { runScopedSync } from "./testing";

describe("presentation of a corrected step", () => {
  test("an impact is shown once, and one that only exists after the correction is shown too", () => {
    let pushed = false;
    const app = buildTestApp(
      createApp({ deterministic: true, rollback: true })
        .use(transformPlugin)
        .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 980 } })),
    );
    const { world } = app;
    const solid = (x: number, y: number, w: number, h: number) => {
      const eid = world.spawn();
      addTransform(world, eid, { x, y });
      world.add(eid, Collider2D, box(w, h));
      return eid;
    };
    const floor = solid(0, 100, 400, 10);
    const crate = solid(0, 60, 10, 10);
    const ball = solid(200, 0, 10, 10);
    const wall = solid(240, 0, 10, 40);
    for (const eid of [crate, ball]) {
      world.add(eid, RigidBody2D, { gravityScale: eid === crate ? 1 : 0 });
      world.add(eid, Velocity2D);
    }

    const pair = (a: number, b: number) => [a, b].sort((x, y) => x - y).join(" ");
    const shown: string[] = [];
    app.onceEvent(
      ContactBegin2D,
      (ev) => pair(ev.bodyA, ev.bodyB),
      (ev) => shown.push(pair(ev.bodyA, ev.bodyB)),
    );
    let emitted = 0;
    app.onStepEvent(ContactBegin2D, () => emitted++);

    const ring = new SnapshotRing(world, 21);
    const run = () => {
      while (app.stepIndex < 20) {
        if (pushed && app.stepIndex === 5) world.set(ball, Velocity2D, { vx: 300 });
        ring.capture(world);
        app.step();
        app.frame(0);
      }
    };
    run();
    expect(shown).toEqual([pair(crate, floor)]);

    for (let i = 0; i < 2; i++) {
      pushed = true;
      expect(ring.restore(world, world.tick - 20)).toBe(true);
      run();
    }
    expect(shown).toEqual([pair(crate, floor), pair(ball, wall)]);
    expect(emitted).toBe(5);
  });
});

test("a key tapped while the game is frozen reaches the next step", () => {
  const actions = defineActions({ jump: button({ keys: ["Space"] }) });
  const platform = headlessForTests();
  let jumps = 0;
  const app = buildTestApp(
    createApp()
      .use(inputPlugin(actions, platform.input))
      .use({
        name: "game",
        build: (b) =>
          b.system("update", "game.jump", (a) => {
            const input = readInput(a, actions);
            return () => {
              if (input.justPressed("jump")) jumps++;
            };
          }),
      }),
  );
  app.frame(1 / 60);
  const before = app.stepIndex;
  app.time.freeze({ seconds: 0.1 });
  app.frame(1 / 60);
  platform.input.emit({ type: "keydown", code: "Space" });
  app.frame(1 / 60);
  platform.input.emit({ type: "keyup", code: "Space" });
  app.frame(1 / 60);
  expect(app.stepIndex).toBe(before);
  for (let i = 0; i < 10; i++) app.frame(1 / 60);
  expect(app.stepIndex).toBeGreaterThan(before);
  expect(jumps).toBe(1);
});

/** Two machines in the arena. Steps before `settled` can no longer be corrected. */
function playArena(conditions: MemoryNetworkOptions, net: Partial<NetOptions> = {}) {
  const network = new MemoryNetwork(conditions);
  const clock = { now: () => network.now };
  const a = arenaMachine(1, net);
  const b = arenaMachine(2, net);
  const host = runScopedSync(hostGame(a.app, { transport: network.host(), clock }));
  const client = runScopedSync(joinGame(b.app, { transport: network.join(), clock }));
  const ends: { machine: typeof a; session: HostSession | ClientSession; settled: number }[] = [
    { machine: a, session: host, settled: 0 },
    { machine: b, session: client, settled: 0 },
  ];
  let deepest = 0;
  const run = (frames: number, how: "play" | "release" | "idle" = "play") => {
    for (let i = 0; i < frames; i++) {
      for (const end of ends) {
        const { machine, session } = end;
        if (how === "play") machine.play();
        else if (how === "release") machine.releaseKeys();
        network.advance(1000 / 120);
        const before = session.stats.resimulated;
        machine.app.frame(1 / 60);
        const { predicted, resimulated } = session.stats;
        deepest = Math.max(deepest, resimulated - before);
        end.settled = machine.app.stepIndex - predicted;
      }
    }
  };
  const different = () => {
    const until = Math.min(...ends.map((end) => end.settled));
    let compared = 0;
    for (const [step, { hash }] of a.steps) {
      const other = b.steps.get(step);
      if (step > until || !other) continue;
      if (other.hash !== hash) return `step ${step}`;
      compared++;
    }
    return compared < 500 ? `only ${compared} steps compared` : undefined;
  };
  return { network, a, b, host, client, run, different, deepest: () => deepest };
}

test.each([
  {
    name: "a bad connection",
    latency: 70,
    jitter: 40,
    loss: 0.1,
    maxPrediction: 8,
    depth: 4,
    extra: 0.15,
  },
  {
    name: "corrections of many steps",
    latency: 300,
    jitter: 60,
    loss: 0.1,
    maxPrediction: 30,
    depth: 17,
    extra: 0.4,
  },
])(
  "real input, physics, tiles and audio on $name",
  ({ maxPrediction, depth, extra, ...conditions }) => {
    // One match has about 30 impacts, too few to judge the surplus by.
    const total = [
      { real: 0, heard: 0 },
      { real: 0, heard: 0 },
    ];
    for (const seed of [1, 2, 3]) {
      const { a, b, run, different, deepest } = playArena(
        { ...conditions, seed },
        { maxPrediction },
      );
      run(1800);
      run(120, "release");
      expect(different()).toBeUndefined();
      expect(deepest()).toBeGreaterThanOrEqual(depth);
      // A tile that broke in a step which ran again broke again, and its colliders went again.
      expect(a.tiles().times).toBeGreaterThan(a.tiles().broken);
      total.forEach((sum, i) => {
        const { impacts, sounds } = i === 0 ? a : b;
        const real = impacts().length;
        expect(real).toBeGreaterThan(20);
        expect(sounds()).toBeGreaterThanOrEqual(real);
        sum.real += real;
        sum.heard += sounds();
      });
    }
    // The surplus was guessed and never happened, or moved by more than the tolerance.
    for (const { real, heard } of total) expect(heard).toBeLessThanOrEqual(real * (1 + extra));
  },
  30_000,
);

test("an impact that late input moves by a step is heard once on both machines", () => {
  let movedByOne = 0;
  for (let late = 0; late < 16; late++) {
    const { a, b, run, different } = playArena({
      latency: 60,
      jitter: 30,
      loss: 0.1,
      seed: late + 1,
    });
    const idle = (frames: number) => run(frames, "idle");
    idle(90);
    // The host's player walks into the wall, which takes about 16 steps, and turns aside on the way for two steps.
    a.press("KeyA", true);
    idle(late);
    a.press("KeyW", true);
    idle(2);
    a.press("KeyW", false);
    idle(40);
    a.press("KeyA", false);
    idle(420);
    expect(different()).toBeUndefined();
    const [impact, ...others] = a.impacts();
    expect(others).toEqual([]);
    expect(b.impacts()).toEqual([impact as readonly [number, number]]);
    expect([late, a.sounds(), b.sounds()]).toEqual([late, 1, 1]);
    const step = impact?.[0] as number;
    if (b.emitted.some((guessed) => Math.abs(guessed - step) === 1)) movedByOne++;
  }
  expect(movedByOne).toBeGreaterThan(0);
}, 30_000);

test("lockstep waits for a connection that stalls, and goes on with equal states", () => {
  const { network, a, b, host, client, run, different } = playArena(
    { latency: 30, jitter: 10 },
    { mode: "lockstep" },
  );
  run(120);
  const before = a.app.stepIndex;
  const { conditions } = network;
  network.conditions = { ...conditions, loss: 1 };
  run(30);
  expect(host.stats.waitingFor).toBe(1);
  expect(client.stats.waitingFor).toBe(0);
  expect(a.app.stepIndex - before).toBeLessThan(15);
  expect(Math.abs(a.app.stepIndex - b.app.stepIndex)).toBeLessThanOrEqual(host.inputDelay);
  network.conditions = conditions;
  run(650);
  expect(a.app.stepIndex - before).toBeGreaterThan(600);
  expect(host.stats.waitingFor).toBeUndefined();
  expect(host.stats.rollbacks + client.stats.rollbacks).toBe(0);
  expect(different()).toBeUndefined();
});
