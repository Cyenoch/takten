import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { brotliDecompressSync } from "node:zlib";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";
import { Platform } from "@takten/platform";
import { Workers, workersPlatform } from "@takten/platform/workers";
import { headlessPlatform } from "@takten/platform/headless";
import { catchUpAfterActivity, createHostEffect, ENGINE_ROOT } from "@takten/tools-host";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import {
  bundleCode,
  hashCode,
  BuildServiceKey,
  buildTools,
  NATIVE_HOST_LIB_ENV,
  nativeHostLibraryName,
  replayHeadless,
  runHeadless,
  startDevServer,
} from "./index";
import { openReplay } from "./headless";
import { buildDevPage } from "./devPage";
import { buildIdOf, bundleLoose, bundleServer, gameEntry, NO_BUILD_ID } from "./bundle";
import { documentsModule } from "./projectTypes";
import { bundleCloudflareWorker } from "./cloudflare";
import { createTestGame } from "./testing";
import { withAssetPaths } from "./runtime/assetPaths";

setDefaultTimeout(60_000);

let temp: string;
const scopes: Scope.Closeable[] = [];
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-wasm-test-"));
  await symlink(resolve(import.meta.dir, "../node_modules"), join(temp, "node_modules"));
});
// The tools of a project watch it: they end with its test.
afterEach(async () => {
  Reflect.deleteProperty(globalThis, "__eggs");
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
async function newProject(
  name: string,
  game: string,
  packages: readonly string[] = ["physics"],
  config: object = {},
) {
  const root = join(temp, name);
  const files: Record<string, string | Uint8Array> = {
    "takten.json": JSON.stringify({ name, ...config }),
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

const placement = (config: object) => ({ plugins: [{ use: "@takten/build/subpackages", config }] });
const key = "wasm/physics.wasm";

async function boot(target: "wechat" | "douyin", dir: string) {
  const calls: string[] = [];
  const result = Promise.withResolvers<number>();
  const view = { windowWidth: 800, windowHeight: 400, pixelRatio: 2 };
  const api = {
    getWindowInfo: () => view,
    getSystemInfoSync: () => view,
    getPerformance: () => performance,
    loadSubpackage({
      name,
      success,
      fail,
    }: {
      name: string;
      success(): void;
      fail(error: { errMsg: string }): void;
    }) {
      if (name === "runtime") {
        runInContext(readFileSync(join(dir, "subpackages/runtime/game.js"), "utf8"), globals);
        return success();
      }
      calls.push(name);
      if (calls.length === 1) fail({ errMsg: "timeout" });
      else success();
    },
    showModal({ content }: { content: string }) {
      result.reject(new Error(content));
    },
  };
  const host = new Proxy(api, { get: (o, property) => Reflect.get(o, property) ?? (() => ({})) });
  const globals = createContext(
    {
      [target === "wechat" ? "wx" : "tt"]: host,
      [target === "wechat" ? "WXWebAssembly" : "TTWebAssembly"]: {
        async instantiate(path: string, imports: WebAssembly.Imports) {
          calls.push(path);
          const bytes = await Bun.file(join(dir, path)).bytes();
          return WebAssembly.instantiate(
            path.endsWith(".br") ? new Uint8Array(brotliDecompressSync(bytes)) : bytes,
            imports,
          );
        },
      },
      set __eggs(value: number) {
        result.resolve(value);
      },
      setTimeout,
      clearTimeout,
      requestAnimationFrame: () => 0,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  runInContext(await Bun.file(join(dir, "game.js")).text(), globals);
  expect(await result.promise).toBe(12);
  return calls;
}

test("only the selected host publishes the imported module in its dedicated package", async () => {
  const { build } = await newProject(
    "placed",
    USES,
    undefined,
    placement({
      wasm: { wechat: { physics: [key] }, douyin: { solver: [key] } },
      budgets: { physics: 1 },
    }),
  );
  for (const [target, name, field, suffix] of [
    ["wechat", "physics", "subpackages", ""],
    ["douyin", "solver", "subPackages", ".br"],
  ] as const) {
    const report = await Effect.runPromise(build.run(target));
    const root = "subpackages/" + name + "/";
    const { outDir, files } = report;
    expect((await Bun.file(join(outDir, "game.json")).json())[field]).toEqual([
      { name: "runtime", root: "subpackages/runtime/" },
      { name, root },
    ]);
    expect(files.filter((f) => f.path.includes(".wasm"))).toEqual([
      expect.objectContaining({ path: root + key + suffix, asset: key }),
    ]);
    expect(await boot(target, outDir)).toEqual([name, name, root + key + suffix]);
    expect(report.warnings.some((w) => w.message.includes('subpackage "physics"'))).toBe(
      target === "wechat",
    );
    const bytes = await Bun.file(join(outDir, root + key + suffix)).bytes();
    expect(suffix ? new Uint8Array(brotliDecompressSync(bytes)) : bytes).toEqual(WASM);
    expect(await Bun.file(join(outDir, root, "game.js")).text()).toContain("use strict");
    expect(report.packageSizes.map((size) => size.package)).toEqual([
      "main",
      ...[name, "runtime"].sort(),
      "total",
    ]);
    expect(report.packageSizes[0]?.limit).toBe(4 * 1024 * 1024);
    expect(report.packageSizes.find((size) => size.package === name)?.used).toBe(
      bytes.length + Bun.file(join(outDir, root, "game.js")).size,
    );
    expect(report.packageSizes.at(-1)?.used).toBe(files.reduce((sum, file) => sum + file.bytes, 0));
  }
  const web = await Effect.runPromise(build.run("web"));
  await Effect.runPromise(build.generate());
  const schema = await Bun.file(join(web.project.root, ".takten/takten.schema.json")).text();
  expect(schema).toContain("wasm/physics.wasm");
  expect(web.files.find((f) => f.asset === key)?.path).toMatch(/^assets\/wasm\/physics\./);
});

test("absent and tree-shaken keys fail on the selected target even when the script mentions the key", async () => {
  const { build } = await newProject(
    "unassigned",
    `import { load } from "physics";
  export const configure = (options) => {
    globalThis.note = "wasm/physics.wasm";
    return Effect.succeed(createApp(options));
  };`,
    undefined,
    placement({ wasm: { wechat: { physics: [key] } } }),
  );
  await expect(Effect.runPromise(build.run("wechat"))).rejects.toThrow(
    /wechat.*physics.*wasm\/physics.wasm.*does not use/,
  );
  const report = await Effect.runPromise(build.run("douyin"));
  expect(report.packageSizes.map((item) => item.package)).toEqual(["main", "runtime", "total"]);
  expect(report.packageSizes[0]?.limit).toBe(4 * 1024 * 1024);
  expect(report.files.some((file) => file.path.includes(".wasm"))).toBe(false);
});

test("rejects invalid or conflicting imported module assignments", async () => {
  const invalid = [
    { wechat: {} },
    { wechat: { physics: [] } },
    { wechat: { physics: ["physics.wasm"] } },
    { wechat: { physics: ["wasm/*.wasm"] } },
    { wechat: { physics: ["wasm/../physics.wasm"] } },
    { wechat: { main: [key] } },
    { wechat: { total: [key] } },
    { web: { physics: [key] } },
  ];
  for (const [i, wasm] of invalid.entries()) {
    await expect(newProject("bad-" + i, USES, undefined, placement({ wasm }))).rejects.toThrow(
      /config.wasm/,
    );
  }
  for (const [i, config] of [
    placement({ wasm: { wechat: { physics: [key, key] } } }),
    placement({ wasm: { wechat: { physics: [key], other: [key] } } }),
    placement({ wasm: { wechat: { physics: [key] } }, entries: { physics: "src/main.ts" } }),
    {
      ...placement({ wasm: { wechat: { physics: [key] } } }),
      subpackages: { physics: ["unused/**"] },
    },
    {
      ...placement({ wasm: { wechat: { physics: [key] } } }),
      subpackages: { physics: { remote: true, assets: ["a/*"] } },
      remoteUrl: "https://cdn.example.com/",
    },
  ].entries()) {
    const { build } = await newProject("conflict-" + i, USES, undefined, config);
    await expect(Effect.runPromise(build.run("wechat"))).rejects.toThrow(
      /wechat.*(duplicate WASM|dedicated local)/,
    );
  }
});

test("a failed subpackage limit leaves the last successful release intact", async () => {
  const { build, host } = await newProject(
    "limited",
    USES,
    undefined,
    placement({ wasm: { wechat: { physics: [key] } }, limits: { physics: 100 } }),
  );
  const { outDir } = await Effect.runPromise(build.run("wechat"));
  const script = await Bun.file(join(outDir, "game.js")).bytes();
  const project = await Effect.runPromise(host.project.current);
  await Bun.write(join(project.root, "node_modules/physics/physics.wasm"), new Uint8Array(120));
  await expect(Effect.runPromise(build.run("wechat"))).rejects.toThrow(
    /subpackage "physics".*wechat limit 100 B/,
  );
  expect(await Bun.file(join(outDir, "game.js")).bytes()).toEqual(script);
  expect(await Bun.file(join(outDir, "subpackages/physics", key)).bytes()).toEqual(WASM);
});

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
  const project = await Effect.runPromise(host.project.current);
  const { hash } = await hashCode(project);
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
            const response = await fetch(new URL(`code/${hash}/wasm/physics.wasm`, server.url));
            expect(await response.bytes()).toEqual(WASM);
          },
          catch: (cause) => cause,
        });
      }),
    ),
  );
});

test("publishing loose paths keeps the code and WASM discovered together", async () => {
  const { host, build } = await newProject("during-publication", USES);
  const documents = await Effect.runPromise(build.generate());
  const project = await Effect.runPromise(host.project.current);
  const file = realpathSync(join(project.root, "node_modules/physics/physics.wasm"));
  const replace = (path: string) => {
    writeFileSync(file, new Uint8Array(0));
    writeFileSync(project.entry, "throw new Error('new generation')");
    return path;
  };
  const bundled = await bundleLoose(
    project,
    "headless",
    { files: {}, regions: {} },
    replace,
    (published) => gameEntry(project, "headless", published),
    { modules: documents.modules },
  );
  expect(bundled.read.get(file)).toEqual(WASM);
  expect(await bundled.entry.text()).not.toContain("new generation");
});

test("a frozen build and replay use the identified module after a same-name replacement", async () => {
  const { host, build } = await newProject(
    "replacement",
    USES,
    undefined,
    placement({ wasm: { wechat: { physics: [key] } } }),
  );
  const project = await Effect.runPromise(host.project.current);
  const file = realpathSync(join(project.root, "node_modules/physics/physics.wasm"));
  await Bun.write(
    join(project.root, "tsconfig.json"),
    JSON.stringify({ extends: "./.takten/tsconfig.json" }),
  );
  const recording = await Effect.runPromise(runHeadless(host, { steps: 1, record: true }));
  const player = await Effect.runPromise(openReplay(host, recording.recording!));
  expect((await Effect.runPromise(player.play())).verdict).toBe("verified");
  const firstGame = await createTestGame(project.root);
  await firstGame.close();
  expect(Reflect.get(globalThis, "__eggs")).toBe(12);
  const before = await hashCode(project);
  const first = await Effect.runPromise(build.run("wechat"));
  const changed = WASM.slice();
  changed[changed.length - 2] = 13;
  await Bun.write(file, changed);
  const replay = await Effect.runPromise(replayHeadless(host, recording.recording!));
  expect(replay).toMatchObject({ verdict: "incompatible", field: "codeHash" });
  expect(Reflect.get(globalThis, "__eggs")).toBe(13);
  expect((await Effect.runPromise(player.play())).verdict).toBe("verified");
  expect(Reflect.get(globalThis, "__eggs")).toBe(12);
  Reflect.deleteProperty(globalThis, "__eggs");
  const cached = await createTestGame(project.root);
  await cached.close();
  expect(Reflect.get(globalThis, "__eggs")).toBe(12);
  const frozen = await hashCode(project, before.files);
  const current = await hashCode(project);
  expect(frozen.hash).toBe(before.hash);
  expect(current.hash).not.toBe(before.hash);
  const reloaded = await bundleCode(
    project,
    "headless",
    "export {configure} from " + JSON.stringify(project.entry),
    { files: frozen.files },
  );
  expect(reloaded.read.get(file)).toEqual(WASM);
  expect(current.files.get(file)).toEqual(changed);
  const next = await Effect.runPromise(build.run("wechat"));
  expect(next.buildId).not.toBe(first.buildId);
  expect(await Bun.file(join(next.outDir, "subpackages/physics", key)).bytes()).toEqual(changed);
});

test("native release ID uses frozen imports and the final effect preload list", async () => {
  const { host, build } = await newProject("native-preloads", USES);
  const project = await Effect.runPromise(host.project.current);
  const documents = await Effect.runPromise(build.generate(undefined, "native"));
  const modules = new Map(documents.modules);
  const source = gameEntry(project, "native", { files: {}, regions: {} });
  const discovery = await bundleCode(project, "native", source, {
    modules,
    keepRead: true,
    buildId: NO_BUILD_ID,
  });
  const inputs = { files: discovery.read, imports: discovery.imports };
  const id = () => buildIdOf(project, "native", [source], inputs, modules);
  const initial = await id();
  const changed = WASM.slice();
  changed[changed.length - 2] = 13;
  await Bun.write(join(project.root, "node_modules/physics/physics.wasm"), changed);
  expect(await id()).toBe(initial);
  expect(await buildIdOf(project, "native", [source], {}, modules)).not.toBe(initial);
  modules.set(
    "documents",
    documentsModule(
      documents.data,
      {
        ...documents,
        playedByCode: [{ kind: "vfx", path: "spark.vfx.json" }],
      },
      "native",
    ),
  );
  expect(await id()).not.toBe(initial);
});

test.skipIf(
  !existsSync(
    process.env[NATIVE_HOST_LIB_ENV] ??
      join(ENGINE_ROOT, "native-host/target/release", nativeHostLibraryName()),
  ),
)(
  "native release ID follows published scenes, assets, dynamic code and embedded WASM across directories",
  async () => {
    const setup = async (dir: string) => {
      const scene = "scenes/later.scene";
      const { build, host } = await newProject(
        dir,
        `import file from "./solver.wasm";
export const configure = (options: import("@takten/core").AppOptions) => Effect.succeed(createApp(options));
export async function read() {
  if (import.meta.env.BUILD_ID === "dev") return;
  return [import.meta.env.BUILD_ID, file, (await import("./later")).value];
}
void read();`,
        [],
        { name: "NativeId", subpackages: { later: { assets: [], scenes: [scene] } } },
      );
      const { root } = await Effect.runPromise(host.project.current);
      const write = (path: string, data: string | Uint8Array) => Bun.write(join(root, path), data);
      await write("tsconfig.json", '{"extends":"./.takten/tsconfig.json"}');
      await write("src/later.ts", 'export const value = "web";');
      await write("src/later.native.ts", 'export const value = "first";');
      await write("src/solver.wasm", WASM);
      await write(scene, '{"entities":{"one":{}}}');
      await write("assets/story.txt", "chapter 1");
      await Effect.runPromise(build.ensureTypes());
      const release = async () => {
        const { outDir, buildId, files } = await Effect.runPromise(build.run("native"));
        const manifest = await Bun.file(join(outDir, "native.json")).json();
        expect(manifest.buildId).toBe(buildId);
        expect(files.some((file) => file.path.endsWith(".wasm"))).toBe(false);
        const bytes = await Bun.file(join(outDir, manifest.executable)).bytes();
        expect(Buffer.from(bytes).includes(buildId)).toBe(true);
        return buildId;
      };
      return { write, release, scene };
    };
    const { write, release, scene } = await setup("native-one");
    const first = await release();
    expect(await (await setup("another/place")).release()).toBe(first);
    await write("assets/story.txt", "chapter 2");
    const media = await release();
    expect(media).not.toBe(first);
    await write(scene, '{"entities":{"two":{}}}');
    const data = await release();
    expect(data).not.toBe(media);
    await write("src/later.native.ts", 'export const value = "second";');
    const code = await release();
    expect(code).not.toBe(data);
    const changed = WASM.slice();
    changed[changed.length - 2] = 13;
    await write("src/solver.wasm", changed);
    expect(await release()).not.toBe(code);
  },
);

test("server AOT and precompiled Workers bind the published binary to the release ID", async () => {
  const entry = "src/server/main.ts";
  const workerEntry = "src/server/worker.ts";
  const { host, build } = await newProject("solver-server", USES, undefined, {
    server: { entry, workerEntry },
    targets: { cloudflare: { mode: "worker" } },
  });
  const project = await Effect.runPromise(host.project.current);
  const modulePath = join(project.root, "src/server/physics.wasm");
  await Bun.write(
    join(project.root, entry),
    `import file from "./physics.wasm";
import { headlessPlatform, Headless } from "@takten/platform/headless";
import { Effect } from "effect";
const result = await Effect.runPromise(Effect.gen(function* () {
  const platform = yield* Headless;
  const instance = yield* platform.loadWasm(file);
  return (instance.exports.eggs as () => number)();
}).pipe(Effect.provide(headlessPlatform({ readFile: path => Bun.file(path).bytes() }))));
console.log(JSON.stringify([import.meta.env.BUILD_ID, result]));`,
  );
  await Bun.write(
    join(project.root, workerEntry),
    `import module from "./physics.wasm";
export default { fetch() { return new Response(import.meta.env.BUILD_ID + new WebAssembly.Instance(module).exports.eggs()); } };`,
  );
  const serverIds = new Set<string>();
  const workerIds = new Set<string>();
  for (const value of [12, 13]) {
    const bytes = WASM.slice();
    bytes[bytes.length - 2] = value;
    await Bun.write(modulePath, bytes);
    const server = await Effect.runPromise(build.runServer("server", undefined, { aot: true }));
    const worker = await Effect.runPromise(build.run("cloudflare"));
    serverIds.add(server.buildId);
    workerIds.add(worker.buildId);
    const script = await Bun.file(join(worker.outDir, "worker.js")).text();
    expect(script).toContain("./" + key);
    expect(script).toContain(worker.buildId);
    const published = await Bun.file(join(worker.outDir, key)).bytes();
    expect(published).toEqual(bytes);
    const module = new WebAssembly.Module(published);
    const loaded = await Effect.runPromise(
      Effect.gen(function* () {
        const platform = yield* Workers;
        return yield* platform.loadWasm(module);
      }).pipe(Effect.provide(workersPlatform())),
    );
    expect((loaded.exports.eggs as () => number)()).toBe(value);
    await rm(modulePath);
    const manifest = await Bun.file(join(server.outDir, "server.json")).json();
    const run = Bun.spawnSync([join(server.outDir, manifest.script)], { cwd: server.outDir });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toEqual([server.buildId, value]);
  }
  expect(serverIds.size).toBe(2);
  expect(workerIds.size).toBe(2);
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
  expect(rapierBundle.inputs).toContain(rapierWasm);
  expect(rapierBundle.read.get(rapierWasm)).toEqual(await Bun.file(rapierWasm).bytes());
  const frozen = await bundleCode(
    project,
    "headless",
    "export {configure} from " + JSON.stringify(project.entry),
    {
      externalEngine: true,
      files: new Map([[rapierWasm, WASM]]),
    },
  );
  expect(frozen.read.get(rapierWasm)).toEqual(WASM);
});

test("headless games reject a different collision catalog before starting Rapier", async () => {
  const { host } = await newProject(
    "headless-geometry",
    `
import { transformPlugin } from "@takten/transform";
import { physics3dPlugin, geometryCatalog3D } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
const geometry = geometryCatalog3D([{name:"pier", kind:"hull", vertices:[0,0,0, 1,0,0, 0,1,0, 0,0,1]}]);
export const configure = (options) => Effect.succeed(createApp(options).use(transformPlugin)
  .use(physics3dPlugin({geometry, backend:rapierPhysics3d()}))); `,
  );
  const project = await Effect.runPromise(host.project.current);
  await Bun.write(
    join(project.root, "src/authoring.ts"),
    `
import { ComponentRegistry } from "@takten/scene";
import { geometryCatalog3D } from "@takten/physics3d";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { authoring as transforms } from "@takten/transform/authoring";
const geometry = geometryCatalog3D([{name:"pier", kind:"hull", vertices:[0,0,0, 1,0,0, 0,1,0, 0,0,2]}]);
export const registry = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(transforms, physics3dAuthoring(geometry));`,
  );
  const mismatch =
    'headless: collision geometry mismatch at index 0 between src/authoring.ts "pier" and src/main.ts "pier"';
  await expect(Effect.runPromise(runHeadless(host, { steps: 1 }))).rejects.toThrow(mismatch);
  await expect(createTestGame(project.root)).rejects.toThrow(mismatch);
});

test("the pinned Rapier identity rejects a valid replacement module at every bundle boundary", async () => {
  const { host } = await newProject(
    "rapier3d-identity",
    'export {rapierPhysics3d} from "@takten/physics3d-rapier";',
  );
  const project = await Effect.runPromise(host.project.current);
  const file = realpathSync(
    resolve(import.meta.dir, "../../../backends/physics3d-rapier", rapier3dIdentity.module),
  );
  const original = await Bun.file(file).bytes();
  const changed = new Uint8Array(original.length + 4);
  changed.set(original);
  changed.set([0, 2, 1, 65], original.length);
  expect(WebAssembly.validate(changed)).toBeTrue();
  const files = new Map([[file, changed]]);
  const source = "export * from " + JSON.stringify(project.entry);
  const error = /Rapier .* WASM SHA-256 mismatch/;
  for (const externalEngine of [true, false])
    await expect(
      bundleCode(project, "headless", source, { files, externalEngine }),
    ).rejects.toThrow(error);
  await expect(bundleCode(project, "wechat", source, { files })).rejects.toThrow(error);
  await expect(bundleServer(project, "server", project.entry, { files })).rejects.toThrow(error);
  await expect(bundleCloudflareWorker(project, project.entry, { files })).rejects.toThrow(error);
  const unused = await bundleCode(project, "web", "export const value = 1", { files });
  expect(unused.wasm.size).toBe(0);
});

test("withAssetPaths still rejects path traversal and outside absolute paths (including .wasm)", async () => {
  const scope = Scope.makeUnsafe();
  try {
    const context = await Effect.runPromise(
      Layer.buildWithScope(headlessPlatform({ readFile: async () => WASM }), scope),
    );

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

test("a Web override with an independent spatial view and physics replays the dev code identity", async () => {
  const { host, build } = await newProject(
    "spatial-override",
    `
import { assetsPlugin } from "@takten/assets";
import { transformPlugin } from "@takten/transform";
import { cameraPlugin } from "@takten/camera";
import { spritePlugin } from "@takten/sprite";
import { graphics3D } from "@takten/graphics3d";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { max } from "./launch";
export const configure = (options) => Effect.map(Platform, platform =>
  createApp({...options, maxEntities:max, presentationEntities:16})
    .use(transformPlugin).use(assetsPlugin).use(spritePlugin).use(cameraPlugin)
    .use(graphics3D({storage:"presentation"}))
    .use(physics3dPlugin({backend:rapierPhysics3d()}))
    .use(platform.name === "headless" ? headlessRender({platform}) : pixiRender()));
`,
    [],
  );
  const project = await Effect.runPromise(host.project.current);
  await Bun.write(join(project.root, "src/launch.ts"), "export const max = 16");
  await Bun.write(join(project.root, "src/launch.web.ts"), "export const max = 8 * 2");
  const web = await Effect.runPromise(build.run("web"));
  const solver = web.files.find((file) => file.path.endsWith(".wasm"))!;
  const bytes = await Bun.file(join(web.outDir, solver.path)).bytes();
  expect(Bun.SHA256.hash(bytes, "hex")).toBe(rapier3dIdentity.sha256);
  const page = await Effect.runPromise(buildDevPage(host, ""));
  const run = await Effect.runPromise(runHeadless(host, { steps: 4, record: true }));
  const opened = await Effect.runPromise(openReplay(host, run.recording!));
  const key = [...page.code.keys()].find((key) => key.endsWith(".wasm"));
  expect(key?.split("/")[0]).toBe(opened.parsed.recording.codeHash);
  expect(await Effect.runPromise(replayHeadless(host, run.recording!))).toMatchObject({
    verdict: "verified",
  });
});

test("a Web-only dynamic WASM import keeps dev URLs and replay versions isolated", async () => {
  const { host } = await newProject(
    "web-conditional",
    `if (import.meta.env.PLATFORM === "web") {
       globalThis.testLoad = () => import("./browser.wasm");
     }
     export const configure = (options) => Effect.succeed(createApp(options));`,
    [],
  );
  const project = await Effect.runPromise(host.project.current);
  const file = join(project.root, "src/browser.wasm");
  await Bun.write(file, WASM);
  const run = await Effect.runPromise(runHeadless(host, { steps: 1, record: true }));
  const before = await hashCode(project);
  const replay = await Effect.runPromise(openReplay(host, run.recording!));
  expect(replay.parsed.recording.codeHash).toBe(before.hash);
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const server = await Effect.runPromise(
    startDevServer(host, {
      port: 0,
      hostname: "localhost",
      watchEngine: false,
      onError(error) {
        throw error;
      },
    }).pipe(Scope.provide(scope)),
  );
  const get = (path: string) => fetch(new URL(path, server.url));
  const modulePath = async () => {
    const page = await (await get("/")).text();
    const script = /src="(\.\/code\/[^"]+)"/.exec(page)?.[1];
    if (!script) throw new Error("missing dev script");
    const source = await (await get(script)).text();
    const path = /code\/([0-9a-f]+)\/wasm\/browser\.wasm/.exec(source);
    if (!path) throw new Error("missing Web-only WASM URL");
    expect(/\bcodeHash"?:\s*"([0-9a-f]{16})"/.exec(source)?.[1]).toBe(path[1]);
    return path[0];
  };
  const first = await modulePath();
  expect(first).toBe(`code/${before.hash}/wasm/browser.wasm`);
  expect(await (await get(first)).bytes()).toEqual(WASM);
  const events = (await get("/_engine/events"))
    .body!.pipeThrough(new TextDecoderStream())
    .getReader();
  try {
    expect((await events.read()).value).toContain("connected");
    const changed = WASM.slice();
    changed[changed.length - 2] = 13;
    await Bun.write(file, changed);
    // This process owns the save, which can fall outside the macOS watcher's initial scans.
    catchUpAfterActivity();
    expect((await events.read()).value).toContain("data: {}");
    const second = await modulePath();
    expect(await (await get(first)).bytes()).toEqual(WASM);
    expect(await (await get(second)).bytes()).toEqual(changed);
    expect(second).not.toBe(first);
    expect(second).toBe(`code/${(await hashCode(project)).hash}/wasm/browser.wasm`);
    expect((await hashCode(project, before.files)).hash).toBe(before.hash);
    expect(await Effect.runPromise(replayHeadless(host, run.recording!))).toMatchObject({
      verdict: "incompatible",
      field: "codeHash",
    });
  } finally {
    await events.cancel();
  }
});

test("same-name platform binaries cannot exchange bytes under the same replay version", async () => {
  const { host } = await newProject(
    "platform-wasm",
    `if (import.meta.env.PLATFORM === "web") {
       globalThis.testLoad = () => import("./web/engine.wasm");
     } else {
       globalThis.testLoad = () => import("./headless/engine.wasm");
     }
     export const configure = (options) => Effect.succeed(createApp(options));`,
    [],
  );
  const project = await Effect.runPromise(host.project.current);
  const web = join(project.root, "src/web/engine.wasm");
  const headless = join(project.root, "src/headless/engine.wasm");
  const changed = WASM.slice();
  changed[changed.length - 2] = 13;
  await Bun.write(web, WASM);
  await Bun.write(headless, changed);
  const before = await hashCode(project);
  await Bun.write(web, changed);
  await Bun.write(headless, WASM);
  expect((await hashCode(project)).hash).not.toBe(before.hash);
});

test("development, JS and AOT rooms use the selected layout and verified server inputs", async () => {
  const entry = "src/server/main.ts";
  const { host, build } = await newProject("prepared", USES, undefined, {
    server: { entry },
    subpackages: { rooms: { scenes: ["rooms/cave.scene"] } },
  });
  const { root } = await Effect.runPromise(host.project.current);
  await Bun.write(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: "./.takten/tsconfig.json" }),
  );
  const solver = join(root, "src/server/solver.wasm");
  const layout = join(root, "src/server/layout.dat");
  await Bun.write(solver, WASM);
  await Bun.write(layout, "entrance");
  await Bun.write(join(root, "rooms/cave.scene"), JSON.stringify({ entities: { entrance: {} } }));
  await Bun.write(
    join(root, entry),
    `
import solver from "./solver.wasm";
import layout from "./layout.dat" with { type: "file" };
import { documents, names } from "@project/documents";
import { createGameApp } from "@takten/build/runtime";
import { createApp } from "@takten/core";
import { replicationPlugin } from "@takten/net";
import { createRoomManager, RoomLoadFailure, warmServerInputs } from "@takten/server";
import { Effect, Redacted } from "effect";

await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const headless = yield* warmServerInputs({
    "cave.dat": { kind: "file", path: layout },
    "solver.wasm": { kind: "wasm", path: solver },
  });
  const replace = process.argv[2];
  if (replace) yield* Effect.promise(() => Bun.write(replace, "replaced"));
  const trace: unknown[] = [];
  const manager = yield* createRoomManager({
    mode: "replication", headless, ticketSecret: Redacted.make(crypto.randomUUID()),
    prepareApp: ({ roomId, seed, stepRate, platform }) => Effect.gen(function* () {
      const bytes = yield* platform.fetchBytes("cave.dat");
      const id = new TextDecoder().decode(bytes);
      bytes.fill(0);
      const wasm = yield* platform.loadWasm(solver);
      const { app, scene } = yield* createGameApp({
        inputs: [],
        configure: options => Effect.succeed(createApp(options).use(replicationPlugin({ version: "1", components: [] }))),
      }, { app: {seed, stepRate}, documents, names, startScene: "rooms/cave.scene" });
      trace.push([scene.file, scene.entities.has(id), (wasm.exports.eggs as () => number)(), app.stepIndex]);
      return app;
    }).pipe(Effect.mapError(() => new RoomLoadFailure({ roomId, stage: "scene", detail: "rooms/cave.scene" }))),
    bindRoom: () => Effect.void,
  });
  yield* manager.createRoom({ ownerId: "a" });
  yield* manager.createRoom({ ownerId: "b" });
  yield* manager.drain();
  process.stdout.write(JSON.stringify(trace));
})));
`,
  );
  await Effect.runPromise(build.ensureTypes());
  const expected = (value: number) => Array(2).fill(["rooms/cave.scene", true, value, 0]);
  const directory = await mkdtemp(join(temp, "isolated-"));
  const launch = (args: string[], value: number) => {
    const run = Bun.spawnSync(args, { cwd: directory });
    expect([run.exitCode, run.stderr.toString()]).toEqual([0, ""]);
    expect(JSON.parse(run.stdout.toString())).toEqual(expected(value));
  };
  launch([process.execPath, join(root, entry)], 12);
  const js = await Effect.runPromise(build.runServer("server", join(temp, "js")));
  const aot = await Effect.runPromise(build.runServer("server", join(temp, "aot"), { aot: true }));
  expect(aot.buildId).toBe(js.buildId);
  expect(aot.warnings).toEqual([]);
  const script = async (out: string) =>
    join(out, (await Bun.file(join(out, "server.json")).json()).script);
  const jsArgs = [process.execPath, await script(js.outDir)];
  const modulePath = join(js.outDir, js.files.find((file) => file.path.endsWith(".wasm"))!.path);
  const dataPath = join(js.outDir, js.files.find((file) => file.path.endsWith(".dat"))!.path);
  const changed = WASM.slice();
  changed[changed.length - 2] = 13;
  await Bun.write(solver, changed);
  launch([...jsArgs, modulePath], 12);
  const invalid = Bun.spawnSync(jsArgs, { cwd: directory });
  expect(invalid.exitCode).not.toBe(0);
  expect(invalid.stderr.toString()).toContain(
    "build " + js.buildId + ", solver.wasm: content digest mismatch",
  );
  await Bun.write(modulePath, WASM);
  await rm(dataPath);
  const missing = Bun.spawnSync(jsArgs, { cwd: directory });
  expect(missing.exitCode).not.toBe(0);
  expect(missing.stderr.toString()).toContain(
    "build " + js.buildId + ", cave.dat: cannot read input",
  );
  const next = await Effect.runPromise(build.runServer("server", join(temp, "next")));
  expect(next.buildId).not.toBe(js.buildId);
  launch([process.execPath, await script(next.outDir)], 13);
  await rm(solver);
  await rm(layout);
  launch([await script(aot.outDir)], 12);
});
