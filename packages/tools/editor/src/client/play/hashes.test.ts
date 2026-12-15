import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring, scanAssets } from "@takten/build";
import { Effect } from "effect";

import { createEditorTestHost } from "../../testing";
import { runHashes } from "./hashes";

setDefaultTimeout(60_000);

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "takten-editor-hashes-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

const START = "scenes/main.scene";
const FILES = {
  "takten.json": JSON.stringify({ name: "hashes" }),
  "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
  "src/authoring.ts": `import { animationKinds } from "@takten/animation/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry().use(transform);
export const dataKinds = animationKinds({ registry, events: [] });
`,
  [START]: `{"entities":{"a":{"Transform2D":{"x":3}}}}`,
  "scenes/cave.scene": `{"entities":{}}`,
  "assets/idle.clip.json": `{"tracks":{"Transform2D.x":{"keys":{"0":5}}}}`,
};

test("a run in the editor has the content hash of takten replay, asked for a scene or not", async () => {
  for (const [path, text] of Object.entries(FILES)) await Bun.write(join(root, path), text);
  const env = await createEditorTestHost(root);
  try {
    const project = await env.currentProject();
    const build = await env.build();
    const { contentHashFrom } = await Effect.runPromise(build.generate());
    const { registry } = await loadAuthoring(project);
    const { client, close } = await env.openSession();
    try {
      const { documents, data } = client.state;
      const assets = scanAssets(project).map(({ path }) => path);
      const editor = {
        registry,
        project: { startScene: START, codeHash: "code", animationEvents: [] },
        connection: { state: { documents, data, assets } },
        assetFileOf: (path: string) => `assets/${path}`,
      };
      for (const scene of [undefined, START, "scenes/cave.scene"]) {
        expect((await runHashes(editor, scene)).contentHash).toBe(contentHashFrom(START, scene));
      }
    } finally {
      close();
    }
  } finally {
    await env.dispose();
  }
});
