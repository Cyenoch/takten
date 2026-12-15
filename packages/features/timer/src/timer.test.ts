import { expect, test } from "bun:test";
import { entitySlot, type EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import { Lifetime, startTimer, Timer, TimerFired, timerPlugin } from "./index";

test("a repeating timer fires on schedule and is removed after its last firing", () => {
  const fired: number[] = [];
  const app = buildTestApp(
    createApp({ stepRate: 10 })
      .use(timerPlugin())
      .use({
        name: "probe",
        build: (b) =>
          b.system("update", "collect", (a) => () => {
            a.world.events.drain(TimerFired, (ev) => fired.push(a.stepIndex * 10 + ev.tag));
          }),
      }),
  );
  const e = app.world.spawn();
  startTimer(app, e, 0.2, { repeat: 1, tag: 7 });
  app.stepN(6);
  expect(fired).toEqual([17, 37]);
  expect(app.world.has(e, Timer)).toBe(false);
});

test("an entity with a lifetime is destroyed when it runs out", () => {
  const app = buildTestApp(createApp({ stepRate: 10 }).use(timerPlugin()));
  const e = app.world.spawn();
  app.world.add(e, Lifetime, { remaining: 0.3 });
  app.stepN(2);
  expect(app.world.isAlive(e)).toBe(true);
  app.step();
  expect(app.world.isAlive(e)).toBe(false);
});

test("restoring a snapshot taken halfway fires the same timers on the same steps", () => {
  const fired: string[] = [];
  const app = buildTestApp(
    createApp({ stepRate: 10, rollback: true, deterministic: true }).use(timerPlugin()),
  );
  const { world } = app;
  app.onStepEvent(TimerFired, (ev) => fired.push(`${world.tick}:${ev.tag}`));
  const spawn = (seconds: number, options: Parameters<typeof startTimer>[3]) => {
    const e = world.spawn();
    startTimer(app, e, seconds, options);
    return e;
  };
  spawn(0.7, { tag: 1 });
  spawn(0.3, { tag: 2, repeat: 2, interval: 0.4 });
  spawn(0.2, { tag: 3, repeat: -1 });
  const shot = spawn(0.5, { tag: 4, repeat: -1 });
  world.add(shot, Lifetime, { remaining: 0.9 });
  app.stepN(4);

  const snapshot = world.snapshot();
  const play = () => {
    fired.length = 0;
    const hashes = Array.from({ length: 12 }, () => {
      app.step();
      return world.stateHash();
    });
    return { fired: [...fired], hashes, alive: world.isAlive(shot) };
  };
  const first = play();
  for (const tag of [1, 2, 3, 4]) expect(first.fired.some((f) => f.endsWith(`:${tag}`))).toBe(true);
  expect(first.alive).toBe(false);
  world.restore(snapshot);
  expect(play()).toEqual(first);
});

/** A game at `stepRate` that writes down which entity fired in which step. */
function game(stepRate: number) {
  const fired: { step: number; entity: EntityId }[] = [];
  const app = buildTestApp(createApp({ stepRate }).use(timerPlugin()));
  app.onStepEvent(TimerFired, ({ entity }) => fired.push({ step: app.stepIndex, entity }));
  return { app, world: app.world, fired };
}

test("a repeating timer keeps its rate for ten minutes, also if the interval is no whole number of steps", () => {
  for (const [interval, times] of [
    [0.1, 6000],
    [0.11, 5454],
    [1 / 60, 36_000],
  ] as const) {
    const { app, world, fired } = game(60);
    startTimer(app, world.spawn(), interval, { repeat: -1 });
    app.stepN(600 * 60);
    expect([interval, fired.length]).toEqual([interval, times]);
    const late = fired.map(({ step }, i) => (step + 1) / 60 - (i + 1) * interval);
    expect(Math.max(...late)).toBeLessThan(1 / 60);
    expect(Math.min(...late)).toBeGreaterThan(-1e-6);
  }
});

test("an interval shorter than one step is refused instead of firing too rarely", () => {
  const { app, world } = game(60);
  const gun = world.spawn();
  const message = /interval.* 0\.005 s .*one step.* 0\.01666/;
  expect(() => startTimer(app, gun, 0.005, { repeat: -1 })).toThrow(message);
  expect(() => startTimer(app, gun, 1, { repeat: 3, interval: 0.005 })).toThrow(message);
  expect(world.has(gun, Timer)).toBe(false);
  // Once it may be as short as it likes.
  startTimer(app, gun, 0.005);

  // As a scene adds it.
  world.add(world.spawn(), Timer, { first: 1, interval: 0.005, repeat: -1 });
  expect(() => app.step()).toThrow(message);
});

test("timers due in the same step fire in the order of their slots, however entities came and went", () => {
  const { app, world, fired } = game(60);
  let seed = 5;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  const alive: EntityId[] = [];
  for (let step = 0; step < 300; step++) {
    for (let i = random(6); i > 0; i--) {
      const entity = world.spawn();
      alive.push(entity);
      startTimer(app, entity, (1 + random(5)) / 60, { repeat: -1 });
    }
    for (let i = random(5); i > 0 && alive.length > 0; i--) {
      world.destroyImmediate(alive.splice(random(alive.length), 1)[0] as EntityId);
    }
    app.step();
  }
  expect(fired.length).toBeGreaterThan(1000);
  const sorted = fired.toSorted(
    (a, b) => a.step - b.step || entitySlot(a.entity) - entitySlot(b.entity),
  );
  expect(fired).toEqual(sorted);
});

test("a timer started again counts from then on", () => {
  const { app, world, fired } = game(10);
  const entity = world.spawn();
  startTimer(app, entity, 0.3, { repeat: -1 });
  app.stepN(4);
  startTimer(app, entity, 0.5);
  app.stepN(10);
  expect(fired.map(({ step }) => step)).toEqual([2, 8]);
});
