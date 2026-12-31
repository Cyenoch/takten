/** Run the same neutral scene through inspection, publication, rollback, development and editor Play. */
import { strict as assert } from "node:assert";
import { mkdir, mkdtempDisposable, readdir } from "node:fs/promises";
import { join } from "node:path";
import { ensureControlledLspConfig } from "@takten/tools-host/contentMapper";
import { createEditorTestHost } from "../src/testing";
import { openEditor } from "../src/run";
import { openWebView, sha256Hex } from "@takten/tools-host";
import {
  BuildServiceKey,
  captureBuildInputs,
  savedBuildInputs,
  startDevServer,
  runHeadless,
} from "@takten/build";
import { grove } from "../../media/tests/levelFixture";
import { Effect, Scope, Exit } from "effect";

const scratch = join(import.meta.dir, "../../../../.scratch/stream-trials");
await mkdir(scratch, { recursive: true });
await using folder = await mkdtempDisposable(join(scratch, "run-"));
const root = join(folder.path, "project");
const dir = (target: string) => join(folder.path, "release", target);
const write = (name: string, data: unknown) =>
  Bun.write(
    join(root, name),
    typeof data === "string" || data instanceof Uint8Array ? data : JSON.stringify(data),
  );
const config = {
  name: "neutral",
  plugins: [{ use: "@takten/media/models" }],
  startScene: "scenes/main.scene",
  viewSize: { width: 1280, height: 720 },
  subpackages: { detail: ["grove.glb"] },
};
await write("takten.json", config);
await write("assets/grove.glb", await grove());
await write("assets/grove.lod", { source: "grove.glb", scene: "Bank", error: 0.01 });
await write(
  "src/authoring.ts",
  `import { ComponentRegistry } from "@takten/scene";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring as render } from "@takten/render/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["main"] } }).use(
  transform,
  camera,
  graphics,
  render,
);
export const preparationSets = {
  display: {
    models: [
      {
        id: "fine",
        path: "grove.glb",
        scene: "Bank",
        projection: "orthographic",
        samples: 1,
        passes: ["color", "pick"],
      },
    ],
  },
};
`,
);
await write(
  "src/main.ts",
  `import { createApp, FRAME_ORDER, type AppOptions } from "@takten/core";
import { assetsPlugin, Assets } from "@takten/assets";
import { spritePlugin } from "@takten/sprite";
import { cameraPlugin } from "@takten/camera";
import { transformPlugin } from "@takten/transform";
import { graphics3D } from "@takten/graphics3d";
import { Platform } from "@takten/platform";
import { headlessRender, Render, targetTexture } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { Effect } from "effect";
export const inputs = [];
declare global {
  var neutral: {
    presented: number;
    views: number;
    targets: number;
    reverse: boolean;
    held: boolean;
    base: string;
    exact: string;
  };
}
export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    const terrain = {
      bed: {
        columns: 12,
        rows: 8,
        width: 12,
        depth: 8,
        heights: Array.from({ length: 117 }, (_, i) => 0.01 * (i % 13)),
      },
    };
    const builder = createApp({ ...options, presentationEntities: 64 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D({ storage: "presentation", terrain }));
    if (platform.name === "headless") return builder.use(headlessRender({ platform }));
    return builder.use(pixiRender({ backend: "webgl2" })).presentationFrame(
      "witness",
      (app) => {
        const render = app.get(Render),
          assets = app.get(Assets);
        const base = assets.declare("model3d", "grove.lod");
        const exact = assets.declare("model3d", "grove.glb");
        const reverse = targetTexture(assets, "reverse"),
          held = targetTexture(assets, "held");
        let presented = 0;
        return () => {
          const screen = render.views[0];
          if (screen)
            render.onPresented(screen, () => {
              globalThis.neutral = {
                presented: ++presented,
                views: render.views.length,
                targets: render.targetViews.length,
                reverse: !!render.displayedTarget(reverse),
                held: !!render.displayedTarget(held),
                base: assets.status(base).state,
                exact: assets.status(exact).state,
              };
            });
        };
      },
      FRAME_ORDER.views + 2,
    );
  });
`,
);
const part = (position: object, fields: object) => ({
  domain: "presentation",
  Transform3D: position,
  ...fields,
});
const camera = (height: number) => ({ projection: "orthographic", height });
const entities: Record<string, object> = {
  eye: part({ z: 6 }, { Camera3D: camera(5) }),
  reverse: part(
    { z: -6, qy: 1, qw: 0 },
    {
      Camera3D: camera(8),
      RenderTarget2D: { texture: "target:reverse", width: 640, height: 360, everyFrames: 1 },
    },
  ),
  held: part(
    { z: 6 },
    {
      Camera3D: camera(12),
      RenderTarget2D: { texture: "target:held", width: 320, height: 180, everyFrames: 0 },
    },
  ),
  cell: part({ x: 3 }, { Interior3D: { front: "wall" } }),
  wall: part({ z: 0.5 }, { parent: "cell", Primitive3D: {} }),
  next: part({ z: 1 }, { parent: "cell", Interior3D: {} }),
  door: {
    domain: "presentation",
    parent: "cell",
    Opening3D: { from: "cell", to: "next", face: "front", width: 0.5 },
  },
  desk: part(
    {},
    {
      parent: "cell",
      Primitive3D: {},
      Surface3D: {},
      VisibilityRange3D: { zone: "cell", chunk: "cell" },
    },
  ),
  sun: part(
    { x: 4, y: 5, z: 6 },
    { Light3D: { kind: "directional", castShadow: true, shadowCascades: 1, shadowSize: 12 } },
  ),
  caster: part({ y: 3.5 }, { Primitive3D: { castShadow: true } }),
};
for (const x of [0, 6])
  for (const z of [0, 4])
    entities["tile" + x + z] = part(
      { y: -2 },
      { Terrain3D: { source: "bed", x, z, endX: x + 6, endZ: z + 4, stride: x === 0 ? 1 : 2 } },
    );
for (let i = 0; i < 8; i++)
  entities["bank" + i] = part(
    { x: (i % 4) * 4 - 7.5, y: Math.floor(i / 4) * 4 - 3.5 },
    {
      Model3D: { source: "grove.glb", scene: "Bank" },
      VisibilityRange3D: { base: "grove.lod", deviation: 0.01, tolerance: 1, hysteresis: 0.1 },
    },
  );
const scene = JSON.stringify({ entities });
await write(config.startScene, scene);
const env = await createEditorTestHost(root);
const run = env.mount;

async function disk(out: string) {
  const files = (await readdir(out, { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile())
    .map((f) => join(f.parentPath, f.name))
    .sort();
  return sha256Hex(
    JSON.stringify(
      await Promise.all(
        files.map(async (f) => [f.slice(out.length), sha256Hex(await Bun.file(f).bytes())]),
      ),
    ),
  );
}
try {
  const build = await env.build();
  const saved = await run(build.generate());
  const declarations = () => Bun.file(join(root, ".takten/presentation.ts")).text();
  const original = await declarations();
  assert.match(original, /grove\.glb/);
  const fingerprint = (v: typeof saved) =>
    sha256Hex(JSON.stringify([v.data, v.models.spatialIndex, v.modules?.get("presentation")]));
  const signature = fingerprint(saved);
  // Editor startup writes a root compiler configuration. Include it in every snapshot.
  await run(ensureControlledLspConfig(root));
  const revision = async () => savedBuildInputs(await env.currentProject()).receipt.revision;
  const receipt = await revision();
  assert.equal(saved.models.spatialIndex!.resources["grove.glb"]!.subpackage, "detail");
  assert.equal(saved.models.spatialIndex!.resources["grove.lod"]!.subpackage, null);
  assert.equal(fingerprint(await run(build.generate())), signature);
  const session = await run(
    Effect.scoped(
      Effect.gen(function* () {
        const snapshot = yield* captureBuildInputs(
          root,
          Effect.succeed({
            source: "session" as const,
            revision: receipt,
            diskRevision: receipt,
            files: { [config.startScene]: scene },
            deleted: [],
          }),
        );
        const service = yield* snapshot.host.service(BuildServiceKey);
        return fingerprint(yield* service.generate());
      }),
    ),
  );
  assert.equal(signature, session);
  console.log("saved/cache/session", receipt, signature);
  const inspect = () => run(runHeadless(env.host, { steps: 60, seed: 42 }));
  const inspection = await inspect();
  console.log("inspection", inspection);
  assert.equal(inspection.steps, 60);
  const cli = join(import.meta.dir, "../../cli/src/main.ts");
  const query = Bun.spawnSync([
    process.execPath,
    cli,
    "query",
    "camera.visible_entities",
    root,
    "--camera",
    "eye",
    "--limit",
    "32",
  ]);
  assert.equal(query.exitCode, 0, query.stderr.toString());
  const { result } = JSON.parse(query.stdout.toString());
  assert.equal(result.snapshot.revision, receipt);
  assert.deepEqual(
    result.entities
      .filter((e: { id: string }) => e.id.startsWith("bank"))
      .map((e: { id: string }) => e.id),
    Array.from({ length: 8 }, (_, i) => "bank" + i),
  );
  console.log("camera candidates", result.total);
  const types = Bun.spawnSync([
    process.execPath,
    "check",
    "--no-script",
    "-p",
    join(root, ".takten/tsconfig.game.json"),
  ]);
  assert.equal(types.exitCode, 0, types.stdout.toString() + types.stderr.toString());
  for (const target of ["web", "wechat", "douyin"] as const) {
    const report = await run(build.run(target, dir(target)));
    const base = report.files.filter((f) => f.asset === "grove.lod");
    const fine = report.files.filter((f) => f.asset === "grove.glb");
    assert(base.length > 1 && fine.length > 1);
    if (target !== "web") {
      assert(fine.every((f) => f.path.startsWith("subpackages/detail/")));
      assert(base.every((f) => !f.path.startsWith("subpackages/")));
    }
    console.log(
      "release",
      target,
      report.files.length,
      base.length,
      fine.length,
      await disk(dir(target)),
    );
  }
  const accepted = await disk(dir("wechat"));
  async function replace(conf: object) {
    await write("takten.json", conf);
    await run(env.host.project.refresh(new Set(["takten.json"])));
  }
  try {
    await replace({ ...config, subpackages: { detail: ["grove.glb", "grove.lod"] } });
    const rejected = await run(Effect.flip(build.run("wechat", dir("wechat"))));
    console.log("rejected", String(rejected).split("\n")[1]);
    assert.match(
      String(rejected),
      /wechat: scenes\/main\.scene: chunk "bank0".*required base grove\.lod.*detail/,
    );
    assert.equal(await disk(dir("wechat")), accepted);
  } finally {
    await replace(config);
  }
  assert.equal(await revision(), receipt);
  assert.equal(fingerprint(await run(build.generate())), signature);
  assert.deepEqual(await inspect(), inspection);
  assert.equal(await declarations(), original);
  await run(build.run("wechat", dir("wechat")));
  assert.equal(await disk(dir("wechat")), accepted);
  console.log("rollback", accepted);

  await using view = await openWebView({ width: 1280, height: 800 });
  const wait = async (expr: string, label: string) => {
    const end = Date.now() + 18000;
    while (Date.now() < end) {
      if (await view.evaluate("Boolean(" + expr + ")")) return;
      await Bun.sleep(80);
    }
    throw new Error(
      label + " timed out: " + String(await view.evaluate("document.body.innerText.slice(0,1000)")),
    );
  };
  const witness = async (label: string) => {
    await wait(
      'globalThis.neutral?.presented>=10 && neutral.views===1 && neutral.targets===2 && neutral.reverse && neutral.held && neutral.base==="loaded" && neutral.exact==="loaded"',
      label,
    );
    console.log(label, await view.evaluate("JSON.stringify(globalThis.neutral)"));
  };
  const devScope = Scope.makeUnsafe();
  try {
    const dev = await run(
      startDevServer(env.host, {
        port: 0,
        hostname: "localhost",
        watchEngine: false,
        revision: receipt,
        onError: console.error,
      }).pipe(Scope.provide(devScope)),
    );
    await view.navigate(dev.url + "?debug");
    await witness("dev");
  } finally {
    await view.navigate("about:blank");
    await run(Scope.close(devScope, Exit.void));
  }
  const baseDir = dir("web");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const route = new URL(req.url).pathname;
      const file = join(baseDir, route === "/" ? "index.html" : route);
      return file.startsWith(baseDir + "/")
        ? new Response(Bun.file(file))
        : new Response(null, { status: 404 });
    },
  });
  try {
    await view.navigate(String(server.url));
    await witness("web");
  } finally {
    await view.navigate("about:blank");
    await server.stop(true);
  }
  assert.equal(await revision(), receipt);
  const { url, token, stop } = await openEditor(env.host, 0);
  try {
    await view.navigate(url + "#" + token);
    await wait(
      'document.querySelector("canvas") && document.body.innerText.includes("bank0") && !document.querySelector("[data-viewport-loading],[data-viewport-fatal-error]")',
      "edit",
    );
    const button = `document.querySelector('button[aria-label="Play"],button[aria-label="Play from Start"]')`;
    await wait(button, "play button");
    await view.evaluate(button + ".click()");
    await wait(
      'document.querySelector("[data-play-steps]") && !document.querySelector("[data-viewport-fatal-error]")',
      "play",
    );
    await witness("playback");
    assert.equal(await revision(), receipt);
  } finally {
    await view.navigate("about:blank");
    await stop?.();
  }
} finally {
  await env.dispose();
}
