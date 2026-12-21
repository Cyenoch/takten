import { afterEach, expect, test } from "bun:test";
import { defineComponent, defineRawResource, f64, i32 } from "@takten/ecs";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { button, defineActions, inputPlugin, inputResource, readInput } from "@takten/input";
import { configureLogging, logger, logPlugin, ringSink } from "@takten/log";
import { headlessForTests } from "@takten/platform/testing";
import { replayPlugin } from "@takten/replay";

import {
  createReporter,
  describeReport,
  replayReport,
  reportFromBytes,
  reportToBytes,
} from "./index";

const actions = defineActions({ jump: button({ keys: ["Space"] }) });
const inputs = [inputResource(actions)];
const Hero = defineComponent("ReportHero", { jumps: i32(0), x: f64(0) });

afterEach(() => configureLogging({ level: "warning" }));

/** Breaks on the 40th jump, which the test makes in step 1200. */
const game = (gravity: number): Plugin => ({
  name: "game",
  build(b) {
    b.component(Hero).system("update", "game.hero", (app) => {
      const { world } = app;
      const input = readInput(app, actions);
      const heroes = world.query(Hero);
      return () => {
        heroes.each((eid) => {
          const { jumps, x } = world.get(eid, Hero);
          const now = jumps + (input.justPressed("jump") ? 1 : 0);
          if (now === 40) throw new RangeError(`jump ${now} at ${x}`);
          world.set(eid, Hero, { jumps: now, x: x + world.rng.nextFloat() * gravity });
        });
      };
    });
  },
});

function machine(extra: Plugin, seed: number, gravity = 1) {
  const platform = headlessForTests();
  const app = buildTestApp(
    createApp({ rollback: true, seed })
      .use(logPlugin)
      .use(extra)
      .use(inputPlugin(actions, platform.input))
      .use(game(gravity)),
  );
  app.world.add(app.world.spawn(), Hero);
  return {
    app,
    press: (type: "keydown" | "keyup") => platform.input.emit({ type, code: "Space" }),
  };
}

function play(keepSteps?: number) {
  const recent = ringSink();
  configureLogging({ level: "debug", sinks: [recent], repeatsPerSecond: 1e6 });
  const reporter = createReporter({
    buildId: "build-7",
    inputs,
    recent,
    ...(keepSteps !== undefined && { keepSteps }),
    device: () => ({ model: "test-device", tier: "low" }),
  });
  const { app, press } = machine(reporter.plugin, 99);
  let thrown: unknown;
  for (let i = 0; i < 2000 && !thrown; i++) {
    // Pressed in steps 30, 60, ... 1200.
    if (i % 30 === 0 && i > 0) press("keydown");
    if (i % 30 === 5) press("keyup");
    logger("test").info("frame {i}", { i, token: "secret-token" });
    try {
      app.step();
    } catch (error) {
      thrown = error;
    }
  }
  return { report: reporter.report(thrown), thrown: thrown as Error };
}

test("a report from step 1200 replays to the same error elsewhere, also when it only has the last steps", () => {
  for (const [keepSteps, firstStep] of [
    [undefined, 0],
    [500, 500],
  ] as const) {
    const { report, thrown } = play(keepSteps);
    expect(report.recording.firstStep).toBe(firstStep);
    expect(report.recording.steps).toHaveLength(1200 - firstStep);
    const received = reportFromBytes(reportToBytes(report));
    expect(received).toEqual(report);

    const { app } = machine(replayPlugin, received.recording.seed);
    const { error, divergence } = replayReport(app, received, { inputs });
    expect(divergence).toBeUndefined();
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe(thrown.message);
    expect(app.stepIndex).toBe(1200);
  }
});

test("a report from another build names the step that differs", () => {
  const { report: received } = play();
  const other = machine(replayPlugin, received.recording.seed, 2);
  expect(replayReport(other.app, received, { inputs }).divergence).toContain("diverged at step 0");
});

test("the player can read what would be sent, without private fields", () => {
  const { report, thrown } = play();
  expect(report.log).toHaveLength(200);
  const text = describeReport(report);
  for (const part of ["build-7", "test-device", thrown.message, "frame 1200"])
    expect(text).toContain(part);
  expect(text).not.toContain("secret-token");
});

test("a damaged file is refused with an error, whatever is wrong with it", () => {
  const bytes = reportToBytes(play().report);
  for (const length of [0, 3, 4, 7, 100, bytes.length - 1]) {
    expect(() => reportFromBytes(bytes.slice(0, length))).toThrow();
  }
  for (let at = 0; at < 2000; at += 7) {
    const damaged = bytes.slice();
    damaged[at] = (damaged[at] as number) ^ 0x55;
    try {
      reportFromBytes(damaged);
    } catch (error) {
      expect((error as Error).message).toMatch(/^\[(report|replay)/);
    }
  }
});

test("createReporter skips unregistered inputs matching createRecorder and copies failingInput so later steps cannot mutate earlier reports", () => {
  const UnregisteredInput = defineRawResource("ReportUnregisteredInput", 16);
  const sharedInputs = [inputResource(actions), UnregisteredInput];
  const recent = ringSink();
  configureLogging({ level: "debug", sinks: [recent], repeatsPerSecond: 1e6 });

  const reporter = createReporter({
    buildId: "build-8",
    inputs: sharedInputs,
    recent,
  });

  let capturedMidStep: ReturnType<typeof reporter.report> | null = null;
  const probePlugin: Plugin = {
    name: "probe",
    build(b) {
      b.use(reporter.plugin);
      b.system("update", "probe.capture", (app) => () => {
        if (app.stepIndex === 0) {
          capturedMidStep = reporter.report(new Error("mid-step snapshot"));
        }
      });
    },
  };

  const { app, press } = machine(probePlugin, 42);
  press("keydown");
  app.step();

  expect(capturedMidStep).not.toBeNull();
  const firstReport = capturedMidStep!;
  const failingBytesBefore = firstReport.failingInput!.slice();
  const recordedByteLen = firstReport.recording.inputs.reduce((sum, r) => sum + r.byteLength, 0);
  expect(firstReport.failingInput!.byteLength).toBe(recordedByteLen);

  // Release input and advance more steps: scratch reuse must NOT mutate the already-returned report.
  press("keyup");
  app.step();
  app.step();
  expect(firstReport.failingInput).toEqual(failingBytesBefore);

  // Serialized report round-trips cleanly with matching failingInput length.
  const roundTripped = reportFromBytes(reportToBytes(firstReport));
  expect(roundTripped).toEqual(firstReport);
});
