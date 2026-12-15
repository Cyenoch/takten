/** Prints state hashes of two runs. They must be the same under Bun and Node (bundle it with `bun build --target=node`). */
import type { App } from "@takten/core";

import { buildScenario } from "./scenario";
import { squadScene } from "./squadScene";

function hashes(app: App): string {
  const found: string[] = [];
  for (let i = 0; i < 6; i++) {
    app.stepN(200);
    found.push((app.world.stateHash() >>> 0).toString(16));
  }
  return found.join(" ");
}
console.log(`hunters ${hashes(buildScenario(200))}`);
console.log(`squad ${hashes(squadScene(40).app)}`);
