/**
 * The game played by the bot in a real browser, measured. Set `"entry": "src/run.bench.ts"` in a copy of the
 * project, build it, and read `bench.report()` in the console after the last lamp. `bench.recording()` is for
 * `takten replay`, which then compares the browser with Bun.
 */
import type { App, Plugin } from "@takten/core";
import { Render } from "@takten/render";
import { createRecorder, recordingToBytes } from "@takten/replay";
import { Effect, Layer } from "effect";

import { Foe, Run } from "./components";
import { configure as configureGame, inputs } from "./main";
import { createBot } from "./testing/bot";

export { inputs, resolveAsset } from "./main";

interface Sample {
  readonly room: number;
  readonly foes: number;
  /** From one frame to the next, and the work of the CPU in it. */
  readonly interval: number;
  readonly frame: number;
  readonly step: number;
  readonly draws: number;
  readonly drawn: number;
}

// A release does not know its hashes, so `takten replay` says that content and code changed.
const recorder = createRecorder({ inputs, contentHash: "", codeHash: "" });

const benchPlugin: Plugin = {
  name: "lampwright.bench",
  requires: ["render", "lampwright.rooms"],
  build(b) {
    b.layer(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const render = yield* Render;
          const stop = render.collectStats();
          yield* Effect.addFinalizer(() => Effect.sync(stop));
        }),
      ),
    );
    b.frame("bench", (app: App) => {
      const samples: Sample[] = [];
      const render = app.get(Render);
      const foes = app.world.query(Foe);
      const bot = createBot(app, (code, down) =>
        window.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", { code, key: code })),
      );
      app.setProfiler(() => performance.now());
      const recording = () => recordingToBytes(recorder.recording());
      Object.assign(globalThis, {
        bench: { app, samples, recording, report: () => report(samples) },
      });
      let last = performance.now();
      return () => {
        const now = performance.now();
        const { room } = app.world.resource(Run);
        samples.push({
          room,
          foes: foes.count(),
          interval: now - last,
          frame: app.lastFrameMs,
          step: app.lastStepMs,
          draws: render.stats.draws,
          drawn: render.stats.drawn,
        });
        last = now;
        bot();
      };
    });
  },
};

/** The first frames compile shaders and upload textures; they are apart from the rest. */
const START_FRAMES = 60;

function report(all: readonly Sample[]) {
  const samples = all.slice(START_FRAMES);
  const spread = (field: keyof Sample) => {
    const sorted = samples.map((s) => s[field]).sort((a, b) => a - b);
    const at = (share: number) => sorted[Math.floor((sorted.length - 1) * share)];
    return { median: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
  };
  return {
    frames: samples.length,
    longestStartFrame: Math.max(...all.slice(0, START_FRAMES).map((s) => s.frame)),
    interval: spread("interval"),
    frame: spread("frame"),
    step: spread("step"),
    draws: spread("draws"),
    fullest: samples.reduce((most, s) => (s.drawn > most.drawn ? s : most)),
  };
}

export const configure = (...args: Parameters<typeof configureGame>) =>
  Effect.map(configureGame(...args), (b) => b.use(benchPlugin).use(recorder.plugin));
