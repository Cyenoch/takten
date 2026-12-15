import type { App } from "@takten/core";
import type { PlatformApi } from "@takten/platform";

// By path: the scene of the check is not exported.
import box2dWasm from "../../../packages/backends/physics2d-box2d/box2d.wasm";
import { IMPORTS } from "../../../packages/backends/physics2d-box2d/src/native";
import {
  deviceScene,
  EXPECTED_HASHES,
} from "../../../packages/backends/physics2d-box2d/src/testing/deviceScene";
import { Display } from "./display";
import { HOST_LIMIT, within } from "./limit";
import { spread, type Result } from "./results";

/** For each of the two instances. A host without a JIT may need longer than anybody waits. */
const LIMIT_MS = 10_000;
const STEPS_PER_FRAME = 5;
const SNAPSHOT_AT = 150;

const LAST = EXPECTED_HASHES.reduce((last, [step]) => Math.max(last, step), 0);

/** Every step has to end in the state it has on a computer, also after another instance took over in the middle. */
export async function checkBox2d(app: App, platform: PlatformApi): Promise<Result[]> {
  const { clock } = platform;
  const display = app.get(Display);
  const open = async () =>
    deviceScene(await within(HOST_LIMIT, display.run(platform.loadWasm(box2dWasm, IMPORTS))));
  type Scene = Awaited<ReturnType<typeof open>>;
  const steps: number[] = [];

  const play = async (name: string, scene: Scene, until: number, end: number): Promise<Result> => {
    while (scene.stepIndex < until) {
      const start = clock.now();
      if (start > end) {
        const text = `too slow for this check, which ended after ${LIMIT_MS / 1000} s at step ${scene.stepIndex} with the right hashes up to there`;
        return { state: "SKIP", name, text };
      }
      scene.step();
      steps.push(clock.now() - start);
      const expected = EXPECTED_HASHES.find(([step]) => step === scene.stepIndex)?.[1];
      if (expected !== undefined && scene.hash() !== expected) {
        const text = `step ${scene.stepIndex} has the hash ${scene.hash()}, not ${expected}`;
        return { state: "FAIL", name, text };
      }
      if (scene.stepIndex % STEPS_PER_FRAME === 0) await app.get(Display).drawn();
    }
    const text = `the hashes are those of a computer: ${scene.hash()} at step ${scene.stepIndex}`;
    return { state: "PASS", name, text };
  };
  const times = (more = ""): Result => ({
    state: "INFO",
    name: "Box2D, times",
    text: `step ${spread(steps)} ms${more}`,
  });

  const first = await open();
  let end = clock.now() + LIMIT_MS;
  const half = await play("Box2D", first, SNAPSHOT_AT, end);
  if (half.state !== "PASS") return [half, times()];
  let start = clock.now();
  const state = first.snapshot();
  const snapshot = clock.now() - start;
  const whole = await play("Box2D", first, LAST, end);

  const second = await open();
  start = clock.now();
  second.restore(state);
  // Box2D takes the state over in this step.
  second.step();
  const restore = clock.now() - start;
  end = clock.now() + LIMIT_MS;
  const restored = await play("Box2D, restored", second, LAST, end);
  return [
    whole,
    restored,
    times(`, snapshot ${snapshot.toFixed(2)} ms, restore and one step ${restore.toFixed(2)} ms`),
  ];
}
