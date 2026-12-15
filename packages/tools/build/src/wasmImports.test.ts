import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { headlessPlatform } from "@takten/platform/headless";
import { createHostEffect } from "@takten/tools-host";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { bundleCode, BuildServiceKey, buildTools, runHeadless, startDevServer } from "./index";
import { withAssetPaths } from "./runtime/assetPaths";

setDefaultTimeout(60_000);

let temp: string;
const scopes: Scope.Closeable[] = [];
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-wasm-test-"));
});
// The tools of a project watch it: they end with its test.
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
afterAll(() => rm(temp, { recursive: true, force: true }));

/** (module (func (export "eggs") (result i32) i32.const 12)) */
const WASM = Uint8Array.from(
  [
    [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    [1, 5, 1, 0x60, 0, 1, 0x7f],
    [3, 2, 1, 0],
    [7, 8, 1, 4, 0x65, 0x67, 0x67, 0x73, 0, 0],
    [10, 6, 1, 4, 0, 0x41, 12, 0x0b],
  ].flat(),
);

/** The game's own code and packages it has installed, each with a file `physics.wasm`. */
async function newProject(name: string, game: string, packages: readonly string[] = ["physics"]) {
  const root = join(temp, name);
  const files: Record<string, string | Uint8Array> = {
    "takten.json": JSON.stringify({ name }),
    "src/main.ts": `import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { Effect, Layer } from "effect";
export const inputs = [];
${game}`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`,
    "scenes/main.scene": `{"entities":{}}`,
  };
  for (const pkg of packages) {
    const dir = `node_modules/${pkg}`;
    files[`${dir}/package.json`] = JSON.stringify({ name: pkg, main: "i.js", sideEffects: false });
    files[`${dir}/i.js`] = `import file from "./physics.wasm";
import { Effect } from "effect";
export const load = (platform) => Effect.map(platform.loadWasm(file), (w) => w.exports.eggs());`;
    files[`${dir}/physics.wasm`] = WASM;
  }
  for (const [path, content] of Object.entries(files)) await Bun.write(join(root, path), content);
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  return Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* host.project.open(root);
      const build = yield* host.service(BuildServiceKey);
      return { host, build };
    }).pipe(Scope.provide(scope)),
  );
}

const USES = `import { load } from "physics";
export const configure = (options) =>
  Effect.succeed(
    createApp(options).use({
      name: "physics",
      build: (b) =>
        b.layer(
          Layer.effectDiscard(
            Effect.gen(function* () {
              const platform = yield* Platform;
              globalThis.__eggs = yield* load(platform);
            }),
          ),
        ),
    }),
  );`;

test("a package's WASM ships in the main package if the game uses it", async () => {
  const { build } = await newProject("used", USES);
  for (const [target, path] of [
    ["wechat", "assets/wasm/physics.wasm"],
    ["douyin", "assets/wasm/physics.wasm.br"],
    ["web", expect.stringMatching(/^assets\/wasm\/physics\.[0-9a-f]{8}\.wasm$/)],
  ] as const) {
    const { files, outDir } = await Effect.runPromise(build.run(target));
    const found = files.filter((file) => file.path.includes("wasm"));
    // The size report and the checks see it like any other file.
    expect(found).toEqual([
      {
        path,
        asset: "wasm/physics.wasm",
        bytes: expect.any(Number),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
    const [file] = found;
    if (!file) throw new Error("unreachable");
    const bytes = await Bun.file(join(outDir, file.path)).bytes();
    expect(target === "douyin" ? new Uint8Array(brotliDecompressSync(bytes)) : bytes).toEqual(WASM);
    expect(file.bytes).toBe(bytes.length);
    const scripts = files.filter(({ path }) => path.endsWith(".js"));
    const code = await Promise.all(scripts.map((s) => Bun.file(join(outDir, s.path)).text()));
    // On Douyin the platform adds ".br".
    expect(code.join()).toContain(file.path.replace(/\.br$/, ""));
  }
});

test("a game that only imports the package does not ship it", async () => {
  const { build } = await newProject(
    "unused",
    `import { load } from "physics";\nexport const configure = (options) => Effect.succeed(createApp(options));`,
  );
  for (const target of ["web", "wechat"] as const) {
    const { files } = await Effect.runPromise(build.run(target));
    expect(files.filter((file) => file.path.includes("wasm"))).toEqual([]);
  }
});

test("takten run and takten dev load it too", async () => {
  const { host } = await newProject("loose", USES);
  await Effect.runPromise(runHeadless(host, { steps: 1 }));
  expect((globalThis as { __eggs?: number }).__eggs).toBe(12);

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startDevServer(host, {
          port: 0,
          hostname: "localhost",
          onError: (error) => {
            throw error;
          },
        });
        yield* Effect.tryPromise({
          try: async () => {
            expect((await fetch(server.url)).status).toBe(200);
            const response = await fetch(new URL("code/wasm/physics.wasm", server.url));
            expect(await response.bytes()).toEqual(WASM);
          },
          catch: (cause) => cause,
        });
      }),
    ),
  );
});

test("two files with one name are an error that names both", async () => {
  const { build } = await newProject(
    "twice",
    `import { load } from "physics";
import { load as other } from "other-physics";
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    void load(platform);
    void other(platform);
    return createApp(options);
  });`,
    ["physics", "other-physics"],
  );
  await expect(Effect.runPromise(build.run("web"))).rejects.toThrow(
    /physics\.wasm.*physics\.wasm.*same name/,
  );
});

test("bundleCode with externalEngine resolves engine-owned box2d and rapier WASM paths without leaking unimported ones", async () => {
  const { host } = await newProject(
    "external-engine-wasm",
    `import { box2dPhysics2d } from "@takten/physics2d-box2d";
export const configure = (options) => {
  void box2dPhysics2d;
  return Effect.succeed(createApp(options));
};`,
  );
  const project = await Effect.runPromise(host.project.current);
  const box2dWasm = realpathSync(
    resolve(import.meta.dir, "../../../backends/physics2d-box2d/box2d.wasm"),
  );
  const rapierWasm = realpathSync(
    Bun.resolveSync(
      "@dimforge/rapier2d-deterministic/rapier_wasm2d_bg.wasm",
      resolve(import.meta.dir, "../../../backends/physics2d-rapier/src"),
    ),
  );

  const box2dBundle = await bundleCode(
    project,
    "headless",
    `import * as game from ${JSON.stringify(project.entry)};\nexport { game };`,
    { externalEngine: true, splitting: false },
  );
  expect([...box2dBundle.wasm.entries()]).toEqual([[box2dWasm, box2dWasm]]);

  await Bun.write(
    project.entry,
    `import { createApp } from "@takten/core";
import { rapierPhysics2d } from "@takten/physics2d-rapier";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => {
  void rapierPhysics2d;
  return Effect.succeed(createApp(options));
};`,
  );
  const rapierBundle = await bundleCode(
    project,
    "headless",
    `import * as game from ${JSON.stringify(project.entry)};\nexport { game };`,
    { externalEngine: true, splitting: false },
  );
  expect([...rapierBundle.wasm.entries()]).toEqual([[rapierWasm, rapierWasm]]);
});

test("withAssetPaths still rejects path traversal and outside absolute paths (including .wasm)", async () => {
  const scope = Scope.makeUnsafe();
  try {
    const context = await Effect.runPromise(
      Layer.buildWithScope(headlessPlatform({ readFile: async () => WASM }), scope),
    );
    const { Platform } = await import("@takten/platform");
    const base = Context.get(context, Platform);
    const allowedWasm = realpathSync(
      resolve(import.meta.dir, "../../../backends/physics2d-box2d/box2d.wasm"),
    );
    const located = withAssetPaths(base, {
      files: { [allowedWasm]: allowedWasm, "assets-ok.wasm": "assets-ok.wasm" },
      regions: {},
    });

    await expect(Effect.runPromise(located.loadWasm("../outside.wasm", {}))).rejects.toThrow(
      /is not in the project's assets folder/,
    );
    await expect(
      Effect.runPromise(located.loadWasm("/tmp/arbitrary-outside.wasm", {})),
    ).rejects.toThrow(/is not in the project's assets folder/);
    await expect(Effect.runPromise(located.fetchBytes("../../etc/passwd"))).rejects.toThrow(
      /is not in the project's assets folder/,
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
