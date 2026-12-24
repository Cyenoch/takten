import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { BuildServiceKey, buildTools } from "@takten/build";
import { createHostEffect, openWebView } from "@takten/tools-host";
import { Effect } from "effect";

import { backendOf } from "./backend";
import { fallingBall } from "./testing/fallingBall";
import { newInstance } from "./testing/instances";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-rapier-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

type Outcome = ReturnType<typeof fallingBall>;

const IMPORTS = `import { buildApp, createApp } from "@takten/core";
import { physics2dPlugin } from "@takten/physics2d";
import { rapierPhysics2d } from "@takten/physics2d-rapier";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { stepFallingBall } from ${JSON.stringify(join(import.meta.dir, "testing/fallingBall.ts"))};
export const inputs = [];
`;
/** Leaves its result, or its error, in `ballOutcome`. */
const USES = `export const configure = (options) =>
  Effect.gen(function* () {
    const sim = yield* buildApp(
      createApp({ seed: 1, rollback: true, deterministic: true })
        .use(transformPlugin)
        .use(physics2dPlugin({ backend: rapierPhysics2d(), settings: { gravityY: 980 } })),
    );
    globalThis.ballOutcome = Promise.resolve(stepFallingBall(sim));
    return createApp(options);
  });`;
const ONLY_IMPORTS = `export const configure = (options) => Effect.succeed(createApp(options));`;

async function buildTargets(
  name: string,
  configure: string,
  targets: readonly ("web" | "wechat" | "douyin")[],
) {
  const root = join(temp, name);
  const files = {
    "takten.json": JSON.stringify({ name }),
    "src/main.ts": IMPORTS + configure,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`,
    "scenes/main.scene": `{"entities":{}}`,
  };
  for (const [path, content] of Object.entries(files)) await Bun.write(join(root, path), content);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(root);
        const build = yield* host.service(BuildServiceKey);
        const built = [];
        for (const target of targets) {
          built.push(yield* build.run(target));
        }
        return built;
      }),
    ),
  );
}

const READ_OUTCOME = `(async () => {
  while (!globalThis.ballOutcome) await new Promise((later) => setTimeout(later, 5));
  return globalThis.ballOutcome;
})()`;

/** Runs `game.js` as a client does that gives no `TextDecoder` and instantiates WASM only from a file of the package. */
async function runMiniGame(
  target: "wechat" | "douyin",
  dir: string,
): Promise<{ outcome: Outcome; loaded: string[] }> {
  const loaded: string[] = [];
  const wasm = {
    async instantiate(path: unknown, imports: WebAssembly.Imports) {
      if (typeof path !== "string") throw new Error("only a path is allowed");
      loaded.push(path);
      const bytes = await Bun.file(join(dir, path)).bytes();
      const code = path.endsWith(".br") ? new Uint8Array(brotliDecompressSync(bytes)) : bytes;
      return WebAssembly.instantiate(code, imports);
    },
  };
  const runtime = await Bun.file(join(dir, "subpackages/runtime/game.js")).text();
  const known = {
    loadSubpackage({ name, success }: { name: string; success(): void }) {
      expect(name).toBe("runtime");
      execute(runtime);
      success();
    },
    getPerformance: () => performance,
    getWindowInfo: () => ({ windowWidth: 800, windowHeight: 400, pixelRatio: 2 }),
    getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 400, pixelRatio: 2 }),
  };
  const host = new Proxy(known, { get: (of, key) => Reflect.get(of, key) ?? (() => ({})) });
  const script = await Bun.file(join(dir, "game.js")).text();
  const names = target === "wechat" ? ["wx", "WXWebAssembly"] : ["tt", "TTWebAssembly"];
  const Native = globalThis.TextDecoder;
  Reflect.deleteProperty(globalThis, "TextDecoder");
  function execute(code: string) {
    // oxlint-disable-next-line no-new-func, typescript/no-implied-eval
    new Function(...names, "WebAssembly", "requestAnimationFrame", code)(
      host,
      wasm,
      undefined,
      () => 0,
    );
  }
  try {
    execute(script);
    // oxlint-disable-next-line no-eval
    return { outcome: await (0, eval)(READ_OUTCOME), loaded };
  } finally {
    globalThis.TextDecoder = Native;
    Reflect.deleteProperty(globalThis, "ballOutcome");
  }
}

async function runPage(dir: string): Promise<{ outcome: Outcome; loaded: string[] }> {
  const loaded: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname.slice(1) || "index.html";
      const file = Bun.file(join(dir, path));
      if (!(await file.exists())) return new Response("Not Found", { status: 404 });
      if (path.endsWith(".wasm")) loaded.push(path);
      return new Response(file);
    },
  });
  try {
    const view = await openWebView({ width: 300, height: 200 });
    try {
      await view.navigate(server.url.href);
      return { outcome: (await view.evaluate(READ_OUTCOME)) as Outcome, loaded };
    } finally {
      view.close();
    }
  } finally {
    await server.stop(true);
  }
}

test("builds for the web, WeChat and Douyin load Rapier from their own file and compute what this process does", async () => {
  const expected = fallingBall(backendOf(newInstance()));
  expect(expected.y).toBeCloseTo(180, 1);
  const outputs = await buildTargets("used", USES, ["web", "wechat", "douyin"]);
  for (const { target, files, outDir } of outputs) {
    const wasm = files.map(({ path }) => path).filter((path) => path.includes(".wasm"));
    expect(wasm).toHaveLength(1);
    const run = target === "web" ? runPage(outDir) : runMiniGame(target, outDir);
    expect(await run).toEqual({ outcome: expected, loaded: wasm });
  }
});

test("a game that does not use Rapier does not ship its WASM, even if it imports the package", async () => {
  const outputs = await buildTargets("unused", ONLY_IMPORTS, ["web", "wechat", "douyin"]);
  for (const { files } of outputs) {
    expect(files.filter(({ path }) => path.includes("wasm"))).toEqual([]);
  }
});
