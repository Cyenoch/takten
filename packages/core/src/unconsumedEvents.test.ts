import { describe, expect, test } from "bun:test";
import { defineComponent, defineEvent, f32 } from "@takten/ecs";

import { createApp, type UnconsumedEventReport } from "./index";
import { buildTestApp } from "./testing";

const Hit = defineEvent("CombatHit", () => ({ target: 0 }));
const Death = defineEvent("EnemyDeath", () => ({ id: 0 }));
const Ambient = defineEvent("AmbientTick", () => ({ n: 0 }));

function withNodeEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prev;
  }
}

describe("unconsumed event detection before clearAll()", () => {
  test("throws naming the channel when emitted without a reader or subscriber, and clears the bus", () => {
    let emitNow = true;
    const app = buildTestApp(
      createApp({ unconsumedEvents: "throw" })
        .event(Hit, Death)
        .system("update", "emit", () => (world) => {
          if (!emitNow) return;
          world.events.emit(Hit, (ev) => {
            ev.target = 7;
          });
        }),
    );

    expect(() => app.step()).toThrow(/step 0: event "CombatHit" had 1 unconsumed event\(s\)/);
    // clearAll() still ran in finally so the world stays snapshottable and clean for the next step.
    expect(app.world.events.pendingCount()).toBe(0);
    expect(() => app.world.snapshot()).not.toThrow();

    // Unemitted registered channels never false-positive.
    emitNow = false;
    expect(() => app.step()).not.toThrow();
  });

  test("catches events emitted via alloc() and reports multiple unconsumed channels together", () => {
    const app = buildTestApp(
      createApp({ unconsumedEvents: "throw" }).system("update", "emitBoth", () => (world) => {
        world.events.alloc(Hit).target = 1;
        world.events.alloc(Hit).target = 2;
        world.events.alloc(Death).id = 9;
      }),
    );

    expect(() => app.step()).toThrow(/"CombatHit" \(2\), "EnemyDeath" \(1\)/);
  });

  test("does not false-positive when consumed via onceEvent, onStepEvent, drain, or post-emit peek", () => {
    // 1. onceEvent
    const viaOnce = buildTestApp(
      createApp({ unconsumedEvents: "throw" })
        .event(Hit)
        .system("update", "emit", () => (world) => {
          world.events.emit(Hit, (ev) => {
            ev.target = 3;
          });
        }),
    );
    const seenOnce: number[] = [];
    const offOnce = viaOnce.onceEvent(
      Hit,
      (ev) => ev.target,
      (ev) => seenOnce.push(ev.target),
    );
    expect(() => viaOnce.step()).not.toThrow();
    viaOnce.frame(0);
    expect(seenOnce).toEqual([3]);
    offOnce();
    expect(() => viaOnce.step()).toThrow(/"CombatHit"/);

    // 2. onStepEvent
    const viaStepSink = buildTestApp(
      createApp({ unconsumedEvents: "throw" })
        .event(Hit)
        .system("update", "emit", () => (world) => {
          world.events.emit(Hit, (ev) => {
            ev.target = 4;
          });
        }),
    );
    const seenSink: number[] = [];
    const offSink = viaStepSink.onStepEvent(Hit, (ev) => seenSink.push(ev.target));
    expect(() => viaStepSink.step()).not.toThrow();
    expect(seenSink).toEqual([4]);
    offSink();
    expect(() => viaStepSink.step()).toThrow(/"CombatHit"/);

    // 3. in-step drain
    let drained = 0;
    const viaDrain = buildTestApp(
      createApp({ unconsumedEvents: "throw" })
        .event(Hit)
        .system("update", "emit", () => (world) => {
          world.events.emit(Hit, (ev) => {
            ev.target = 5;
          });
        })
        .system("postUpdate", "consume", () => (world) => {
          drained += world.events.drain(Hit, () => {});
        }),
    );
    expect(() => viaDrain.step()).not.toThrow();
    expect(drained).toBe(1);

    // 4. in-step peek after emit
    let peeked = 0;
    const viaPeek = buildTestApp(
      createApp({ unconsumedEvents: "throw" })
        .event(Hit)
        .system("update", "emit", () => (world) => {
          world.events.emit(Hit, (ev) => {
            ev.target = 6;
          });
        })
        .system("postUpdate", "inspect", () => (world) => {
          peeked += world.events.peek(Hit, () => {});
        }),
    );
    expect(() => viaPeek.step()).not.toThrow();
    expect(peeked).toBe(1);
  });

  test("catches events emitted after an earlier peek or drain with no subsequent consumer", () => {
    const peekBeforeEmit = buildTestApp(
      createApp({ unconsumedEvents: "throw" })
        .event(Hit)
        .system("preUpdate", "earlyPeek", () => (world) => {
          world.events.peek(Hit, () => {});
        })
        .system("update", "lateEmit", () => (world) => {
          world.events.emit(Hit, (ev) => {
            ev.target = 1;
          });
        }),
    );
    expect(() => peekBeforeEmit.step()).toThrow(/"CombatHit" had 1 unconsumed/);

    const emitAfterDrain = buildTestApp(
      createApp({ unconsumedEvents: "throw" })
        .event(Hit)
        .system("preUpdate", "first", () => (world) => {
          world.events.emit(Hit, (ev) => {
            ev.target = 1;
          });
        })
        .system("update", "drainFirst", () => (world) => {
          world.events.drain(Hit, () => {});
        })
        .system("postUpdate", "second", () => (world) => {
          world.events.emit(Hit, (ev) => {
            ev.target = 2;
          });
        }),
    );
    expect(() => emitAfterDrain.step()).toThrow(/"CombatHit" had 1 unconsumed/);
  });

  test("requireEvent throws in dev builds while ignoring unsubscribed optional events, and is off in production", () => {
    const makeApp = () =>
      buildTestApp(
        createApp()
          .event(Ambient)
          .requireEvent(Hit)
          .system("update", "emit", () => (world) => {
            world.events.emit(Ambient, (ev) => {
              ev.n = 1;
            });
            world.events.emit(Hit, (ev) => {
              ev.target = 2;
            });
          }),
      );

    // Dev mode: throws for Hit (required), does not complain about Ambient (optional).
    withNodeEnv("development", () => {
      const devApp = makeApp();
      expect(() => devApp.step()).toThrow(/"CombatHit"/);
      devApp.onceEvent(
        Hit,
        (ev) => ev.target,
        () => {},
      );
      expect(() => devApp.step()).not.toThrow();
    });

    // Production mode: disabled by default with zero throwing.
    withNodeEnv("production", () => {
      const prodApp = makeApp();
      expect(() => prodApp.step()).not.toThrow();
    });
  });

  test("callback mode and onUnconsumedEvent report channels without throwing, and 'off' disables checks", () => {
    const reports: UnconsumedEventReport[] = [];
    const app = buildTestApp(
      createApp({ unconsumedEvents: (r) => reports.push(r) })
        .requireEvent(Hit)
        .system("update", "emit", () => (world) => {
          world.events.emit(Hit, (ev) => {
            ev.target = 10;
          });
        }),
    );

    const extra: string[] = [];
    const off = app.onUnconsumedEvent((r) => extra.push(`${r.step}:${r.event.name}:${r.count}`));

    app.step();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ event: Hit, count: 1, step: 0 });
    expect(reports[0]!.message).toContain('"CombatHit"');
    expect(extra).toEqual(["0:CombatHit:1"]);

    off();
    app.step();
    expect(reports).toHaveLength(2);
    expect(extra).toEqual(["0:CombatHit:1"]);

    // Explicitly disabled ignores requireEvent and onUnconsumedEvent.
    const silent = buildTestApp(
      createApp({ unconsumedEvents: "off" })
        .requireEvent(Hit)
        .system("update", "emit", () => (world) => {
          world.events.emit(Hit, (ev) => {
            ev.target = 1;
          });
        }),
    );
    const seenSilent: UnconsumedEventReport[] = [];
    silent.onUnconsumedEvent((r) => seenSilent.push(r));
    expect(() => silent.step()).not.toThrow();
    expect(seenSilent).toEqual([]);
  });

  test("tracking unconsumed events does not change deterministic stateHash", () => {
    const Pos = defineComponent("UnconsumedPos", { x: f32(0) });
    const run = (mode: "off" | ((r: UnconsumedEventReport) => void)) => {
      const app = buildTestApp(
        createApp({ seed: 42, unconsumedEvents: mode })
          .component(Pos)
          .event(Hit)
          .system("update", "tick", () => (world) => {
            const e = world.spawn();
            world.add(e, Pos, { x: world.rng.nextFloat() });
            world.events.emit(Hit, (ev) => {
              ev.target = world.slotOf(e);
            });
          }),
      );
      app.stepN(10);
      return app.world.stateHash();
    };
    const seen: UnconsumedEventReport[] = [];
    expect(run((r) => seen.push(r))).toBe(run("off"));
    expect(seen).toHaveLength(10);
  });
});
