/**
 * Draws small scenes in a real browser and checks the colours:
 * bun packages/backends/render-pixi/pixels/run.ts [group] [--webgpu | --compare] [--chrome] [--perf] [--out <folder>]
 * `--webgpu` draws with WebGPU instead of WebGL2; only in WebKit, the Chrome that Bun opens has none that works.
 * `--compare` draws lit scenes with both instead and compares every pixel; only in WebKit too.
 * `group` runs only the groups whose name contains it. `--out` keeps the pictures.
 */
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { AssetsServiceKey, buildTools } from "@takten/build";
import { createHostEffect, openWebView, temporaryFolder } from "@takten/tools-host";
import { Effect } from "effect";
import sharp from "sharp";

import { pixiStaticCode } from "../../../tools/build/src/pixiStatic";
import { IMAGES, PACKED, SWAP_SHADER } from "./images";
import type { Report } from "./page";

/** For one group. All of them together take three to four minutes in Chrome on a busy machine. */
const TIMEOUT_MS = 180_000;
const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    chrome: { type: "boolean", default: process.platform !== "darwin" },
    perf: { type: "boolean", default: false },
    webgpu: { type: "boolean", default: false },
    compare: { type: "boolean", default: false },
    out: { type: "string" },
  },
});
const print = (line: string) => process.stdout.write(`${line}\n`);
const measureEffects = options.perf && "spatial-perf-vfx".includes(positionals[0] ?? "");

/** Publishes the `PACKED` images the way a game's are, onto an atlas page, which can have an ASTC form. */
async function publishAtlas(root: string, out: string, astc: boolean) {
  const fox = !astc && !options.compare && "spatial-pick-model-fox".includes(positionals[0] ?? "");
  const vfx = !astc && measureEffects;
  const plugins = [
    {
      use: "@takten/build/atlas",
      ...(vfx && {
        config: { groups: { main: { include: PACKED.map((name) => `${name}.png`) } } },
      }),
    },
    ...(fox || vfx ? [{ use: "@takten/media/models" }] : []),
    ...(astc
      ? [{ use: "@takten/media/textures", config: { astc: [{ include: ["atlas/**"] }] } }]
      : []),
  ];
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "pixels", plugins }));
  await Bun.write(join(root, "src/main.ts"), "");
  if (vfx) {
    const source = join(import.meta.dir, "fixtures/vfx");
    for (const file of [
      "fx/elimination.vfx.json",
      "fx/plate.glb",
      "fx/fracture.png",
      "flare.png",
      "pulse.png",
      "glow.png",
      "mist.png",
    ]) {
      await Bun.write(join(root, "assets", file), Bun.file(join(source, file)));
    }
  }
  if (fox) {
    await Bun.write(
      join(root, "assets/Fox.glb"),
      Bun.file(join(import.meta.dir, "../../../../examples/spatial/assets/Fox.glb")),
    );
  }
  for (const name of PACKED) {
    const { width, height, data } = IMAGES[name]();
    const png = sharp(data, { raw: { width, height, channels: 4 } }).png();
    await Bun.write(join(root, "assets", `${name}.png`), await png.toBuffer());
  }
  const { published } = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const project = yield* host.project.open(root);
        const assets = yield* host.service(AssetsServiceKey);
        return yield* Effect.promise(() =>
          assets.publish(project, "web", out, { hashNames: false }),
        );
      }),
    ),
  );
  for (const name of PACKED) {
    if (!published.regions[`${name}.png`])
      throw new Error(`"${name}" did not end up on an atlas page`);
  }
  return published;
}

await using folder = await temporaryFolder("engine-pixels-");
const temp = folder.path;
const { promise: stuck, reject } = Promise.withResolvers<never>();
let timer: Timer | undefined;
const watch = (running: string) => {
  clearTimeout(timer);
  timer = setTimeout(
    () => reject(new Error(`no progress for ${TIMEOUT_MS / 1000} s, stuck in "${running}"`)),
    TIMEOUT_MS,
  );
};
const { promise: report, resolve } = Promise.withResolvers<Report>();
const release = options.compare || positionals[0]?.startsWith("spatial") === true;
const built = await Bun.build({
  entrypoints: [join(import.meta.dir, "page.ts")],
  target: "browser",
  define: {
    "process.env.NODE_ENV": JSON.stringify(release ? "production" : "development"),
  },
  ...(release ? { minify: true, plugins: [pixiStaticCode()] } : { sourcemap: "inline" as const }),
  // As in a release: the code of WebGPU runs after everything else.
  splitting: true,
  naming: { entry: "page.js", chunk: "[name]-[hash].js" },
});
if (!built.success) throw new AggregateError(built.logs, "[pixels] failed to bundle page.ts");
const scripts = new Map(built.outputs.map((output) => [basename(output.path), output]));
const published = await publishAtlas(join(temp, "project"), join(temp, "files"), false);
const astc = await publishAtlas(join(temp, "astc-project"), join(temp, "files/astc"), true);
using server = Bun.serve({
  port: 0,
  hostname: "localhost",
  maxRequestBodySize: 2 ** 30,
  routes: {
    "/": new Response(`<!doctype html><body><script type="module" src="/page.js"></script>`, {
      headers: {
        "content-type": "text/html",
        ...(measureEffects && {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
        }),
      },
    }),
    "/:script": ({ params }) => {
      const script = scripts.get(params.script);
      const type = params.script.endsWith(".wasm") ? "application/wasm" : "text/javascript";
      return script
        ? new Response(script, { headers: { "content-type": type } })
        : new Response("", { status: 404 });
    },
    "/published.json": Response.json(published),
    "/astc.json": Response.json({
      ...astc,
      files: Object.fromEntries(
        Object.entries(astc.files).map(([key, path]) => [key, `astc/${path}`]),
      ),
    }),
    "/files/swap.shader.json": Response.json(SWAP_SHADER),
    "/files/*": (req) => new Response(Bun.file(join(temp, new URL(req.url).pathname))),
    "/running": {
      POST: async (req) => {
        watch(await req.text());
        return new Response();
      },
    },
    "/report": {
      POST: async (req) => {
        resolve((await req.json()) as Report);
        return new Response();
      },
    },
  },
});

await using view = await openWebView({ width: 1000, height: 800, chrome: options.chrome });
const url = new URL(server.url);
url.searchParams.set("only", positionals[0] ?? "");
if (options.perf) url.searchParams.set("perf", "");
if (options.webgpu) url.searchParams.set("webgpu", "");
if (options.compare) url.searchParams.set("compare", "");
watch("the page itself");
const result = await Promise.race([view.navigate(url.href).then(() => report), stuck]).finally(() =>
  clearTimeout(timer),
);
for (const { ok, name, detail } of result.checks) {
  print(ok ? `ok    ${name}` : `FAIL  ${name}\n      ${detail}`);
}
for (const error of result.errors) print(`FAIL  ${error}`);
if (result.perf) print(JSON.stringify(result.perf, undefined, 1));
if (options.out !== undefined) {
  for (const [name, png] of Object.entries(result.shots)) {
    await Bun.write(join(options.out, `${name}.png`), await (await fetch(png)).bytes());
  }
}
const bad = result.checks.filter((c) => !c.ok).length + result.errors.length;
print(`${result.checks.length} checks, ${bad} failures`);
process.exitCode = bad > 0 || result.checks.length === 0 ? 1 : 0;
