import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  NavObstacle,
  NavigationMesh,
  bakedSceneFile,
  meshNavigation,
  navigationPlugin,
} from "@takten/navigation";
import { addTransform, transformPlugin } from "@takten/transform";
import { createHostEffect } from "@takten/tools-host";
import { Effect } from "effect";

import { BuildServiceKey, buildTools } from "./index";

setDefaultTimeout(60_000);

const temp = await mkdtemp(join(tmpdir(), "engine-navigation-test-"));
afterAll(() => rm(temp, { recursive: true, force: true }));

const ground = { polygons: [{ points: [0, 0, 600, 0, 600, 400, 0, 400] }] };
const barrel = (x: number) => ({
  Transform2D: { x, y: 200 },
  NavObstacle: { carve: true, avoid: false, radius: 30 },
});

const FILES: Record<string, string> = {
  "takten.json": JSON.stringify({
    name: "rooms",
    startScene: "scenes/a.scene",
    plugins: [
      {
        use: "@takten/build/navigation",
        config: { scenes: ["scenes/a.scene", "scenes/b.scene"] },
      },
    ],
  }),
  "src/main.ts": `import { CurrentApp, createApp } from "@takten/core";
import { NavigationMesh, meshNavigation, navigationPlugin } from "@takten/navigation";
import { Platform } from "@takten/platform";
import { scenesPlugin } from "@takten/scene/runtime";
import { transformPlugin } from "@takten/transform";
import { Effect, Layer } from "effect";
export const inputs = [];
const ground = {
  name: "ground",
  requires: ["navigation"],
  build(b) {
    b.layer(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const app = yield* CurrentApp;
          const platform = yield* Platform;
          const mesh = yield* NavigationMesh;
          const text = yield* platform.fetchText("ground.json");
          mesh.bake(JSON.parse(text));
          void app;
        }),
      ),
    );
  },
};
export const configure = (options) =>
  Effect.succeed(
    createApp(options)
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(navigationPlugin({ backend: meshNavigation({ agentRadii: [10] }) }))
      .use(ground),
  );
`,
  "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as navigation } from "@takten/navigation/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { navigation: ["walk"] } }).use(transform, navigation);
`,
  "assets/ground.json": JSON.stringify(ground),
  "scenes/a.scene": JSON.stringify({ entities: { barrel: barrel(150) } }),
  "scenes/b.scene": JSON.stringify({ entities: { barrel: barrel(450) } }),
};

/** A game like the one of the project, with the barrel of one of its scenes. */
function room(x: number) {
  const backend = meshNavigation({ source: ground, agentRadii: [10] });
  const app = buildTestApp(createApp({}).use(transformPlugin).use(navigationPlugin({ backend })));
  const e = app.world.spawn();
  addTransform(app.world, e, { x, y: 200 });
  app.world.add(e, NavObstacle, { carve: true, avoid: false, radius: 30 });
  return app.get(NavigationMesh);
}

test("a build has the mesh of every scene, as the game bakes it", async () => {
  const root = join(temp, "rooms");
  for (const [path, text] of Object.entries(FILES)) await Bun.write(join(root, path), text);
  const { outDir } = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(root);
        const build = yield* host.service(BuildServiceKey);
        return yield* build.run("web");
      }),
    ),
  );
  const read = (scene: string) => Bun.file(join(outDir, bakedSceneFile(scene))).json();
  const regions = ({ saveBaked }: { saveBaked(): string }) => JSON.parse(saveBaked());
  expect(await read("scenes/a.scene")).toEqual(regions(room(150)));
  expect(await read("scenes/b.scene")).toEqual(regions(room(450)));
});
