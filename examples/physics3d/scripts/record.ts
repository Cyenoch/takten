import { cp, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { createTestGame } from "@takten/build/testing";
import { hashString } from "@takten/math";
import { bytesToBase64 } from "@takten/replay";
import { Delivery } from "../src/harbor";
import { recordContacts } from "./events";
import { play } from "./route";

const rounds = process.argv.includes("--stress") ? 25 : 1;
const patrol = process.argv.includes("--patrol");
const portrait = process.argv.includes("--portrait");
const game = await createTestGame(import.meta.dir, {
  seed: 42,
  viewport: portrait ? { width: 390, height: 844 } : { width: 1280, height: 720 },
});
try {
  const events: [number, string][] = [];
  recordContacts(game.app, (line) => events.push([game.app.stepIndex + 1, line]));
  for (let round = 0; round < rounds; round++) {
    if (round) {
      game.platform.input.emit({ type: "keydown", code: "KeyR" });
      game.platform.input.emit({ type: "keyup", code: "KeyR" });
    }
    if (patrol) {
      game.platform.input.emit({ type: "keydown", code: "KeyP" });
      game.platform.input.emit({ type: "keyup", code: "KeyP" });
    }
    play(game);
    if (game.app.world.getField(game.entities(Delivery)[0]!, Delivery, "phase") !== "lit") {
      throw new Error("Beacon dark at step " + game.stepIndex);
    }
  }
  const name = (rounds === 1 ? "sunshift" : "stress") + (patrol ? "-patrol" : "");
  const path = import.meta.dir + "/../.takten/" + name + (portrait ? "-portrait" : "") + ".replay";
  const recording = game.recording();
  const digest = hashString(events.map(([, line]) => line).join("\n"));
  await Bun.write(path, recording);
  if (process.argv.includes("--clients")) await buildClients(recording, events);
  process.stdout.write(
    JSON.stringify({
      steps: game.stepIndex,
      hash: game.stateHash,
      events: events.length,
      digest,
    }) + "\n",
  );
} finally {
  await game.close();
}

async function buildClients(recording: Uint8Array, events: [number, string][]) {
  const root = resolve(import.meta.dir, "..");
  const project = await mkdtemp(resolve(root, ".takten/device-"));
  try {
    for (const path of [
      "src",
      "scenes",
      "assets",
      "collision",
      "scripts/device.ts",
      "scripts/events.ts",
      "package.json",
      "tsconfig.json",
    ])
      await cp(resolve(root, path), resolve(project, path), { recursive: true });
    const config = await Bun.file(resolve(root, "takten.json")).json();
    await Bun.write(
      resolve(project, "takten.json"),
      JSON.stringify({ ...config, entry: "src/device.ts" }),
    );
    await Bun.write(
      resolve(project, "src/device.ts"),
      [
        'import { deviceReplay } from "../scripts/device";',
        'export { inputs } from "./main";',
        `export const configure = deviceReplay("${bytesToBase64(recording)}", ${JSON.stringify(events)});`,
      ].join("\n"),
    );
    for (const target of ["wechat", "douyin"]) {
      const out = resolve(root, ".takten/qualification", target);
      await Bun.$`bun run takten build ${project} --target ${target} --source disk --out ${out}`.cwd(
        root,
      );
    }
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}
