/** Cost of `assetUses` and `asset.rename` in a project of 500 documents: `bun commands/bench/assets.bench.ts`. */
import { defineComponent, u32 } from "@takten/ecs";
import { ComponentRegistry, normalizeDocument } from "@takten/scene";

import { assetUses, EditSession } from "../src/index";

const Look = defineComponent("Look", { texture: u32(0), x: u32(0) });
const registry = new ComponentRegistry().register(Look, {
  fields: { texture: { asset: "texture", inSteps: false } },
});
const [DOCUMENTS, ENTITIES] = [500, 200];

const documents = new Map(
  Array.from({ length: DOCUMENTS }, (_, d) => {
    const file = `scenes/${d}.scene`;
    const entities = Object.fromEntries(
      Array.from({ length: ENTITIES }, (_, e) => [
        `e${e}`,
        { Look: { texture: `${(d * 7 + e) % 1000}.png`, x: e } },
      ]),
    );
    return [file, normalizeDocument({ entities }, file, registry)];
  }),
);
const session = new EditSession({ registry, documents });

function measure(name: string, runs: number, action: (run: number) => unknown): void {
  const times = Array.from({ length: runs }, (_, i) => {
    const start = performance.now();
    action(i);
    return performance.now() - start;
  }).sort((a, b) => a - b);
  console.log(
    `${name}: median ${times[runs >> 1]?.toFixed(1)} ms, worst ${times.at(-1)?.toFixed(1)} ms`,
  );
}

console.log(`${DOCUMENTS} documents with ${ENTITIES} entities each`);
measure("assetUses", 50, () => assetUses(session, "assets/5.png"));
const uses = assetUses(session, "assets/5.png").length;
measure(`asset.rename with ${uses} uses`, 10, (i) => {
  const [from, to] = i % 2 === 0 ? ["5", "new"] : ["new", "5"];
  session.run("asset.rename", { from: `assets/${from}.png`, to: `assets/${to}.png` }, "user:a");
});
measure("undo of it", 10, () => session.undo("user:a"));
