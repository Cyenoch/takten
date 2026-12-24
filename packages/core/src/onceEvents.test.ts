import { describe, expect, test } from "bun:test";
import { defineEvent, type World } from "@takten/ecs";

import { createApp, ROLLBACK_WINDOW, type OnceOptions } from "./index";
import { buildTestApp } from "./testing";

const Hit = defineEvent("TestHit", () => ({ target: 0, bullet: 0 }));

function setup(
  script: (world: World, step: number) => void,
  rollback = true,
  options: OnceOptions = {},
) {
  const app = buildTestApp(
    createApp({ rollback }).use({
      name: "game",
      build: (b) =>
        b
          .event(Hit)
          .system("update", "game.script", (a) => (world) => void script(world, a.stepIndex)),
    }),
  );
  const shown: string[] = [];
  app.onceEvent(
    Hit,
    (ev) => ev.target,
    (ev, step) => shown.push(`${step}:${ev.target}`),
    options,
  );
  return { app, shown };
}

const hit = (world: World, target: number, bullet = 0) =>
  world.events.emit(Hit, (ev) => {
    ev.target = target;
    ev.bullet = bullet;
  });

describe("onceEvent", () => {
  test.each([true, false])("every step of a frame is delivered once (rollback: %p)", (rollback) => {
    const { app, shown } = setup((world, step) => hit(world, step), rollback);
    app.stepN(2);
    expect(shown).toEqual([]);
    app.frame(0);
    app.frame(0);
    expect(shown).toEqual(["0:0", "1:1"]);
  });

  test("unsubscribing during dispatch keeps the next listener's reconciled events", () => {
    const { app, shown } = setup((world, step) => hit(world, step));
    const unsubscribe = app.onceEvent(
      Hit,
      (ev) => ev.target,
      () => unsubscribe(),
    );
    app.onceEvent(
      Hit,
      (ev) => ev.target,
      (_, step) => shown.push(`next:${step}`),
    );
    app.step();
    app.frame(0);
    expect(shown).toEqual(["0:0", "next:0"]);
  });

  test("a step that runs again delivers only what it did not have before", () => {
    let corrected = false;
    const { app, shown } = setup((world, step) => {
      if (step !== 1) return;
      if (corrected) hit(world, 9);
      // The same two hits by bullets that now have other ids, and a third one.
      for (let i = 0; i < (corrected ? 3 : 2); i++) hit(world, 5, corrected ? 70 + i : 30 + i);
    });
    app.step();
    const past = app.world.snapshot();
    app.stepN(3);
    app.frame(0);
    expect(shown).toEqual(["1:5", "1:5"]);

    corrected = true;
    for (let i = 0; i < 2; i++) {
      app.world.restore(past);
      app.stepN(3);
      app.frame(0);
    }
    expect(shown).toEqual(["1:5", "1:5", "1:9", "1:5"]);
  });

  /**
   * Hits by step as first guessed and after each correction from step 5 on. `perFrame` steps run between frames. A hit
   * is the target, 5 if it is only a step.
   */
  type Hits = readonly (number | readonly [step: number, target: number])[];
  function corrections(timelines: readonly Hits[], options: OnceOptions = {}, perFrame = 25) {
    let hits: Hits = [];
    const { app, shown } = setup(
      (world, step) => {
        for (const h of hits) {
          const [at, target] = typeof h === "number" ? [h, 5] : h;
          if (at === step) hit(world, target);
        }
      },
      true,
      options,
    );
    app.stepN(5);
    const past = app.world.snapshot();
    for (const timeline of timelines) {
      hits = timeline;
      app.world.restore(past);
      while (app.stepIndex < 30) {
        app.stepN(perFrame);
        app.frame(0);
      }
    }
    return shown.map((s) => Number(s.split(":")[0]));
  }

  describe.each([25, 1])("a correction that moves events, %d steps per frame", (perFrame) => {
    const shown = (timelines: readonly Hits[], options?: OnceOptions) =>
      corrections(timelines, options, perFrame);

    test("a hit moved within the tolerance is shown once, beyond it again", () => {
      expect(shown([[10], [11]])).toEqual([10]);
      expect(shown([[10], [9]])).toEqual([10]);
      expect(shown([[10], [13]])).toEqual([10]);
      expect(shown([[10], [14]])).toEqual([10, 14]);
      expect(shown([[10], [11]], { tolerance: 0 })).toEqual([10, 11]);
      // Counted from where it was shown, or many small corrections would carry it anywhere.
      expect(shown([[10], [12], [14]])).toEqual([10, 14]);
      expect(shown([[10], [12], [10], []])).toEqual([10]);
    });

    test("hits that stay keep their match, and each one counts once", () => {
      expect(
        shown([
          [10, 11],
          [10, 11],
          [10, 11],
        ]),
      ).toEqual([10, 11]);
      expect(shown([[10, 11], [11], [10], [10, 11]])).toEqual([10, 11]);
      expect(shown([[11], [10, 11]])).toEqual([11, 10]);
      expect(shown([[10], [10, 11]])).toEqual([10, 11]);
      expect(shown([[10], [11, 12]])).toEqual([10, 12]);
    });

    test("a machine gun is heard as often as it fires", () => {
      const burst = [8, 10, 12, 14, 16];
      const moved = (by: number) => burst.map((step) => step + by);
      for (const by of [-1, 1]) expect(shown([burst, moved(by)])).toEqual(burst);
      expect(shown([burst, [8, 10, 14, 16]])).toEqual(burst);
      expect(shown([burst, [...burst, 18]])).toEqual([...burst, 18]);
      // With a key for each shot, also when it moves onto the step of another one.
      const shots = (by: number) => burst.map((step, i) => [step + by, i] as const);
      for (const by of [-2, 2]) expect(shown([shots(0), shots(by)])).toEqual(burst);
      const without = shots(0).filter(([, i]) => i !== 2);
      expect(shown([without, shots(0)]).sort((a, b) => a - b)).toEqual(burst);
    });
  });

  test("a hit that a correction moves past the present is not shown again either", () => {
    let at = 8;
    const { app, shown } = setup((world, step) => {
      if (step === at) hit(world, 5);
    });
    app.stepN(6);
    const past = app.world.snapshot();
    app.stepN(3);
    app.frame(0);
    at = 10;
    app.world.restore(past);
    app.stepN(3);
    app.frame(0);
    app.stepN(6);
    app.frame(0);
    expect(shown).toEqual(["8:5"]);
  });

  test("a wrong guess that was corrected before the frame is never shown", () => {
    let guessed = true;
    const { app, shown } = setup((world, step) => {
      if (step === 1 && guessed) hit(world, 5);
    });
    app.step();
    const past = app.world.snapshot();
    app.step();
    guessed = false;
    app.world.restore(past);
    app.step();
    app.frame(0);
    expect(shown).toEqual([]);
  });

  test("the window decides what is a correction, what is a seek and what is too late", () => {
    const { app, shown } = setup((world, step) => {
      if (step === 1) hit(world, 5);
    });
    app.step();
    const past = app.world.snapshot();
    app.stepN(ROLLBACK_WINDOW);
    app.frame(0);
    expect(shown).toHaveLength(1);

    app.world.restore(past);
    app.stepN(ROLLBACK_WINDOW + 1);
    app.frame(0);
    expect(shown).toHaveLength(1);

    app.world.restore(past);
    app.step();
    app.frame(0);
    expect(shown).toHaveLength(2);

    app.stepN(10 * ROLLBACK_WINDOW);
    app.frame(0);
    app.world.restore(past);
    app.stepN(10 * ROLLBACK_WINDOW);
    app.frame(0);
    expect(shown).toHaveLength(2);
  });

  test("R-2: paused_idle and scrub_resim across >40 steps trigger 0 onceEvents and 0 gameplay frame side effects while keeping presentation alpha = 1", () => {
    let saves = 0;
    const presentationFrames: { dt: number; realDt: number; alpha: number; steps: number }[] = [];
    const checkpoints = new Map<number, Uint8Array>();

    const app = buildTestApp(
      createApp({ rollback: true }).use({
        name: "r2.game",
        build(b) {
          b.event(Hit)
            .system("update", "r2.emit", (a) => (world) => {
              // Emit sounds every 5 steps across 120 steps.
              if (a.stepIndex % 5 === 0) hit(world, a.stepIndex);
            })
            .frame("saves.progress", (a) => () => {
              // Gameplay side-effect frame callback (like lampwright saves.ts).
              if (a.stepIndex >= 15) saves++;
            })
            .presentationFrame("gizmo.draw", () => (info) => {
              presentationFrames.push({ ...info });
            });
        },
      }),
    );

    const sounds: number[] = [];
    app.onceEvent(
      Hit,
      (ev) => ev.target,
      (_ev, step) => sounds.push(step),
    );

    // Record 120 steps in normal playing mode, saving start snapshot at step 0.
    checkpoints.set(0, app.world.snapshot());
    for (let i = 0; i < 120; i++) {
      app.frame(app.stepDt);
    }
    expect(app.stepIndex).toBe(120);
    expect(sounds.length).toBeGreaterThan(0);
    expect(saves).toBeGreaterThan(0);

    // Reset counters at pause boundary.
    sounds.length = 0;
    saves = 0;
    presentationFrames.length = 0;

    // 1. Pause and pump 10 display frames.
    app.setExecutionPhase("paused_idle");
    for (let i = 0; i < 10; i++) {
      app.frame(1 / 60);
    }
    expect(sounds).toEqual([]);
    expect(saves).toBe(0);
    expect(presentationFrames).toHaveLength(10);
    for (const f of presentationFrames) {
      expect(f).toEqual({ dt: 0, realDt: 0, alpha: 1, steps: 0 });
    }

    // 2. Scrub back >40 steps to step 20, then scrub forward >40 steps to step 80.
    const scrubTo = (targetStep: number) => {
      const prev = app.stepIndex;
      app.withExecutionPhase("scrub_resim", () => {
        app.world.restore(checkpoints.get(0)!);
        app.stepN(targetStep);
      });
      app.notifyTimelineSeek(targetStep - prev);
      app.frame(1 / 60);
    };

    scrubTo(20);
    expect(app.stepIndex).toBe(20);
    expect(sounds).toEqual([]);
    expect(saves).toBe(0);

    scrubTo(80);
    expect(app.stepIndex).toBe(80);
    expect(sounds).toEqual([]);
    expect(saves).toBe(0);

    // 3. Stepping once (F10) to 81 delivers ONLY step 80's new event if emitted, with alpha = 1 and 0 gameplay saves.
    const snapAt80 = app.world.snapshot();
    app.setExecutionPhase("stepping_once");
    app.step(); // runs step 80 (80 % 5 === 0 -> emits 1 sound!)
    app.notifyTimelineSeek(1);
    const stepFrame = app.frame(1 / 60);
    expect(stepFrame).toEqual({ dt: 0, realDt: 0, alpha: 1, steps: 0 });
    expect(sounds).toEqual([80]);
    expect(saves).toBe(0);

    // Stepping back 1 step via checkpoint and pressing F10 again cleanly re-auditions step 80's sound.
    sounds.length = 0;
    app.world.restore(snapAt80);
    app.notifyTimelineSeek(-1);
    app.step();
    app.notifyTimelineSeek(1);
    app.frame(1 / 60);
    expect(sounds).toEqual([80]);
    expect(saves).toBe(0);
  });
});
