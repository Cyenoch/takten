import { describe, expect, test } from "bun:test";
import { NULL_ENTITY, defineComponent, u32, u8, type EntityId } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import {
  Tween,
  TweenFinished,
  TweenGroup,
  TweenLooped,
  advanceTween,
  backOutWith,
  cubicBezier,
  defineTweenAction,
  easeNames,
  easings,
  invertEase,
  mixColor,
  parallel,
  pauseTween,
  restartTween,
  resumeTween,
  sequence,
  setTweenSpeed,
  smoothstep,
  tween,
  tweenAction,
  tweenCall,
  tweenFields,
  tweenPlugin,
  tweenWait,
} from "./index";

const Tint = defineComponent("TestTint", { alpha: u8(0), rgb: u32(0) });
/** Adds to the target's rotation, so every call leaves a trace in the World. */
const Nudge = defineTweenAction("nudge", (world, e, value) => {
  world.setField(e, Transform2D, "rotation", world.getField(e, Transform2D, "rotation") + value);
});
const SetY = defineTweenAction("setY", (world, e, value) =>
  world.setField(e, Transform2D, "y", value),
);

function setup() {
  const app = buildTestApp(
    createApp({ stepRate: 60, rollback: true, deterministic: true })
      .use(transformPlugin)
      .use({ name: "tint", build: (b) => void b.component(Tint) })
      .use(tweenPlugin({ targets: [Transform2D, Tint], actions: [Nudge, SetY] })),
  );
  const e = app.world.spawn();
  addTransform(app.world, e);
  const get = (field: "x" | "y" | "rotation") => () => app.world.getField(e, Transform2D, field);
  return { app, e, x: get("x"), y: get("y"), rotation: get("rotation") };
}

/** Steps and returns the tweens that finished, as `[step, tween]`. */
function run(app: App, steps: number): [number, EntityId][] {
  const done: [number, EntityId][] = [];
  // `stepIndex` counts completed steps, and the step sending the event is not completed yet.
  const off = app.onStepEvent(TweenFinished, (ev) => done.push([app.stepIndex + 1, ev.tween]));
  app.stepN(steps);
  off();
  return done;
}

describe("tween", () => {
  test("one second at 60 Hz ends on step 60 with exactly `to`, and reports it once", () => {
    const { app, e, x } = setup();
    // 100 + (0.1 - 100) is not 0.1 in floating point.
    const to = 0.1;
    const t = tween(app, e, Transform2D, "x", { from: 100, to, duration: 1, ease: "backOut" });
    expect(run(app, 59)).toEqual([]);
    expect(x()).not.toBe(to);
    expect(run(app, 30)).toEqual([[60, t]]);
    expect(x()).toBe(to);
    expect(app.world.isAlive(t)).toBe(false);
  });

  test("yoyo with repeat goes there, back and there again", () => {
    const { app, e, x } = setup();
    tween(app, e, Transform2D, "x", { from: 10, to: 20, duration: 0.5, repeat: 2, yoyo: true });
    const at: number[] = [];
    const done = [30, 30, 30].flatMap((n) => {
      const r = run(app, n);
      at.push(x());
      return r;
    });
    expect(at).toEqual([20, 10, 20]);
    expect(done.map(([step]) => step)).toEqual([90]);
  });

  test("repeat without yoyo starts over; repeat -1 never finishes", () => {
    const { app, e, x } = setup();
    tween(app, e, Transform2D, "x", { from: 0, to: 60, duration: 1, repeat: -1 });
    expect(run(app, 600)).toEqual([]);
    expect(x()).toBe(60);
    run(app, 15);
    expect(x()).toBeCloseTo(15);
  });

  test("a delayed tween starts from the value the field has when it starts moving", () => {
    const { app, e, x } = setup();
    tween(app, e, Transform2D, "x", { to: 200, duration: 1, delay: 0.5 });
    run(app, 10);
    app.world.setField(e, Transform2D, "x", 100);
    run(app, 20);
    expect(x()).toBe(100);
    run(app, 30);
    expect(x()).toBeCloseTo(150);
  });

  test("an overshooting ease on an integer field does not wrap around", () => {
    const { app, e } = setup();
    app.world.add(e, Tint, { alpha: 255 });
    tween(app, e, Tint, "alpha", { to: 0, duration: 1, ease: "backOut" });
    run(app, 40);
    expect(app.world.getField(e, Tint, "alpha")).toBe(0);
  });

  test("it is cancelled without an event when its target dies", () => {
    const { app, e } = setup();
    const t = tween(app, e, Transform2D, "x", { to: 1, duration: 1 });
    run(app, 5);
    app.world.destroyImmediate(e);
    expect(run(app, 100)).toEqual([]);
    expect(app.world.isAlive(t)).toBe(false);
  });

  describe("no tween outlives its target", () => {
    const start = (arrange: (app: App, e: EntityId, dying: EntityId) => void) => {
      const s = setup();
      const dying = s.app.world.spawn();
      addTransform(s.app.world, dying);
      arrange(s.app, s.e, dying);
      run(s.app, 3);
      const left = () => [Tween, TweenGroup].map((part) => s.app.world.query(part).count());
      return { ...s, dying, left };
    };
    const move = (app: App, e: EntityId, speed = 1) =>
      tween(app, e, Transform2D, "x", { to: 60, duration: 1, speed });

    for (const [name, arrange] of Object.entries({
      "while it is paused": (app, _, dying) => pauseTween(app.world, move(app, dying)),
      "at speed 0": (app, _, dying) => void move(app, dying, 0),
      "in a paused group": (app, _, dying) => {
        const inner = parallel(app, [move(app, dying), move(app, dying)]);
        pauseTween(app.world, sequence(app, [inner], { repeat: -1 }));
      },
      "in a paused group it owns": (app, e, dying) =>
        pauseTween(app.world, sequence(app, [move(app, e)], { owner: dying })),
    } satisfies Record<string, (app: App, e: EntityId, dying: EntityId) => void>)) {
      test(name, () => {
        const { app, dying, left } = start(arrange);
        app.world.destroyImmediate(dying);
        expect(run(app, 1)).toEqual([]);
        expect(left()).toEqual([0, 0]);
      });
    }

    test("later in a sequence, which goes on without it, also after a rollback", () => {
      const { app, dying, x, y, left } = start((app, e, dying) => {
        const up = tween(app, e, Transform2D, "y", { to: 5, duration: 0.5 });
        sequence(app, [move(app, e), move(app, dying), up]);
      });
      const snap = app.world.snapshot();
      const play = () =>
        Array.from({ length: 100 }, (_, i) => {
          if (i === 10) app.world.commands.destroy(dying);
          app.step();
          if (i === 10) expect(left()).toEqual([2, 1]);
          return app.world.stateHash();
        });
      const hashes = play();
      // 57 steps were left of the first member, and the last one takes 30: nothing waits for the one in between.
      expect([x(), y(), left()]).toEqual([60, 5, [0, 0]]);
      app.world.restore(snap);
      run(app, 20);
      app.world.restore(snap);
      expect(play()).toEqual(hashes);
    });
  });

  test("a component that was not listed as a target is rejected by name", () => {
    const { app, e } = setup();
    const Other = defineComponent("TestOther", { v: u8(0) });
    expect(() => tween(app, e, Other, "v", { to: 1, duration: 1 })).toThrow(/TestOther/);
  });
});

describe("groups", () => {
  test("a sequence plays its members back to back, each from where the last one ended", () => {
    const { app, e, x } = setup();
    const a = tween(app, e, Transform2D, "x", { to: 30, duration: 0.5 });
    const b = tween(app, e, Transform2D, "x", { to: 0, duration: 0.5 });
    const s = sequence(app, [a, b]);
    const done = run(app, 45);
    expect(x()).toBeCloseTo(15);
    done.push(...run(app, 30));
    expect(x()).toBe(0);
    expect(done).toEqual([
      [30, a],
      [60, b],
      [60, s],
    ]);
  });

  test("a parallel group inside a sequence holds the next member until its longest tween ends", () => {
    const { app, e } = setup();
    const both = parallel(app, [
      tween(app, e, Transform2D, "x", { to: 1, duration: 0.25 }),
      tween(app, e, Transform2D, "y", { to: 1, duration: 0.5 }),
    ]);
    const last = tween(app, e, Transform2D, "rotation", { to: 1, duration: 0.5 });
    const s = sequence(app, [both, last]);
    run(app, 30);
    expect(app.world.getField(e, Transform2D, "rotation")).toBe(0);
    const done = run(app, 60);
    expect(done).toContainEqual([60, last]);
    expect(done).toContainEqual([60, s]);
  });

  test("a sequence goes on when one member is cancelled", () => {
    const { app, e, x } = setup();
    const a = tween(app, e, Transform2D, "x", { to: 5, duration: 10 });
    const b = tween(app, e, Transform2D, "x", { to: 7, duration: 0.5 });
    sequence(app, [a, b]);
    run(app, 5);
    app.world.destroyImmediate(a);
    run(app, 40);
    expect(x()).toBe(7);
  });

  test("a paused sequence freezes and continues where it stopped", () => {
    const { app, e, x } = setup();
    const s = sequence(app, [
      tween(app, e, Transform2D, "x", { to: 60, duration: 1 }),
      tween(app, e, Transform2D, "x", { to: 0, duration: 1 }),
    ]);
    run(app, 30);
    pauseTween(app.world, s);
    run(app, 100);
    expect(x()).toBeCloseTo(30);
    resumeTween(app.world, s);
    run(app, 30);
    expect(x()).toBe(60);
  });
});

describe("delay and stagger", () => {
  /** Three entities with a transform, for staggered members. */
  function three(app: App): EntityId[] {
    return [0, 1, 2].map(() => {
      const e = app.world.spawn();
      addTransform(app.world, e);
      return e;
    });
  }
  const xOf = (app: App, e: EntityId) => app.world.getField(e, Transform2D, "x");

  test("a staggered parallel group starts member k after k times the stagger and ends with the last", () => {
    const { app } = setup();
    const es = three(app);
    const members = es.map((e) => tween(app, e, Transform2D, "x", { to: 60, duration: 1 }));
    const g = parallel(app, members, { stagger: 0.1 });
    run(app, 6);
    expect(es.map((e) => xOf(app, e))).toEqual([6, 0, 0]);
    run(app, 6);
    expect(es.map((e) => xOf(app, e))).toEqual([12, 6, 0]);
    const done = run(app, 100);
    expect(done).toEqual([
      [60, members[0]!],
      [66, members[1]!],
      [72, members[2]!],
      [72, g],
    ]);
  });

  test("a group's delay waits once before its first round, also when it is a staggered member", () => {
    const { app } = setup();
    const es = three(app);
    const rounds = es.map((e) =>
      sequence(app, [tween(app, e, Transform2D, "x", { by: 10, duration: 0.5 })], {
        delay: 0.5,
        repeat: 1,
      }),
    );
    const g = parallel(app, rounds, { stagger: 0.25 });
    const done = run(app, 200);
    // 30 steps of delay, two rounds of 30, then 15 more for every later member.
    expect(done.filter(([, t]) => rounds.includes(t) || t === g)).toEqual([
      [90, rounds[0]!],
      [105, rounds[1]!],
      [120, rounds[2]!],
      [120, g],
    ]);
    expect(es.map((e) => xOf(app, e))).toEqual([20, 20, 20]);
  });

  test("stagger counts in the group's time whatever the members' speed, and again every round", () => {
    const { app } = setup();
    const [a, b] = three(app) as [EntityId, EntityId];
    const slow = tween(app, a, Transform2D, "x", { by: 60, duration: 1 });
    const fast = tween(app, b, Transform2D, "x", { by: 60, duration: 1, speed: 2 });
    const g = parallel(app, [slow, fast], { stagger: 0.1, repeat: 1 });
    run(app, 6);
    expect(xOf(app, b)).toBe(0);
    const done = run(app, 200);
    expect(done).toEqual([
      [36, fast],
      [60, slow],
      [96, fast],
      [120, slow],
      [120, g],
    ]);
  });

  test("a member that leaves a staggered group does not move the later members' starts", () => {
    const { app } = setup();
    const es = three(app);
    const members = es.map((e) => tween(app, e, Transform2D, "x", { to: 60, duration: 1 }));
    parallel(app, members, { stagger: 0.5 });
    run(app, 10);
    app.world.destroyImmediate(es[0]!);
    const done = run(app, 200);
    expect(done.filter(([, t]) => members.includes(t))).toEqual([
      [90, members[1]!],
      [120, members[2]!],
    ]);
  });

  test("restoring in the middle of a stagger replays the same steps", () => {
    const { app } = setup();
    const es = three(app);
    parallel(
      app,
      es.map((e) =>
        sequence(app, [
          tween(app, e, Transform2D, "x", { to: 30, duration: 0.25, ease: "quadOut" }),
          tween(app, e, Transform2D, "y", { to: 30, duration: 0.25 }),
        ]),
      ),
      { stagger: 0.2, delay: 0.1 },
    );
    run(app, 15);
    const snap = app.world.snapshot();
    const play = () =>
      Array.from({ length: 60 }, () => {
        app.step();
        return app.world.stateHash();
      });
    const hashes = play();
    app.world.restore(snap);
    expect(play()).toEqual(hashes);
  });

  test("a negative stagger is rejected", () => {
    const { app, e } = setup();
    const t = tween(app, e, Transform2D, "x", { to: 1, duration: 1 });
    expect(() => parallel(app, [t], { stagger: -1 })).toThrow(/stagger/);
  });
});

describe("looping groups", () => {
  test("a looped sequence of relative tweens walks on, and reports rounds and its end", () => {
    const { app, e, x, y } = setup();
    const s = sequence(
      app,
      [
        tween(app, e, Transform2D, "x", { by: 10, duration: 0.5 }),
        tween(app, e, Transform2D, "y", { by: -5, duration: 0.5, delay: 0.5 }),
      ],
      { repeat: 2 },
    );
    const rounds: [number, number][] = [];
    app.onStepEvent(TweenLooped, (ev) => rounds.push([app.stepIndex + 1, ev.round]));
    const done = run(app, 400);
    expect([x(), y()]).toEqual([30, -15]);
    expect(rounds).toEqual([
      [90, 1],
      [180, 2],
    ]);
    expect(done.filter(([, t]) => t === s)).toEqual([[270, s]]);
    expect(app.world.isAlive(s)).toBe(false);
  });

  test("groups loop inside looping groups", () => {
    const { app, e, x, y } = setup();
    const inner = sequence(app, [tween(app, e, Transform2D, "x", { by: 1, duration: 0.1 })], {
      repeat: 2,
    });
    const both = parallel(app, [inner, tween(app, e, Transform2D, "y", { by: 1, duration: 0.5 })]);
    sequence(app, [both], { repeat: 1 });
    run(app, 60);
    expect(x()).toBeCloseTo(6);
    expect(y()).toBeCloseTo(2);
  });

  test("a loop of calls without any duration runs once per step instead of hanging", () => {
    const { app, e, rotation } = setup();
    sequence(app, [tweenCall(app, e, Nudge, { value: 1 })], { repeat: -1 });
    run(app, 5);
    expect(rotation()).toBe(5);
  });
});

describe("speed", () => {
  test("no time is lost between members and rounds at a fractional speed", () => {
    const { app, e, x } = setup();
    // 3 rounds of 7 steps at 0.7 of normal speed: exactly 30 steps.
    const s = sequence(
      app,
      [
        tween(app, e, Transform2D, "x", { by: 3, duration: 3 / 60 }),
        tween(app, e, Transform2D, "x", { by: 4, duration: 4 / 60 }),
      ],
      { repeat: 2, speed: 0.7 },
    );
    const at: number[] = [];
    const done: [number, EntityId][] = [];
    for (let i = 1; i <= 30; i++) {
      done.push(...run(app, 1));
      at.push(x());
    }
    at.forEach((value, i) => expect(value).toBeCloseTo(0.7 * (i + 1), 6));
    expect(done.filter(([, t]) => t === s)).toEqual([[30, s]]);
  });

  test("a fast group plays several members and rounds within one step", () => {
    const { app, e, x } = setup();
    const one = () => tween(app, e, Transform2D, "x", { by: 1, duration: 1 / 60 });
    sequence(app, [one(), one(), one()], { repeat: -1, speed: 10 });
    run(app, 3);
    expect(x()).toBeCloseTo(30);
  });

  test("speeds multiply through groups and can change while playing", () => {
    const { app, e, x } = setup();
    const t = tween(app, e, Transform2D, "x", { to: 60, duration: 1, speed: 0.5 });
    const g = parallel(app, [t], { speed: 2 });
    run(app, 10);
    expect(x()).toBeCloseTo(10);
    setTweenSpeed(app.world, g, 0);
    run(app, 10);
    expect(x()).toBeCloseTo(10);
    setTweenSpeed(app.world, g, 4);
    run(app, 10);
    expect(x()).toBeCloseTo(30);
  });
});

describe("actions", () => {
  test("a call happens in the step its place in the sequence is reached, before the next member starts", () => {
    const { app, e, x } = setup();
    sequence(app, [
      tween(app, e, Transform2D, "x", { to: 10, duration: 0.5 }),
      tweenCall(app, e, SetY, { value: 500 }),
      tweenWait(app, 0.5),
      tween(app, e, Transform2D, "y", { by: 10, duration: 0.5 }),
    ]);
    const y = () => app.world.getField(e, Transform2D, "y");
    run(app, 29);
    expect(y()).toBe(0);
    run(app, 1);
    expect([x(), y()]).toEqual([10, 500]);
    run(app, 30);
    expect(y()).toBe(500);
    run(app, 30);
    expect(y()).toBe(510);
  });

  test("a tweened action runs on every step with the eased value", () => {
    const { app, e, y, rotation } = setup();
    tweenAction(app, e, SetY, { from: 100, to: 160, duration: 1 });
    tweenAction(app, e, Nudge, { from: 1, to: 1, duration: 0.5 });
    run(app, 15);
    expect(y()).toBeCloseTo(115);
    run(app, 100);
    expect([y(), rotation()]).toEqual([160, 30]);
  });

  test("an action may destroy the timeline that runs it", () => {
    let self: EntityId | undefined;
    const Cancel = defineTweenAction("cancel", (world) => void world.destroyImmediate(self!));
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(tweenPlugin({ targets: [Transform2D], actions: [Cancel] })),
    );
    const e = app.world.spawn();
    addTransform(app.world, e);
    self = sequence(app, [
      tweenCall(app, e, Cancel),
      tween(app, e, Transform2D, "x", { to: 1, duration: 0.1 }),
    ]);
    run(app, 20);
    expect(app.world.getField(e, Transform2D, "x")).toBe(0);
    expect(app.world.isAlive(self)).toBe(false);
  });

  test("an action may cancel, pause or restart the sequence that runs it, and nothing else plays in that step", () => {
    for (const [name, act, after] of [
      [
        "cancel",
        (app: App, s: EntityId) => app.world.commands.destroy(s),
        { plays: 1, alive: false },
      ],
      ["pause", (app: App, s: EntityId) => pauseTween(app.world, s), { plays: 1, alive: true }],
      ["restart", (app: App, s: EntityId) => restartTween(app, s), { plays: 3, alive: false }],
    ] as const) {
      let plays = 0;
      let s = NULL_ENTITY;
      const halt = defineTweenAction("act", () => {
        if (++plays < 3) act(app, s);
      });
      const app = buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(tweenPlugin({ targets: [Transform2D], actions: [halt] })),
      );
      const e = app.world.spawn();
      addTransform(app.world, e);
      s = sequence(app, [
        tweenCall(app, e, halt),
        ...(name === "restart" ? [] : [tween(app, e, Transform2D, "x", { to: 60, duration: 1 })]),
      ]);
      const done = run(app, 5);
      expect({ plays, alive: app.world.isAlive(s) }).toEqual(after);
      expect(app.world.getField(e, Transform2D, "x")).toBe(0);
      expect(done.some(([, t]) => t === s)).toBe(name === "restart");
    }
  });

  test("an action may advance another timeline; the newest one still writes", () => {
    let old = NULL_ENTITY;
    const skip = defineTweenAction("skip", () => advanceTween(app, old, 0.1));
    const app: App = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(tweenPlugin({ targets: [Transform2D], actions: [skip] })),
    );
    const e = app.world.spawn();
    addTransform(app.world, e);
    old = tween(app, e, Transform2D, "y", { to: 60, duration: 1 });
    const keep = { duration: 1, overwrite: "keep" } as const;
    tween(app, e, Transform2D, "x", { from: 1000, to: 2000, ...keep });
    sequence(app, [
      tweenCall(app, e, skip),
      tween(app, e, Transform2D, "x", { from: 0, to: 60, ...keep }),
    ]);
    app.step();
    const { x, y } = app.world.get(e, Transform2D);
    expect([x, y]).toEqual([1, 7]);
  });

  test("a tween grouped by another action waits for its new group", () => {
    let move = NULL_ENTITY;
    let group = NULL_ENTITY;
    const collect = defineTweenAction("collect", (world) => {
      group = sequence(app, [move]);
      pauseTween(world, group);
    });
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(tweenPlugin({ targets: [Transform2D], actions: [collect] })),
    );
    const e = app.world.spawn();
    addTransform(app.world, e);
    move = tween(app, e, Transform2D, "x", { to: 60, duration: 1 });
    tweenCall(app, NULL_ENTITY, collect);

    app.step();
    expect(app.world.getField(e, Transform2D, "x")).toBe(0);
    resumeTween(app.world, group);
    app.step();
    expect(app.world.getField(e, Transform2D, "x")).toBe(1);
  });

  test("an unregistered action is rejected by name", () => {
    const { app, e } = setup();
    const Lost = defineTweenAction("lost", () => {});
    expect(() => tweenCall(app, e, Lost)).toThrow(/"lost"/);
  });
});

test("several fields tween together; a group ends with its owner", () => {
  const { app, e, x, y } = setup();
  tweenFields(app, e, Transform2D, { to: { x: 60, y: -60 }, duration: 1 });
  run(app, 30);
  expect([x(), y()]).toEqual([30, -30]);

  const owner = app.world.spawn();
  const g = sequence(app, [tween(app, e, Transform2D, "x", { to: 0, duration: 1 })], { owner });
  app.world.destroyImmediate(owner);
  expect(run(app, 100).some(([, t]) => t === g)).toBe(false);
  expect([x(), app.world.isAlive(g)]).toEqual([60, false]);
});

test("a colour tween mixes each byte on its own", () => {
  const { app, e } = setup();
  app.world.add(e, Tint, { rgb: 0xff0000 });
  tween(app, e, Tint, "rgb", { to: 0x0000ff, duration: 1, color: true });
  run(app, 30);
  expect(app.world.getField(e, Tint, "rgb")).toBe(0x800080);
  run(app, 30);
  expect(app.world.getField(e, Tint, "rgb")).toBe(0x0000ff);
  expect(mixColor(0xff102030, 0xff102030, 0.3)).toBe(0xff102030);
});

test("an angle turns the shorter way and ends at exactly `to`, in every round of a loop", () => {
  const { app, e, rotation } = setup();
  app.world.setField(e, Transform2D, "rotation", 3);
  const there = { to: -3, duration: 1, angle: true };
  sequence(
    app,
    [
      tween(app, e, Transform2D, "rotation", there),
      tween(app, e, Transform2D, "rotation", { ...there, to: 3 }),
    ],
    { repeat: 1 },
  );
  for (let round = 0; round < 2; round++) {
    for (const to of [-3, 3]) {
      run(app, 30);
      expect(Math.abs(rotation())).toBeCloseTo(Math.PI);
      run(app, 30);
      expect(rotation()).toBe(to);
    }
  }
});

describe("two timelines on one field", () => {
  test("a newer tween cancels the older ones, when it starts moving", () => {
    const { app, e, x, y } = setup();
    const old = tween(app, e, Transform2D, "x", { to: 60, duration: 1 });
    const other = tween(app, e, Transform2D, "y", { to: 60, duration: 1 });
    const next = tween(app, e, Transform2D, "x", { to: 0, duration: 0.5, delay: 0.5 });
    run(app, 30);
    expect(x()).toBeCloseTo(30);
    const done = run(app, 60).map(([, t]) => t);
    expect(done).toEqual([next, other]);
    expect([x(), y(), app.world.isAlive(old)]).toEqual([0, 60, false]);
  });

  test("of two started in one step, only the newer one ever writes", () => {
    const { app, e, x } = setup();
    tween(app, e, Transform2D, "x", { to: 6000, duration: 1 });
    tween(app, e, Transform2D, "x", { to: 60, duration: 1 });
    run(app, 1);
    expect(x()).toBeCloseTo(1);
  });

  test("a loop that is replaced never comes back; what else is in it plays on", () => {
    const { app, e, x, y } = setup();
    const only = sequence(app, [tween(app, e, Transform2D, "x", { by: 5, duration: 0.1 })], {
      repeat: -1,
    });
    run(app, 3);
    const both = parallel(
      app,
      [
        tween(app, e, Transform2D, "x", { by: 5, duration: 0.1 }),
        tween(app, e, Transform2D, "y", { by: 1, duration: 0.1 }),
      ],
      { repeat: -1 },
    );
    run(app, 1);
    expect(app.world.isAlive(only)).toBe(false);
    tween(app, e, Transform2D, "x", { to: 7, duration: 0.1 });
    run(app, 60);
    expect([x(), app.world.isAlive(both)]).toEqual([7, true]);
    expect(y()).toBeGreaterThan(9);
  });

  test("with `keep` the older one goes on, and only the newest writes", () => {
    const { app, e, x } = setup();
    const old = tween(app, e, Transform2D, "x", { to: 60, duration: 1 });
    tween(app, e, Transform2D, "x", { from: 500, to: 500, duration: 0.5, overwrite: "keep" });
    run(app, 30);
    expect(x()).toBe(500);
    expect(run(app, 30)).toEqual([[60, old]]);
    expect(x()).toBe(60);
  });

  test("the values do not depend on where tweens are stored, nor on a restore", () => {
    const play = (shuffled: boolean) => {
      const { app, e, x } = setup();
      // Destroying entities moves later ones to other rows and slots.
      const filler = Array.from({ length: 8 }, () => tweenWait(app, 10));
      const tweens = [
        () => tween(app, e, Transform2D, "x", { by: 100, duration: 1 }),
        () => tween(app, e, Transform2D, "x", { by: -30, duration: 1, delay: 0.1 }),
        () =>
          tween(app, e, Transform2D, "x", { by: 9, duration: 1, delay: 0.2, overwrite: "keep" }),
      ];
      for (const start of tweens) {
        start();
        if (shuffled) app.world.destroyImmediate(filler.shift()!);
      }
      if (shuffled) app.world.destroyImmediate(filler.shift()!);
      const snap = app.world.snapshot();
      const steps = () =>
        Array.from({ length: 90 }, () => (run(app, 1), { x: x(), hash: app.world.stateHash() }));
      const first = steps();
      app.world.restore(snap);
      expect(steps()).toEqual(first);
      return first.map((s) => s.x);
    };
    expect(play(true)).toEqual(play(false));
  });
});

test("restarting plays a group from its beginning; advancing skips ahead", () => {
  const { app, e, x } = setup();
  const s = sequence(app, [
    tween(app, e, Transform2D, "x", { from: 0, to: 60, duration: 1 }),
    tween(app, e, Transform2D, "x", { from: 60, to: 0, duration: 1 }),
  ]);
  run(app, 90);
  restartTween(app, s);
  run(app, 10);
  expect(x()).toBeCloseTo(10);
  advanceTween(app, s, 0.5);
  expect(x()).toBeCloseTo(40);
  advanceTween(app, s, 10);
  app.world.flush();
  expect([x(), app.world.isAlive(s)]).toEqual([0, false]);
});

test("the same steps give the same hashes and events, in a second app and after a restore", () => {
  const start = () => {
    const { app, e } = setup();
    sequence(app, [
      tween(app, e, Transform2D, "x", { to: 50, duration: 0.4, ease: "elasticOut" }),
      parallel(app, [
        tween(app, e, Transform2D, "y", { to: 9, duration: 0.7, ease: "expoInOut" }),
        tween(app, e, Transform2D, "rotation", { to: 3, duration: 0.3, repeat: 3, yoyo: true }),
      ]),
    ]);
    sequence(
      app,
      [
        tween(app, e, Transform2D, "scaleX", { by: 0.1, duration: 0.15, ease: "springOut" }),
        tweenCall(app, e, Nudge, { value: 0.5 }),
        tween(app, e, Transform2D, "scaleY", { by: 0.1, duration: 0.11, delay: 0.05 }),
      ],
      { repeat: -1, speed: 1.37 },
    );
    run(app, 20);
    return app;
  };
  const play = (app: App) =>
    Array.from({ length: 100 }, () => {
      const done = run(app, 1).map(([step, t]) => `${step}:${t}`);
      return [app.world.stateHash(), ...done].join(" ");
    });
  const app = start();
  const snap = app.world.snapshot();
  const first = play(app);
  expect(first.filter((line) => line.includes(":")).length).toBeGreaterThan(10);
  expect(play(start())).toEqual(first);
  app.world.restore(snap);
  expect(play(app)).toEqual(first);
});

test("capacity makes room for more tweens than by default", () => {
  const start = (tweens?: number) => {
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(tweenPlugin({ targets: [Transform2D], capacity: { tweens } })),
    );
    const e = app.world.spawn();
    addTransform(app.world, e);
    const keep = { duration: 1, overwrite: "keep" } as const;
    for (let i = 0; i < 2500; i++) tween(app, e, Transform2D, "x", { to: i, ...keep });
    return app;
  };
  expect(() => start()).toThrow(/Tween.*capacity/);
  expect(run(start(2500), 60)).toHaveLength(2500);
  expect(() => start(0)).toThrow(/capacity\.tweens.*0/);
});

test("every easing starts at exactly 0, ends at exactly 1 and has no jump", () => {
  for (const name of easeNames) {
    const f = easings[name];
    expect([name, f(0), f(1)]).toEqual([name, 0, 1]);
    for (let i = 0; i < 1000; i++) {
      const jump = Math.abs(f((i + 1) / 1000) - f(i / 1000));
      // Circular curves end vertically, the others are much gentler.
      if (jump > 0.05) throw new Error(`${name} jumps by ${jump} at ${i / 1000}`);
    }
  }
});

describe("easing utilities", () => {
  test("cubicBezier hits exact endpoints, validates control points, and solves overshoot and zero-slope curves", () => {
    expect(() => cubicBezier(-0.1, 0, 0.5, 1)).toThrow();
    expect(() => cubicBezier(0.2, 0, 1.1, 1)).toThrow();
    expect(() => cubicBezier(Number.NaN, 0, 0.5, 1)).toThrow();
    expect(() => cubicBezier(0.2, Number.POSITIVE_INFINITY, 0.5, 1)).toThrow();

    const linear = cubicBezier(0, 0, 1, 1);
    expect([linear(-1), linear(0), linear(1), linear(2)]).toEqual([0, 0, 1, 1]);
    expect(linear(0.25)).toBeCloseTo(0.25, 12);
    expect(linear(0.75)).toBeCloseTo(0.75, 12);

    const easeInOut = cubicBezier(0.42, 0, 0.58, 1);
    expect(easeInOut(0)).toBe(0);
    expect(easeInOut(1)).toBe(1);
    expect(easeInOut(0.5)).toBeCloseTo(0.5, 6);

    const overshoot = cubicBezier(0.34, 1.56, 0.64, 1);
    expect(overshoot(0)).toBe(0);
    expect(overshoot(1)).toBe(1);
    expect(overshoot(0.5)).toBeGreaterThan(1);

    // Asymmetric flat-x curve x(u) = u^3 must converge in u rather than stopping early on tiny x residual.
    const flatX = cubicBezier(0, 1, 0, 1);
    const expectedU = Math.cbrt(1e-13);
    const expectedY = 1 - (1 - expectedU) ** 3;
    expect(flatX(1e-13)).toBeCloseTo(expectedY, 10);
  });

  test("invertEase round-trips monotonic easing functions, clamps outside [0, 1], and validates iterations", () => {
    expect(() => invertEase(easings.linear, 0.5, Number.NaN)).toThrow();
    expect(() => invertEase(easings.linear, 0.5, Number.POSITIVE_INFINITY)).toThrow();
    expect(() => invertEase(easings.linear, 0.5, 0)).toThrow();
    expect(() => invertEase(easings.linear, 0.5, -4)).toThrow();
    expect(() => invertEase(easings.linear, 0.5, 1.5)).toThrow();
    const curves = [
      easings.quadOut,
      easings.cubicInOut,
      cubicBezier(0.25, 0.1, 0.25, 1),
      cubicBezier(0.8, 0, 0.2, 1),
    ];
    for (const fn of curves) {
      expect(invertEase(fn, -0.5)).toBe(0);
      expect(invertEase(fn, 0)).toBe(0);
      expect(invertEase(fn, 1)).toBe(1);
      expect(invertEase(fn, 1.5)).toBe(1);
      for (const y of [0.1, 0.25, 0.5, 0.85]) {
        const t = invertEase(fn, y);
        expect(fn(t)).toBeCloseTo(y, 5);
      }
    }
  });

  test("smoothstep clamps edges, evaluates Hermite curve, and handles equal edges without NaN", () => {
    expect(smoothstep(10, 20, 5)).toBe(0);
    expect(smoothstep(10, 20, 10)).toBe(0);
    expect(smoothstep(10, 20, 15)).toBe(0.5);
    expect(smoothstep(10, 20, 12.5)).toBeCloseTo(0.15625, 6);
    expect(smoothstep(10, 20, 20)).toBe(1);
    expect(smoothstep(10, 20, 25)).toBe(1);

    // Equal edges behave as a crisp step with zero NaN.
    expect(smoothstep(5, 5, 4)).toBe(0);
    expect(smoothstep(5, 5, 5)).toBe(1);
    expect(smoothstep(5, 5, 6)).toBe(1);
    expect(Number.isNaN(smoothstep(0, 0, 0))).toBe(false);

    // Descending edges interpolate cleanly from 0 at edge0 to 1 at edge1.
    expect(smoothstep(20, 10, 25)).toBe(0);
    expect(smoothstep(20, 10, 15)).toBe(0.5);
    expect(smoothstep(20, 10, 5)).toBe(1);
  });

  test("backOutWith matches easings.backOut at 1.70158 and scales overshoot", () => {
    const standard = backOutWith(1.70158);
    expect([standard(0), standard(1)]).toEqual([0, 1]);
    for (let i = 1; i < 20; i++) {
      const t = i / 20;
      expect(standard(t)).toBe(easings.backOut(t));
    }
    const strong = backOutWith(3.5);
    expect([strong(0), strong(1)]).toEqual([0, 1]);
    expect(strong(0.6)).toBeGreaterThan(standard(0.6));
    expect(strong(0.6)).toBeGreaterThan(1);
  });
});

describe("deterministic springs and custom curves/easings", () => {
  const pulseCurve = [
    { t: 0, v: 0 },
    { t: 0.5, v: 1, ease: "quadOut" },
    { t: 1, v: 0 },
  ] as const;

  const snappyEase = cubicBezier(0.2, 1.3, 0.4, 1);

  function setupCustom(maxEntities?: number) {
    const app = buildTestApp(
      createApp({ stepRate: 60, rollback: true, deterministic: true, maxEntities })
        .use(transformPlugin)
        .use({ name: "tint", build: (b) => void b.component(Tint) })
        .use(
          tweenPlugin({
            targets: [Transform2D, Tint],
            actions: [Nudge, SetY],
            easings: { snappy: snappyEase },
            curves: { pulse: pulseCurve },
          }),
        ),
    );
    const e = app.world.spawn();
    addTransform(app.world, e);
    return { app, e };
  }

  test("ECS spring tweens advance deterministically, settle automatically, and chain in sequences", () => {
    const { app, e } = setupCustom();
    const s = tween(app, e, Transform2D, "x", {
      to: 100,
      spring: { frequency: 4, damping: 0.6 },
      velocity: 25,
    });
    const next = tween(app, e, Transform2D, "y", { to: 50, duration: 0.25 });
    const seq = sequence(app, [s, next]);

    const done: [number, EntityId][] = [];
    app.onStepEvent(TweenFinished, (ev) => done.push([app.stepIndex + 1, ev.tween]));

    app.stepN(250);
    expect(app.world.getField(e, Transform2D, "x")).toBe(100);
    expect(app.world.getField(e, Transform2D, "y")).toBe(50);
    expect(app.world.isAlive(seq)).toBe(false);
    expect(done.map(([, id]) => id)).toEqual([s, next, seq]);
  });

  test("ECS custom registered easings and curves evaluate accurately including pulse end value", () => {
    const { app, e } = setupCustom();
    tween(app, e, Transform2D, "x", { from: 0, to: 100, duration: 1, ease: "snappy" });
    tween(app, e, Transform2D, "y", { from: 10, to: 110, duration: 1, curve: "pulse" });

    app.stepN(30);
    expect(app.world.getField(e, Transform2D, "x")).toBeCloseTo(100 * snappyEase(0.5), 6);
    expect(app.world.getField(e, Transform2D, "y")).toBeCloseTo(110, 6);

    app.stepN(30);
    expect(app.world.getField(e, Transform2D, "x")).toBe(100);
    // Pulse curve returns to v = 0 at t = 1, so final value stays at `from` (10) instead of popping to `to`.
    expect(app.world.getField(e, Transform2D, "y")).toBe(10);
  });

  test("ECS springs + custom curves produce bit-identical state hashes across 300 steps and rollback/restore", () => {
    const start = () => {
      const { app, e } = setupCustom();
      tween(app, e, Transform2D, "x", {
        to: 120,
        spring: { frequency: 3.5, damping: 0.55 },
        velocity: -20,
        delay: 0.1,
      });
      sequence(app, [
        tween(app, e, Transform2D, "y", { by: 40, duration: 0.5, ease: "snappy" }),
        tween(app, e, Transform2D, "rotation", { to: 2, duration: 0.5, curve: "pulse" }),
        tween(app, e, Transform2D, "scaleX", {
          to: 1.8,
          spring: { frequency: 5, damping: 0.8 },
        }),
      ]);
      app.world.add(e, Tint, { rgb: 0xff0000 });
      tween(app, e, Tint, "rgb", {
        to: 0x00ff00,
        duration: 0.5,
        color: true,
        spring: { frequency: 4, damping: 1 },
      });
      return app;
    };

    const recordHashes = (app: App) =>
      Array.from({ length: 300 }, () => {
        app.step();
        return app.world.stateHash();
      });

    const appA = start();
    appA.stepN(15);
    const snap = appA.world.snapshot();
    const hashesA = recordHashes(appA);

    const appB = start();
    appB.stepN(15);
    expect(recordHashes(appB)).toEqual(hashesA);

    appA.world.restore(snap);
    expect(recordHashes(appA)).toEqual(hashesA);
  });

  test("repeat/yoyo ECS spring splits intervals at round boundaries identically to single-stepping", () => {
    const start10Hz = () => {
      const app = buildTestApp(
        createApp({ stepRate: 10, rollback: true, deterministic: true })
          .use(transformPlugin)
          .use(tweenPlugin({ targets: [Transform2D] })),
      );
      const e = app.world.spawn();
      addTransform(app.world, e);
      const t = tween(app, e, Transform2D, "x", {
        from: 0,
        to: 1,
        duration: 0.2,
        repeat: 2,
        yoyo: true,
        spring: { frequency: 1, damping: 1 },
      });
      return { app, e, t };
    };

    const single = start10Hz();
    const singleLooped: number[] = [];
    single.app.onStepEvent(TweenLooped, (ev) => singleLooped.push(ev.round));
    single.app.stepN(3);
    const singleX = single.app.world.getField(single.e, Transform2D, "x");

    const jumped = start10Hz();
    const jumpedLooped: number[] = [];
    advanceTween(jumped.app, jumped.t, 0.3);
    jumped.app.world.events.peek(TweenLooped, (ev) => jumpedLooped.push(ev.round));
    const jumpedX = jumped.app.world.getField(jumped.e, Transform2D, "x");

    expect(jumpedX).toBeCloseTo(singleX, 12);
    expect(jumpedX).toBeGreaterThan(0.4);
    expect(jumpedLooped).toEqual([1]);
    expect(singleLooped).toEqual([1]);

    // Rollback/restore across remaining steps preserves bit-identical hashes.
    const snap = single.app.world.snapshot();
    const hashes = Array.from({ length: 10 }, () => {
      single.app.step();
      return single.app.world.stateHash();
    });
    single.app.world.restore(snap);
    expect(
      Array.from({ length: 10 }, () => {
        single.app.step();
        return single.app.world.stateHash();
      }),
    ).toEqual(hashes);
  });

  test("default capacities enforce 256/64 limits without leaking entities or partial tweenFields, and reuse freed slots", () => {
    const { app, e } = setupCustom(65535);
    for (let i = 0; i < 255; i++) {
      tween(app, e, Transform2D, "x", { to: i, duration: 0.5, overwrite: "keep" });
    }
    // Attempting a 2-field tweenFields when only 1 tween slot remains must fail atomically with zero leaks.
    const aliveBeforePartial = app.world.aliveCount;
    const hashBeforePartial = app.world.stateHash();
    expect(() => tweenFields(app, e, Transform2D, { to: { x: 10, y: 20 }, duration: 1 })).toThrow(
      /Tween.*capacity/,
    );
    expect(app.world.aliveCount).toBe(aliveBeforePartial);
    expect(app.world.query(Tween).count()).toBe(255);
    expect(app.world.query(TweenGroup).count()).toBe(0);
    expect(app.world.stateHash()).toBe(hashBeforePartial);

    // Fill the last slot, then overflow tweenWait and parallel group without leaking entities or TweenOrder.
    tween(app, e, Transform2D, "x", { to: 255, duration: 0.25, overwrite: "keep" });
    const aliveAt256 = app.world.aliveCount;
    const hashAt256 = app.world.stateHash();
    expect(() => tweenWait(app, 1)).toThrow(/Tween.*capacity/);
    expect(app.world.aliveCount).toBe(aliveAt256);
    expect(app.world.stateHash()).toBe(hashAt256);

    for (let i = 0; i < 64; i++) parallel(app, []);
    const aliveAtGroups = app.world.aliveCount;
    const hashAtGroups = app.world.stateHash();
    expect(() => parallel(app, [])).toThrow(/TweenGroup.*capacity/);
    expect(app.world.aliveCount).toBe(aliveAtGroups);
    expect(app.world.stateHash()).toBe(hashAtGroups);

    // Once the 0.25s tween finishes (15 steps), capacity is freed and a new tween succeeds.
    app.stepN(15);
    expect(app.world.query(Tween).count()).toBe(255);
    const reused = tweenWait(app, 0.5);
    expect(app.world.isAlive(reused)).toBe(true);
    expect(app.world.query(Tween).count()).toBe(256);

    app.stepN(15);
    expect(app.world.getField(e, Transform2D, "x")).toBe(254);
  });

  test("capacity preflight counts pending-destroy rows and rejects dead owner/target without altering world stateHash", () => {
    const app = buildTestApp(
      createApp({ rollback: true, deterministic: true })
        .use(transformPlugin)
        .use(
          tweenPlugin({
            targets: [Transform2D],
            actions: [Nudge],
            capacity: { tweens: 1, groups: 1 },
          }),
        ),
    );
    const wait = tweenWait(app, 1);
    app.world.commands.destroy(wait);
    // Before flush(), `wait` still occupies its sparse row in `Tween`.
    const alivePending = app.world.aliveCount;
    const hashPending = app.world.stateHash();
    expect(() => tweenWait(app, 1)).toThrow(/Tween.*capacity/);
    expect(app.world.aliveCount).toBe(alivePending);
    expect(app.world.stateHash()).toBe(hashPending);

    app.world.flush();
    expect(app.world.aliveCount).toBe(0);
    const reused = tweenWait(app, 1);
    expect(app.world.isAlive(reused)).toBe(true);

    // Dead owner on parallel/sequence and dead target on tweenCall fail before spawning or altering stateHash.
    const dead = app.world.spawn();
    app.world.destroyImmediate(dead);
    const aliveBeforeDeadOwner = app.world.aliveCount;
    const hashBeforeDeadOwner = app.world.stateHash();
    expect(() => parallel(app, [], { owner: dead })).toThrow(/not alive/);
    expect(app.world.aliveCount).toBe(aliveBeforeDeadOwner);
    expect(app.world.stateHash()).toBe(hashBeforeDeadOwner);

    expect(() => tweenCall(app, dead, Nudge, { value: 1 })).toThrow(/not alive/);
    expect(app.world.aliveCount).toBe(aliveBeforeDeadOwner);
    expect(app.world.stateHash()).toBe(hashBeforeDeadOwner);
  });

  test("unregistered curves, colliding easings, and invalid spring combinations fail explicitly", () => {
    const { app, e } = setupCustom();
    expect(() =>
      tween(app, e, Transform2D, "x", { to: 10, duration: 1, curve: "missing" }),
    ).toThrow(/missing/);
    expect(() =>
      tween(app, e, Transform2D, "x", {
        to: 10,
        duration: 1,
        ease: "quadOut",
        curve: "pulse",
      } as never),
    ).toThrow(/both ease and curve/);
    expect(() =>
      tween(app, e, Transform2D, "x", {
        to: 10,
        spring: { frequency: 0, damping: 0.5 },
      }),
    ).toThrow(/frequency/);
    expect(() =>
      buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(tweenPlugin({ targets: [Transform2D], easings: { linear: (t) => t } })),
      ),
    ).toThrow(/collides/);
  });
});
