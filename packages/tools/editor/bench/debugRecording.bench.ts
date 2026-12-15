import { resolve } from "node:path";
import { createTestGame, type TestGameOptions } from "@takten/build/testing";
import { FRAME_HISTORY } from "@takten/debug";
import { Platform } from "@takten/platform";
import { Effect } from "effect";

import { editorDebugPlugin } from "../src/client/play/debug";

/** What the editor's per-frame debug recording costs a frame of lampwright, against the same game without it. */
const LAMPWRIGHT = resolve(import.meta.dir, "../../../../examples/lampwright");
const SCENE = "scenes/cellar.scene";

const configure: NonNullable<TestGameOptions["configure"]> = (options, start) =>
  Effect.gen(function* () {
    // Not before the test game generated the modules that it imports.
    const game = (yield* Effect.promise(() => import(resolve(LAMPWRIGHT, "src/main.ts")))) as {
      readonly configure: NonNullable<TestGameOptions["configure"]>;
    };
    const platform = yield* Platform;
    const timed = { clock: { ...platform.clock, now: () => performance.now() } };
    return (yield* game.configure(options, start)).use(editorDebugPlugin(timed));
  });

async function frameMs(withDebug: boolean): Promise<number> {
  const game = await createTestGame(LAMPWRIGHT, {
    seed: 7,
    scene: SCENE,
    record: false,
    ...(withDebug && { configure }),
  });
  try {
    // Warm up physics, navigation and JIT.
    for (let i = 0; i < 60; i++) game.frame();
    const start = performance.now();
    for (let i = 0; i < FRAME_HISTORY; i++) game.frame();
    return (performance.now() - start) / FRAME_HISTORY;
  } finally {
    game.close();
  }
}

// Alternating runs cancel drift from what else the machine does.
const overheads: number[] = [];
for (let round = 0; round < 5; round++) {
  const plain = await frameMs(false);
  overheads.push((await frameMs(true)) - plain);
}
overheads.sort((a, b) => a - b);
console.log(
  `editor debug recording: median ${(overheads[2] as number).toFixed(3)} ms per frame of lampwright ` +
    `(min ${(overheads[0] as number).toFixed(3)}, max ${(overheads[4] as number).toFixed(3)}; budget 0.2)`,
);
