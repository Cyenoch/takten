import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { IMPORTS } from "../../../packages/backends/physics2d-box2d/src/native";
import { backendOn } from "../../../packages/backends/physics2d-box2d/src/backend";
import { recoveryGame, recoveryBurst, STEPS } from "../src/simulation";

const bytes = await readFile("packages/backends/physics2d-box2d/box2d.wasm");
const wasm = await WebAssembly.compile(bytes);
const runtime = process.versions.bun ? "Bun " + process.versions.bun : "Node " + process.version;
const physics = createHash("sha256").update(bytes).digest("hex");
const referencePath = process.argv[2];
const previous = referencePath ? JSON.parse(await readFile(referencePath, "utf8")) : undefined;
if (
  previous &&
  (previous.version !== 1 ||
    previous.seed !== 7 ||
    previous.physics !== physics ||
    previous.runs?.length !== 3)
)
  throw Error("Incompatible recovery recording");
const runs = [];
for (const delay of [0, 1, 10] as const) {
  const run = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { timeline, confirmed, platform } = yield* recoveryGame(
          backendOn(new WebAssembly.Instance(wasm, IMPORTS)),
        );
        const bursts = [];
        while (timeline.step < STEPS)
          bursts.push(recoveryBurst(timeline, delay, () => performance.now()));
        return { delay, platform, confirmed, bursts };
      }),
    ),
  );
  const reference = previous?.runs[runs.length] ?? runs[0];
  if (reference) {
    if (
      reference.confirmed.length !== STEPS ||
      run.confirmed.length !== STEPS ||
      run.platform !== reference.platform ||
      (previous && reference.delay !== delay)
    )
      throw Error("Incompatible steps or platform identity");
    const difference = run.confirmed.findIndex(
      (value, i) => JSON.stringify(value) !== JSON.stringify(reference.confirmed[i]),
    );
    if (difference >= 0)
      throw Error(
        JSON.stringify({
          runtime,
          reference: previous?.runtime ?? runtime,
          delay,
          step: difference + 1,
          platform: run.platform,
          actual: run.confirmed[difference],
          expected: reference.confirmed[difference],
        }),
      );
  }
  runs.push(run);
}
console.log(JSON.stringify({ version: 1, seed: 7, runtime, physics, runs }));
