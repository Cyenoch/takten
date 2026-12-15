import { expect, test } from "bun:test";
import { Effect } from "effect";

import { IMPORTS } from "../../../packages/backends/physics2d-box2d/src/native";
import {
  deviceScene,
  EXPECTED_HASHES,
} from "../../../packages/backends/physics2d-box2d/src/testing/deviceScene";
import { HASHES } from "./expected";
import { createSimulation, runSimulation } from "./simulation";
import { box2dForTests } from "@takten/physics2d-box2d/testing";

test("the hashes that phones are compared with are those of this computer", async () => {
  const hashes = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sim = yield* createSimulation(box2dForTests());
        const run = runSimulation(sim, () => 0, { step: [], snapshot: [], restore: [] });
        let next = run.next();
        while (!next.done) next = run.next();
        return next.value;
      }),
    ),
  );
  // The physics changed if they differ: write down the new ones, and run the page on the phones again.
  expect(hashes).toEqual([...HASHES]);
});

test("the hashes of Box2D too", async () => {
  const file = new URL("../../../packages/backends/physics2d-box2d/box2d.wasm", import.meta.url);
  const bytes = await (await fetch(file)).arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, IMPORTS);
  const scene = deviceScene(instance);
  for (const [step, hash] of EXPECTED_HASHES) {
    while (scene.stepIndex < step) scene.step();
    expect({ step, hash: scene.hash() }).toEqual({ step, hash });
  }
});
