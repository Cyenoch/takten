import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { SourceMap } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import type { PlatformApi } from "@takten/platform";
import { createHostEffect, type Project, type Target, type ToolHost } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";
import sharp from "sharp";

import { runHeadless } from "./headless";
import { resolveInsideProject } from "./i18n";
import {
  AssetsServiceKey,
  AuditServiceKey,
  BuildServiceKey,
  buildTools,
  hashCode,
  OVERRIDES_PLUGIN_USE,
  packageSizes,
  resolveAllTargetOverrides,
  scanAssets,
  type AssetsServiceShape,
  type AuditServiceShape,
  type BuildReport,
  type BuildServiceShape,
  type StagedBuild,
  type StageOptions,
} from "./index";
import { withAssetPaths } from "./runtime/assetPaths";
import {
  configureCodeSubpackages,
  createSubpackageProxy,
  getSubpackage,
  registerSubpackageModule,
  activateSubpackageModule,
} from "./runtime/index";

setDefaultTimeout(60_000);

let temp: string;
const scopes: Scope.Closeable[] = [];

beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-subpkg-compliance-test-"));
});

afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

afterAll(() => rm(temp, { recursive: true, force: true }));

const existsSyncSafe = (p: string): boolean => existsSync(p);

const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`;

const BASE_GAME = `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`;

interface TestHarness {
  readonly root: string;
  readonly host: ToolHost;
  readonly project: Project;
  readonly assets: AssetsServiceShape;
  readonly build: {
    readonly stage: <T extends Target>(
      target: T,
      dir: string,
      options?: StageOptions,
    ) => Promise<StagedBuild<T>>;
    readonly run: <T extends Target>(
      target: T,
      out?: string,
      options?: Pick<StageOptions, "release">,
    ) => Promise<BuildReport<T>>;
    readonly generate: () => Promise<Effect.Success<ReturnType<BuildServiceShape["generate"]>>>;
    readonly ensureTypes: () => Promise<
      Effect.Success<ReturnType<BuildServiceShape["ensureTypes"]>>
    >;
    readonly ownerInfo: BuildServiceShape["ownerInfo"];
  };
  readonly audit: () => Promise<Effect.Success<ReturnType<AuditServiceShape["run"]>>>;
}

async function createProject(
  name: string,
  config: Record<string, unknown> = {},
  files: Readonly<Record<string, string | Uint8Array>> = {},
): Promise<TestHarness> {
  const root = join(temp, name);
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name, ...config }, null, 2));
  await Bun.write(join(root, "src/main.ts"), BASE_GAME);
  await Bun.write(join(root, "src/authoring.ts"), AUTHORING);
  await Bun.write(join(root, "scenes/main.scene"), `{"entities":{}}`);
  for (const [rel, content] of Object.entries(files)) {
    await Bun.write(join(root, rel), content);
  }
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const loaded = await Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const project = yield* host.project.open(root);
      const assets = yield* host.service(AssetsServiceKey);
      const build = yield* host.service(BuildServiceKey);
      const audit = yield* host.service(AuditServiceKey);
      return { host, project, assets, build, audit };
    }).pipe(Scope.provide(scope)),
  );
  return {
    root: loaded.project.root,
    host: loaded.host,
    project: loaded.project,
    assets: loaded.assets,
    build: {
      stage: (target, dir, options) => Effect.runPromise(loaded.build.stage(target, dir, options)),
      run: (target, out, options) => Effect.runPromise(loaded.build.run(target, out, options)),
      generate: () => Effect.runPromise(loaded.build.generate()),
      ensureTypes: () => Effect.runPromise(loaded.build.ensureTypes()),
      ownerInfo: loaded.build.ownerInfo,
    },
    audit: () => Effect.runPromise(loaded.audit.run()),
  };
}

describe("code subpackages", () => {
  test("the same mini-game release in two checkouts ships byte-identical split scripts", async () => {
    const config = {
      name: "portable-game",
      plugins: [{ use: "@takten/build/subpackages", config: { entries: { play: "src/play.ts" } } }],
    };
    const files = {
      "src/shared.ts": 'export const shared = { value: "portable" };',
      "src/main.ts": BASE_GAME + 'export { shared } from "./shared";',
      "src/play.ts":
        'export { shared } from "./shared"; export const level = () => import("./level");',
      "src/level.ts": 'export const label = "./chunk-12345678.js";',
    };
    const first = await createProject("workspace-a", config, files);
    const second = await createProject("workspace-b/nested", config, files);
    for (const target of ["wechat", "douyin"] as const) {
      const a = await first.build.stage(target, join(temp, target + "-a"));
      const b = await second.build.stage(target, join(temp, target + "-b"));
      expect(a.problems).toEqual([]);
      expect(b.problems).toEqual([]);
      for (const { warnings } of [a, b])
        expect(warnings.filter((warning) => warning.message.includes("import.meta"))).toEqual([]);
      expect(b.buildId).toBe(a.buildId);
      for (const path of ["game.js", "subpackages/runtime/game.js", "subpackages/play/game.js"]) {
        const left = await Bun.file(join(a.dir, path)).bytes();
        const right = await Bun.file(join(b.dir, path)).bytes();
        expect(Buffer.compare(left, right)).toBe(0);
        const script = a.budgetReport?.files.find((file) => file.path === path)?.script;
        expect(script?.stage).toBe("bun");
        expect(b.budgetReport?.files.find((file) => file.path === path)?.script).toEqual(script);
      }
      expect(await Bun.file(join(b.dir, "subpackages/play/game.js")).text()).toContain(
        "./chunk-12345678.js",
      );
    }
  });

  test("the audit follows actual shared chunks and scene data into each staged package", async () => {
    const scene = "rooms/arena.scene";
    const entities = Object.fromEntries(
      Array.from({ length: 3000 }, (_, i) => ["item" + Bun.hash(String(i)).toString(16), {}]),
    );
    const shared = "shared-input".repeat(8500);
    const files = {
      [scene]: JSON.stringify({ entities }),
      "src/main.ts":
        BASE_GAME +
        `
        import { documents } from "@project/documents";
        import { banner } from "./shared";
        globalThis.gameData = { documents, banner };`,
      "src/shared.ts": `export const banner = "${shared}";`,
      "src/play.ts": 'export { banner } from "./shared"; export { play } from "./arenaOnly";',
      "src/arenaOnly.ts": 'export const play = () => "deferred encounter";',
    };
    const config = {
      name: "delivery",
      plugins: [{ use: "@takten/build/subpackages", config: { entries: { play: "src/play.ts" } } }],
    };
    const packed = await createProject("inline", config, files);
    const deferred = await createProject(
      "deferred",
      {
        ...config,
        subpackages: { play: { scenes: [scene] } },
      },
      files,
    );
    for (const target of ["web", "wechat", "douyin"] as const) {
      for (const game of [packed, deferred]) {
        const dir = join(game.root, "dist", target);
        const stage = await game.build.stage(target, dir);
        expect(stage.problems).toEqual([]);
        const report = stage.budgetReport!;
        const sizes = await Promise.all(
          stage.files.map(async ({ path }) => (await Bun.file(join(dir, path)).stat()).size),
        );
        expect(report.sizes.find((row) => row.package === "total")?.used).toBe(
          sizes.reduce((sum, size) => sum + size, 0),
        );
        const scriptFor = (input: string) =>
          report.files
            .filter(
              ({ script }) =>
                script?.stage === "bun" &&
                script.inputs.some((item) => item.path === input && item.bytes > 0),
            )
            .map((file) => file.path);
        const scripts = report.files.filter((file) => file.path.endsWith(".js"));
        for (const file of scripts) {
          if (file.script?.stage !== "bun") throw new Error(file.path);
          expect(file.script.inputs.length).toBeLessThanOrEqual(5);
          expect(JSON.stringify(file.script)).not.toContain(game.root);
        }
        expect(scriptFor("src/shared.ts")).toHaveLength(1);
        if (target === "web") {
          const scriptsWithPlay = [];
          for (const { path } of scripts) {
            if ((await Bun.file(join(dir, path)).text()).includes("deferred encounter"))
              scriptsWithPlay.push(path);
          }
          expect(scriptsWithPlay).toHaveLength(1);
          expect(scriptFor("src/arenaOnly.ts")).toEqual(scriptsWithPlay);
        } else {
          expect(scriptFor("src/shared.ts")).toEqual(["subpackages/runtime/game.js"]);
          expect(scriptFor("src/arenaOnly.ts")).toEqual(["subpackages/play/game.js"]);
        }
        const document = report.files.find((file) => file.path.includes("scene-data/rooms/arena."));
        if (game === packed) {
          expect(scriptFor("@project/documents")).toHaveLength(1);
          expect(document).toBeUndefined();
        } else {
          expect(scriptFor("@project/documents")).toHaveLength(0);
          expect(document?.bytes).toBeGreaterThan(0);
          expect(document?.package).toBe("play");
        }
      }
    }
  });

  test("the shell opens before requesting a distinct runtime and reports download failures", async () => {
    const ctx = await createProject(
      "runtime-collision",
      {
        plugins: [
          { use: "@takten/build/subpackages", config: { entries: { runtime: "src/lazy.ts" } } },
        ],
      },
      { "src/lazy.ts": 'export const marker = "AUTHORED_LAZY_CODE";' },
    );
    for (const target of ["wechat", "douyin"] as const) {
      const dir = join(temp, "runtime-collision-" + target);
      const staged = await ctx.build.stage(target, dir);
      expect(staged.problems).toEqual([]);
      const manifest = await Bun.file(join(dir, "game.json")).json();
      expect(manifest[target === "wechat" ? "subpackages" : "subPackages"]).toEqual([
        { name: "runtime-2", root: "subpackages/runtime-2/" },
        { name: "runtime", root: "subpackages/runtime/" },
      ]);
      expect(await Bun.file(join(dir, "subpackages/runtime/game.js")).text()).toContain(
        "AUTHORED_LAZY_CODE",
      );
      const events: string[] = [];
      const host = {
        onError() {},
        getSystemInfoSync: () => ({}),
        showLoading() {
          events.push("loading");
        },
        hideLoading() {},
        showModal({ content }: { content: string }) {
          events.push(content);
        },
        loadSubpackage({ name, fail }: { name: string; fail(error: { errMsg: string }): void }) {
          events.push(name);
          fail({ errMsg: "offline" });
        },
      };
      runInNewContext(await Bun.file(join(dir, "game.js")).text(), {
        [target === "wechat" ? "wx" : "tt"]: host,
      });
      expect(events).toEqual([
        "loading",
        "runtime-2",
        expect.stringContaining(target + " loadSubpackage runtime-2: offline"),
      ]);
    }
  });

  test("splits subpackage-only code out of mini-game main game.js into subpackages/<name>/game.js and preserves source maps", async () => {
    const ctx = await createProject(
      "code-split-mini",
      {
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: {
              entries: {
                play: "src/play.ts",
              },
            },
          },
        ],
      },
      {
        "src/shared.ts": `export const sharedBanner = () => "SHARED_BOOT_AND_PLAY_MARKER";\n`,
        "src/arenaOnly.ts": `// line 1\n// line 2\nexport function runArenaEncounter(seed: number): string {\n  return ["ARENA_ONLY_SUBPKG_SECRET_", String(seed)].join("");\n}\n`,
        "src/play.ts": `import { sharedBanner } from "./shared";\nimport { runArenaEncounter } from "./arenaOnly";\nexport const launchPlay = (seed: number) => \`\${sharedBanner()}:\${runArenaEncounter(seed)}\`;\n`,
        "src/main.ts": `import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { Effect } from "effect";
import { requireSubpackage, subpackages } from "@project/subpackages";
import { sharedBanner } from "./shared";

export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    globalThis.__bootBanner = sharedBanner();
    globalThis.__readBeforeLoad = () => subpackages.play.launchPlay(7);
    globalThis.__loadAndRun = () =>
      Effect.runPromise(
        platform.loadSubpackage("play").pipe(
          Effect.map(() => requireSubpackage("play").launchPlay(42)),
        ),
      );
    return createApp(options);
  });
`,
      },
    );

    for (const [target, subpkgField] of [
      ["wechat", "subpackages"],
      ["douyin", "subPackages"],
    ] as const) {
      const outDir = join(temp, `code-split-${target}-out`);
      const staged = await ctx.build.stage(target, outDir);
      expect(staged.problems).toEqual([]);

      const mainCode = await Bun.file(join(outDir, "game.js")).text();
      const playCode = await Bun.file(join(outDir, "subpackages/play/game.js")).text();

      const runtime = await Bun.file(join(outDir, "subpackages/runtime/game.js")).text();
      expect(Buffer.byteLength(mainCode)).toBeLessThan(64 * 1024);
      expect(mainCode).not.toContain("SHARED_BOOT_AND_PLAY_MARKER");
      expect(runtime).toContain("SHARED_BOOT_AND_PLAY_MARKER");
      expect(runtime).not.toContain("ARENA_ONLY_SUBPKG_SECRET_");
      expect(playCode).toContain("ARENA_ONLY_SUBPKG_SECRET_");
      expect(playCode).not.toContain("SHARED_BOOT_AND_PLAY_MARKER");
      expect(playCode).not.toContain("sourceMappingURL");

      const gameJson = await Bun.file(join(outDir, "game.json")).json();
      expect(gameJson[subpkgField]).toEqual([
        { name: "runtime", root: "subpackages/runtime/" },
        { name: "play", root: "subpackages/play/" },
      ]);

      // Resolve the lazy entry through its own private map.
      expect(staged.sourceMaps["game.js"]).toBeDefined();
      expect(staged.sourceMaps["subpackages/play/game.js"]).toBeDefined();
      const marker = "ARENA_ONLY_SUBPKG_SECRET_";
      const offset = playCode.indexOf(marker);
      expect(offset).toBeGreaterThanOrEqual(0);
      const before = playCode.slice(0, offset).split("\n");
      const entry = new SourceMap(
        JSON.parse(staged.sourceMaps["subpackages/play/game.js"]!),
      ).findEntry(before.length - 1, before.at(-1)!.length);
      expect("originalSource" in entry && realpathSync(resolve(entry.originalSource))).toBe(
        realpathSync(join(ctx.root, "src/arenaOnly.ts")),
      );
      expect("originalLine" in entry && entry.originalLine + 1).toBe(4);
    }

    // Web build also splits `src/play.ts` out of the main entry chunk and runs headlessly after `loadSubpackage`.
    const webOut = join(temp, "code-split-web-out");
    const webStaged = await ctx.build.stage("web", webOut);
    expect(webStaged.problems).toEqual([]);
    const html = await Bun.file(join(webOut, "index.html")).text();
    const mainScriptRel = /<script type="module" src="\.\/([^"]+)"/.exec(html)?.[1];
    expect(mainScriptRel).toBeDefined();
    const webMainCode = await Bun.file(join(webOut, mainScriptRel!)).text();
    expect(webMainCode).not.toContain("ARENA_ONLY_SUBPKG_SECRET_");
    const webJsFiles = webStaged.files.filter((f) => f.path.endsWith(".js"));
    const allWebJs = (
      await Promise.all(webJsFiles.map((f) => Bun.file(join(webOut, f.path)).text()))
    ).join("\n");
    expect(allWebJs).toContain("ARENA_ONLY_SUBPKG_SECRET_");
  });

  test("calling a code subpackage before loadSubpackage fails explicitly and succeeds once loaded", async () => {
    // 1. Direct runtime unit contract: unloaded access, broken host load without registration, and valid load.
    let hostRunsEntry = false;
    const fakeHost = {
      loadSubpackage: (name: string) =>
        Effect.sync(() => {
          if (hostRunsEntry) {
            registerSubpackageModule(name, { greet: (who: string) => `hello ${who}` });
          }
        }),
    };
    const platform = withAssetPaths(fakeHost as unknown as PlatformApi, {
      files: {},
      regions: {},
      codeSubpackages: ["play"],
    });

    expect(() => getSubpackage("play")).toThrow(
      /subpackage "play" is not loaded.*loadSubpackage\("play"\)/,
    );
    expect(() => getSubpackage("unknown")).toThrow(/subpackage "unknown"/);

    // If the host completes `loadSubpackage("play")` without executing the subpackage script, fail explicitly.
    await expect(Effect.runPromise(platform.loadSubpackage("play"))).rejects.toThrow(
      /subpackage "play".*did not register/,
    );
    expect(() => getSubpackage("play")).toThrow(/not loaded/);

    // Once the subpackage script registers its module during `loadSubpackage`, access succeeds.
    hostRunsEntry = true;
    await Effect.runPromise(platform.loadSubpackage("play"));
    expect(getSubpackage<{ greet(who: string): string }>("play").greet("takten")).toBe(
      "hello takten",
    );

    // 2. End-to-end headless run: calling `subpackages.play` before `loadSubpackage` throws clearly,
    // and calling after `yield* platform.loadSubpackage("play")` executes the subpackage code.
    const unloadedCtx = await createProject(
      "code-subpkg-unloaded-headless",
      {
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: { entries: { play: "src/play.ts" } },
          },
        ],
      },
      {
        "src/play.ts": `export const computeWave = (n: number) => n * 10;\n`,
        "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
import { subpackages } from "@project/subpackages";
export const inputs = [];
export const configure = (options) =>
  Effect.sync(() => {
    subpackages.play.computeWave(3);
    return createApp(options);
  });
`,
      },
    );
    await expect(Effect.runPromise(runHeadless(unloadedCtx.host, { steps: 1 }))).rejects.toThrow(
      /subpackage "play" is not loaded/,
    );

    const loadedCtx = await createProject(
      "code-subpkg-loaded-headless",
      {
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: { entries: { play: "src/play.ts" } },
          },
        ],
      },
      {
        "src/play.ts": `export const computeWave = (n: number) => n * 10;\n`,
        "src/main.ts": `import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { Effect } from "effect";
import { subpackages } from "@project/subpackages";
export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    yield* platform.loadSubpackage("play");
    if (subpackages.play.computeWave(3) !== 30) {
      throw new Error("unexpected wave result");
    }
    return createApp(options);
  });
`,
      },
    );
    const result = await Effect.runPromise(runHeadless(loadedCtx.host, { steps: 1 }));
    expect(result.steps).toBe(1);
  });

  test("rejects missing or remote code subpackage entries explicitly", async () => {
    const missingCtx = await createProject("code-subpkg-missing-entry", {
      plugins: [
        {
          use: "@takten/build/subpackages",
          config: { entries: { play: "src/doesNotExist.ts" } },
        },
      ],
    });
    await expect(
      missingCtx.build.stage("wechat", join(temp, "code-subpkg-missing-out")),
    ).rejects.toThrow(/subpackage "play" entry "src\/doesNotExist\.ts" does not exist/);

    const remoteCtx = await createProject(
      "code-subpkg-remote-entry",
      {
        remoteUrl: "https://cdn.example.com/game/",
        subpackages: {
          dlc: { assets: ["dlc/**"], remote: true },
        },
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: { entries: { dlc: "src/dlc.ts" } },
          },
        ],
      },
      {
        "assets/dlc/map.json": `{"ok":true}`,
        "src/dlc.ts": `export const dlc = 1;\n`,
      },
    );
    await expect(
      remoteCtx.build.stage("wechat", join(temp, "code-subpkg-remote-out")),
    ).rejects.toThrow(/remote: true/);
  });

  test("computes main and per-subpackage budgets/limits in BuildReport and audit, warning over budget and failing over limit", async () => {
    const budgetCtx = await createProject(
      "subpkg-budget-warn",
      {
        subpackages: {
          art: { assets: ["art/**"] },
        },
        targets: {
          wechat: {
            appid: "wx1234567890abcdef",
          },
        },
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: {
              entries: { play: "src/play.ts" },
              budgets: { play: 100, art: 2_000 },
              limits: { play: 500_000, art: 500_000 },
            },
          },
        ],
      },
      {
        "src/play.ts": `export const bigBanner = () => "${"P".repeat(400)}";\n`,
        "assets/art/bg.bin": new Uint8Array(600),
      },
    );

    const report = await budgetCtx.build.run("wechat");
    expect(report.packageSizes.map((s) => s.package)).toEqual([
      "main",
      "art",
      "play",
      "runtime",
      "total",
    ]);
    const playSize = report.packageSizes.find((s) => s.package === "play")!;
    expect(playSize.used).toBeGreaterThan(100);
    expect(playSize.budget).toBe(100);
    expect(playSize.limit).toBe(500_000);

    const sizeWarnings = report.warnings.filter((w) => w.code === "sizes");
    expect(sizeWarnings).toHaveLength(1);
    expect(sizeWarnings[0]!.message).toMatch(
      /subpackage "play" [\d,]+ B \(budget 100 B, [\d,]+ B over/,
    );
    expect(sizeWarnings[0]!.message).toContain("subpackages/play/game.js");

    // `audit()` reports sizes for main, each local subpackage, and all packages on mini-game targets.
    const auditProblems = await budgetCtx.audit();
    const wechatSizeInfo = auditProblems.find(
      (p) => p.code === "sizes" && p.severity === "info" && p.target === "wechat",
    );
    expect(wechatSizeInfo).toBeDefined();
    expect(wechatSizeInfo!.message).toContain("main package");
    expect(wechatSizeInfo!.message).toContain('subpackage "art"');
    expect(wechatSizeInfo!.message).toContain('subpackage "play"');
    expect(wechatSizeInfo!.message).toContain("all packages");

    // Exceeding a per-subpackage hard limit fails `build.run("wechat")` with `code: "sizes"`.
    const overLimitCtx = await createProject(
      "subpkg-limit-fail",
      {
        targets: { wechat: { appid: "wx1234567890abcdef" } },
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: {
              entries: { play: "src/play.ts" },
              limits: { play: 100 },
            },
          },
        ],
      },
      {
        "src/play.ts": `export const bigBanner = () => "${"L".repeat(400)}";\n`,
      },
    );
    await expect(overLimitCtx.build.run("wechat")).rejects.toThrow(
      /subpackage "play" [\d,]+ B.*limit 100 B, [\d,]+ B over/,
    );

    // Direct `packageSizes()` helper matches `report.packageSizes`.
    expect(packageSizes(budgetCtx.project, "wechat", report.files)).toEqual([
      ...report.packageSizes,
    ]);
  });

  test("rejects budgets or limits referencing unknown or remote subpackages", async () => {
    const unknownCtx = await createProject("subpkg-budget-unknown", {
      plugins: [
        {
          use: "@takten/build/subpackages",
          config: { budgets: { ghost: 1024 } },
        },
      ],
    });
    await expect(
      unknownCtx.build.stage("wechat", join(temp, "subpkg-budget-unknown-out")),
    ).rejects.toThrow(/unknown local subpackage "ghost"/);
  });
});

async function solidImage(
  r: number,
  g: number,
  b: number,
  format: "png" | "webp" = "png",
): Promise<Uint8Array> {
  const img = sharp({
    create: { width: 8, height: 8, channels: 4, background: { r, g, b, alpha: 1 } },
  });
  const buf =
    format === "webp" ? await img.webp({ lossless: true }).toBuffer() : await img.png().toBuffer();
  return new Uint8Array(buf);
}

describe("target asset overrides, compliance aliases, and WeChat config preservation", () => {
  test("applies overrideDir > aliases > base assets for wechat while strictly isolating web builds (including nested override dirs)", async () => {
    const redPng = await solidImage(255, 0, 0, "png");
    const greenPng = await solidImage(0, 255, 0, "png");
    const redWebp = await solidImage(255, 0, 0, "webp");
    const blueWebp = await solidImage(0, 0, 255, "webp");

    const ctx = await createProject(
      "overrides-and-aliases",
      {
        targets: {
          wechat: { appid: "wx1122334455667788" },
        },
        plugins: [
          { use: "@takten/build/images" },
          {
            use: "@takten/build/atlas",
            config: {
              padding: 0,
              extrude: 0,
              groups: { sprites: { include: ["sprites/*.png"] } },
            },
          },
          {
            use: "@takten/build/overrides",
            config: {
              wechat: {
                dir: "assets-wechat",
                aliases: {
                  "audio/explosion.mp3": "audio/pop.mp3",
                  // `both.bin` has BOTH an override file and an alias; `overrideDir` must win!
                  "data/both.bin": "data/fallback.bin",
                },
              },
            },
          },
        ],
      },
      {
        "assets/sprites/blood.png": redPng,
        "assets-wechat/sprites/blood.png": greenPng,
        "assets/ui/banner.webp": redWebp,
        "assets-wechat/ui/banner.webp": blueWebp,
        "assets/audio/explosion.mp3": new TextEncoder().encode("RAW_GORE_EXPLOSION_AUDIO"),
        "assets/audio/pop.mp3": new TextEncoder().encode("SAFE_COMPLIANT_POP_AUDIO"),
        "assets/data/both.bin": new TextEncoder().encode("BASE_BOTH"),
        "assets/data/fallback.bin": new TextEncoder().encode("ALIAS_FALLBACK"),
        "assets-wechat/data/both.bin": new TextEncoder().encode("OVERRIDE_DIR_WINS"),
        "src/main.ts": `${BASE_GAME}\nexport const refs = ["sprites/blood.png", "ui/banner.webp", "audio/explosion.mp3", "data/both.bin", "data/fallback.bin"];\n`,
      },
    );

    // 1. WeChat build uses green override in packed atlas, blue override in converted `.webp.png`,
    // safe pop audio for `audio/explosion.mp3`, and overrideDir over alias for `data/both.bin`.
    const wechatReport = await ctx.build.run("wechat");
    expect(await Bun.file(join(wechatReport.outDir, "assets/audio/explosion.mp3")).text()).toBe(
      "SAFE_COMPLIANT_POP_AUDIO",
    );
    expect(await Bun.file(join(wechatReport.outDir, "assets/data/both.bin")).text()).toBe(
      "OVERRIDE_DIR_WINS",
    );

    const convertedBanner = await sharp(join(wechatReport.outDir, "assets/ui/banner.webp.png"))
      .raw()
      .toBuffer();
    expect([convertedBanner[0], convertedBanner[1], convertedBanner[2]]).toEqual([0, 0, 255]);

    const atlasPage = await sharp(join(wechatReport.outDir, "assets/atlas/sprites-0.png"))
      .raw()
      .toBuffer();
    expect([atlasPage[0], atlasPage[1], atlasPage[2]]).toEqual([0, 255, 0]);

    // 2. Web build strictly ships base assets and never copies `assets-wechat`!
    const webReport = await ctx.build.run("web");
    expect(webReport.files.some((f) => f.path.includes("assets-wechat"))).toBe(false);
    const explosionWebFile = webReport.files.find((f) => f.asset === "audio/explosion.mp3")!;
    expect(await Bun.file(join(webReport.outDir, explosionWebFile.path)).text()).toBe(
      "RAW_GORE_EXPLOSION_AUDIO",
    );
    const webAtlasFile = webReport.files.find((f) => f.path.startsWith("assets/atlas/sprites-0."))!;
    const webAtlasPixels = await sharp(join(webReport.outDir, webAtlasFile.path)).raw().toBuffer();
    expect([webAtlasPixels[0], webAtlasPixels[1], webAtlasPixels[2]]).toEqual([255, 0, 0]);

    // `audit()` does NOT flag `audio/pop.mp3` as unreferenced because `audio/explosion.mp3` aliases to it.
    const auditFindings = await ctx.audit();
    expect(auditFindings.filter((f) => f.code === "unreferenced-assets")).toEqual([]);

    // 3. Even if `dir` is nested inside `assets/` (`assets/assets-wechat`), Web build and `scanAssets`
    // strictly exclude `assets-wechat` from Web outputs!
    const nestedCtx = await createProject(
      "overrides-nested-dir",
      {
        plugins: [
          {
            use: "@takten/build/overrides",
            config: {
              wechat: { dir: "assets/assets-wechat" },
            },
          },
        ],
      },
      {
        "assets/sfx.mp3": new TextEncoder().encode("BASE_SFX"),
        "assets/assets-wechat/sfx.mp3": new TextEncoder().encode("WECHAT_SFX"),
      },
    );
    const nestedWeb = await nestedCtx.build.run("web");
    expect(nestedWeb.files.some((f) => f.path.includes("assets-wechat"))).toBe(false);
    const webSfx = nestedWeb.files.find((f) => f.asset === "sfx.mp3")!;
    expect(await Bun.file(join(nestedWeb.outDir, webSfx.path)).text()).toBe("BASE_SFX");
    const nestedWechat = await nestedCtx.build.stage(
      "wechat",
      join(temp, "overrides-nested-wechat-out"),
    );
    expect(nestedWechat.problems).toEqual([]);
    expect(nestedWechat.files.some((f) => f.path.includes("assets-wechat"))).toBe(false);
    expect(await Bun.file(join(nestedWechat.dir, "assets/sfx.mp3")).text()).toBe("WECHAT_SFX");
  });

  test("detects orphan override files and missing/chained/self aliases in build and audit", async () => {
    const orphanCtx = await createProject(
      "overrides-orphan",
      {
        targets: { wechat: { appid: "wx1122334455667788" } },
        plugins: [
          {
            use: "@takten/build/overrides",
            config: {
              wechat: { dir: "assets-wechat" },
            },
          },
        ],
      },
      {
        "assets/hero.bin": new Uint8Array([1, 2, 3]),
        "assets-wechat/hero.bin": new Uint8Array([4, 5, 6]),
        "assets-wechat/ui/orphan.bin": new Uint8Array([9]),
      },
    );
    await expect(orphanCtx.build.run("wechat")).rejects.toThrow(/assets-wechat\/ui\/orphan\.bin/);
    const orphanAudit = await orphanCtx.audit();
    expect(
      orphanAudit.some(
        (p) =>
          p.severity === "error" &&
          p.code === "overrides" &&
          (p.file === "assets-wechat/ui/orphan.bin" ||
            p.message.includes("assets-wechat/ui/orphan.bin")),
      ),
    ).toBe(true);

    const badAliasesCtx = await createProject(
      "overrides-bad-aliases",
      {
        targets: { wechat: { appid: "wx1122334455667788" } },
        plugins: [
          {
            use: "@takten/build/overrides",
            config: {
              wechat: {
                aliases: {
                  "audio/missing-source.mp3": "audio/safe.mp3",
                  "audio/raw.mp3": "audio/missing-target.mp3",
                  "audio/self.mp3": "audio/self.mp3",
                },
              },
            },
          },
        ],
      },
      {
        "assets/audio/raw.mp3": new Uint8Array([1]),
        "assets/audio/safe.mp3": new Uint8Array([2]),
        "assets/audio/self.mp3": new Uint8Array([3]),
      },
    );
    const badStaged = await badAliasesCtx.build.stage(
      "wechat",
      join(temp, "overrides-bad-aliases-out"),
    );
    const badMessages = badStaged.problems
      .filter((p) => p.code === "overrides")
      .map((p) => p.message)
      .join("\n");
    expect(badMessages).toContain("audio/missing-source.mp3");
    expect(badMessages).toContain("audio/missing-target.mp3");
    expect(badMessages).toContain("audio/self.mp3");
  });

  test("preserves existing WeChat appId and project.private.config.json, and rejects Mini Program touristappid", async () => {
    const ctx = await createProject("wechat-preserve-config", {});
    const outDir = join(ctx.root, "dist/wechat");
    await Bun.write(
      join(outDir, "project.config.json"),
      JSON.stringify(
        {
          description: "Built with @takten/build for wechat",
          appid: "wx9988776655443322",
          projectname: "wechat-preserve-config",
        },
        null,
        2,
      ),
    );
    const privateJson = JSON.stringify(
      { setting: { urlCheck: false }, libVersion: "3.5.0" },
      null,
      2,
    );
    await Bun.write(join(outDir, "project.private.config.json"), privateJson);

    const report = await ctx.build.run("wechat");
    expect(report.warnings.filter((w) => w.code === "appid")).toEqual([]);
    const writtenConfig = await Bun.file(join(outDir, "project.config.json")).json();
    expect(writtenConfig.appid).toBe("wx9988776655443322");
    expect(await Bun.file(join(outDir, "project.private.config.json")).text()).toBe(privateJson);

    // Explicit `targets.wechat.appid: "touristappid"` is rejected because it is for Mini Programs and breaks Mini Games.
    const touristCtx = await createProject("wechat-reject-touristappid", {
      targets: { wechat: { appid: "touristappid" } },
    });
    await expect(touristCtx.build.run("wechat")).rejects.toThrow(/touristappid/);
  });
});

describe("i18n.targetOverlays sensitive original copy and overlay helper anti-leak gate", () => {
  const BASE_I18N_CONFIG = {
    targets: {
      wechat: { appid: "wx1122334455667788" },
    },
    i18n: {
      dir: "locales",
      source: "zh-CN",
      locales: ["en"],
      targetOverlays: {
        wechat: {
          "zh-CN": "locales/zh-CN.wechat.messages",
          en: "locales/en.wechat.messages",
        },
      },
    },
  };

  const BASE_LOCALE_FILES = {
    "locales/zh-CN.messages": JSON.stringify({
      "combat.headshot": "爆头击杀 {count} 名敌人",
      "combat.safe": "继续前进",
    }),
    "locales/en.messages": JSON.stringify({
      "combat.headshot": "Blood Splatter {count} foes",
      "combat.safe": "Move forward",
    }),
    "locales/zh-CN.wechat.messages": JSON.stringify({
      "combat.headshot": "淘汰 {count} 名对手",
    }),
    "locales/en.wechat.messages": JSON.stringify({
      "combat.headshot": "Paint Splash {count} rivals",
    }),
  };

  test("passes clean wechat and web builds when targetOverlays replace sensitive copy without leaks", async () => {
    const ctx = await createProject("overlay-clean", BASE_I18N_CONFIG, {
      ...BASE_LOCALE_FILES,
      "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
import { sourceCatalog } from "@project/messages";
// Comment mentioning applyWeChatCopyOverrides must not false-positive.
function unusedDeadHelper_applyWeChatCopyOverrides(x: string) { return x; }
const BloodSplatterCounter = 0;
export const keep = [sourceCatalog, BloodSplatterCounter];
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
    });

    const wechatReport = await ctx.build.run("wechat");
    const mainJs = await Bun.file(join(wechatReport.outDir, "subpackages/runtime/game.js")).text();
    expect(mainJs).toContain("淘汰");
    expect(mainJs).not.toContain("爆头击杀");

    // Web has no `targetOverlays.web`, so base copy is legitimate on Web.
    const webReport = await ctx.build.run("web");
    expect(webReport.files.length).toBeGreaterThan(0);
  });

  test("fails build and pinpoints exact output path when overridden sensitive copy leaks into main JS, subpackage JS, openDataContext, or target assets", async () => {
    // 1. Leak in the runtime entry (including on a minified single line right after a quote-bearing regex literal)
    const mainLeakCtx = await createProject("overlay-leak-main", BASE_I18N_CONFIG, {
      ...BASE_LOCALE_FILES,
      "src/main.ts": `${BASE_GAME}\nglobalThis.__re = /"unclosed_quote_in_regex/g; globalThis.__leaked = "前方触发爆头击杀特效";\n`,
    });
    const mainStaged = await mainLeakCtx.build.stage("wechat", join(temp, "overlay-leak-main-out"));
    const mainLeak = mainStaged.problems.find((p) => p.code === "target-overlays");
    expect(mainLeak).toBeDefined();
    expect(mainLeak!.file).toBe("subpackages/runtime/game.js");
    expect(mainLeak!.message).toContain("game.js");
    await expect(mainLeakCtx.build.run("wechat")).rejects.toThrow(/game\.js/);

    // 2. Leak in code subpackage `subpackages/play/game.js`
    const subLeakCtx = await createProject(
      "overlay-leak-subpkg",
      {
        ...BASE_I18N_CONFIG,
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: { entries: { play: "src/play.ts" } },
          },
        ],
      },
      {
        ...BASE_LOCALE_FILES,
        "src/play.ts": `export const secret = () => "Blood Splatter Arena";\n`,
      },
    );
    const subStaged = await subLeakCtx.build.stage("wechat", join(temp, "overlay-leak-subpkg-out"));
    const subLeak = subStaged.problems.find((p) => p.code === "target-overlays");
    expect(subLeak).toBeDefined();
    expect(subLeak!.file).toBe("subpackages/play/game.js");
    expect(subLeak!.message).toContain("subpackages/play/game.js");

    // 3. Leak in `openDataContext/index.js`
    const openDataLeakCtx = await createProject(
      "overlay-leak-opendata",
      {
        ...BASE_I18N_CONFIG,
        openDataContext: "./src/friends.ts",
      },
      {
        ...BASE_LOCALE_FILES,
        "src/friends.ts": `globalThis.__rankTitle = "爆头击杀榜";\n`,
      },
    );
    const openDataStaged = await openDataLeakCtx.build.stage(
      "wechat",
      join(temp, "overlay-leak-opendata-out"),
    );
    const openDataLeak = openDataStaged.problems.find((p) => p.code === "target-overlays");
    expect(openDataLeak).toBeDefined();
    expect(openDataLeak!.file).toBe("openDataContext/index.js");

    // 4. Leak in target asset `assets/dialogue.json` (and fixed when overridden via `assets-wechat/dialogue.json`!)
    const assetLeakCtx = await createProject(
      "overlay-leak-asset",
      {
        ...BASE_I18N_CONFIG,
        plugins: [
          {
            use: "@takten/build/overrides",
            config: { wechat: { dir: "assets-wechat" } },
          },
        ],
      },
      {
        ...BASE_LOCALE_FILES,
        "assets/dialogue.json": JSON.stringify({ intro: "爆头击杀教学" }),
        "assets/keep.txt": "safe",
        "assets-wechat/keep.txt": "safe",
      },
    );
    const assetStaged = await assetLeakCtx.build.stage(
      "wechat",
      join(temp, "overlay-leak-asset-out"),
    );
    const assetLeak = assetStaged.problems.find((p) => p.code === "target-overlays");
    expect(assetLeak).toBeDefined();
    expect(assetLeak!.file).toBe("assets/dialogue.json");

    // Once `assets-wechat/dialogue.json` replaces the sensitive copy, WeChat build succeeds!
    await Bun.write(
      join(assetLeakCtx.root, "assets-wechat/dialogue.json"),
      JSON.stringify({ intro: "淘汰对手教学" }),
    );
    const fixedReport = await assetLeakCtx.build.run("wechat");
    expect(fixedReport.files.some((f) => f.path === "assets/dialogue.json")).toBe(true);
  });

  test("fails build and pinpoints exact output JS file when build-time overlay helpers leak (even after minification)", async () => {
    const helperSubpkgCtx = await createProject(
      "overlay-helper-leak-subpkg",
      {
        ...BASE_I18N_CONFIG,
        openDataContext: "./src/friends.ts",
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: { entries: { play: "src/play.ts" } },
          },
        ],
      },
      {
        ...BASE_LOCALE_FILES,
        "src/play.ts": `function applyWeChatCopyOverrides(input: string): string {\n  return input.trim();\n}\nexport const run = (s: string) => applyWeChatCopyOverrides(s);\n`,
        "src/friends.ts": `const mergeWeChatLocale = (x: string) => x;\nglobalThis.__odc = mergeWeChatLocale("ok");\n`,
      },
    );
    const staged = await helperSubpkgCtx.build.stage(
      "wechat",
      join(temp, "overlay-helper-leak-out"),
    );
    const leakedFiles = staged.problems
      .filter((p) => p.code === "target-overlays")
      .map((p) => p.file)
      .sort();
    expect(leakedFiles).toEqual(["openDataContext/index.js", "subpackages/play/game.js"]);
  });
});

describe("R1 audit regression suite", () => {
  test("R1-1: catches JSON \\uXXXX (and surrogate-pair) escapes in local/remote assets and never throws RangeError on out-of-range \\u{...}", async () => {
    const config = {
      remoteUrl: "https://cdn.example.com/r1/",
      subpackages: {
        dlc: { assets: ["dlc/**"], remote: true },
      },
      targets: { wechat: { appid: "wx1122334455667788" } },
      i18n: {
        dir: "locales",
        source: "zh-CN",
        locales: [],
        targetOverlays: {
          wechat: { "zh-CN": "locales/zh-CN.wechat.messages" },
        },
      },
    };
    const ctx = await createProject("r1-1-json-unicode", config, {
      "locales/zh-CN.messages": JSON.stringify({
        "combat.elim": "爆头击杀",
        "combat.emoji": "💥血腥",
      }),
      "locales/zh-CN.wechat.messages": JSON.stringify({
        "combat.elim": "淘汰对手",
        "combat.emoji": "✨礼花",
      }),
      // Escaped "\u7206\u5934\u51fb\u6740" in local JSON + out-of-range \u{110000} and \u{999999} in text asset
      "assets/local.json": `{"tip":"\\u7206\\u5934\\u51fb\\u6740","weird":"\\\\u{110000} \\\\u{999999}"}`,
      "assets/odd.txt": "literal \\u{110000} and \\u{999999} must not throw RangeError",
      // Surrogate pair \uD83D\uDCA5 ("💥") + \u8840\u8165 ("血腥") in remote JSON asset
      "assets/dlc/remote.json": `{"fx":"\\uD83D\\uDCA5\\u8840\\u8165"}`,
      "src/main.ts": `${BASE_GAME}\nglobalThis.__weirdRaw = String.raw\`\\u{110000} \\u{999999}\`;\n`,
    });

    const staged = await ctx.build.stage("wechat", join(temp, "r1-1-out"), { release: true });
    const overlayProblems = staged.problems.filter((p) => p.code === "target-overlays");
    expect(overlayProblems.some((p) => p.file === "assets/local.json")).toBe(true);
    expect(overlayProblems.some((p) => p.file?.startsWith("remote/dlc/"))).toBe(true);
  });

  test("R1-2: multi-line subpackage and main scripts map every statement to its exact 1-based source line without +1 wrapper offset", async () => {
    const playSource = [
      "// line 1",
      "// line 2",
      "export function multiStepEncounter(seed: number): string {",
      "  const stepA = seed * 3;",
      '  globalThis.__markOne = ["FIRST_SUBPKG_MARK_", String(stepA)].join("");',
      "  const stepB = stepA + 7;",
      '  globalThis.__markTwo = ["SECOND_SUBPKG_MARK_", String(stepB)].join("");',
      "  return String(stepB);",
      "}",
      "",
    ].join("\n");

    const ctx = await createProject(
      "r1-2-sourcemap-exact-line",
      {
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: { entries: { play: "src/play.ts" } },
          },
        ],
      },
      {
        "src/play.ts": playSource,
      },
    );

    const outDir = join(temp, "r1-2-out");
    const staged = await ctx.build.stage("wechat", outDir);
    const playCode = await Bun.file(join(outDir, "subpackages/play/game.js")).text();
    const sm = new SourceMap(JSON.parse(staged.sourceMaps["subpackages/play/game.js"]!));

    for (const [marker, expectedLine] of [
      ['"FIRST_SUBPKG_MARK_"', 5],
      ['"SECOND_SUBPKG_MARK_"', 7],
    ] as const) {
      const offset = playCode.indexOf(marker);
      expect(offset).toBeGreaterThanOrEqual(0);
      const before = playCode.slice(0, offset).split("\n");
      const entry = sm.findEntry(before.length - 1, before.at(-1)!.length);
      expect("originalSource" in entry && realpathSync(resolve(entry.originalSource))).toBe(
        realpathSync(join(ctx.root, "src/play.ts")),
      );
      expect("originalLine" in entry && entry.originalLine + 1).toBe(expectedLine);
    }
  });

  test("R1-3: rejects case/whitespace touristappid variants and blank appid in config and ignores them in previous project.config.json", async () => {
    for (const badAppid of ["TOURISTAPPID", " touristappid ", "   "]) {
      const badCtx = await createProject(`r1-3-bad-${Buffer.from(badAppid).toString("hex")}`, {
        targets: { wechat: { appid: badAppid } },
      });
      const staged = await badCtx.build.stage(
        "wechat",
        join(temp, `r1-3-stage-${Buffer.from(badAppid).toString("hex")}`),
      );
      expect(staged.problems.some((p) => p.code === "appid")).toBe(true);
      const cfg = await Bun.file(join(staged.dir, "project.config.json")).json();
      expect(cfg.appid).not.toBe(badAppid);
    }

    // Blank Douyin `appid` is also rejected consistently.
    const douyinBlankCtx = await createProject("r1-3-douyin-blank", {
      targets: { douyin: { appid: " \t " } },
    });
    const douyinStaged = await douyinBlankCtx.build.stage(
      "douyin",
      join(temp, "r1-3-douyin-blank-out"),
    );
    expect(douyinStaged.problems.some((p) => p.code === "appid")).toBe(true);

    // Pre-existing `dist/wechat/project.config.json` with `" TOURISTAPPID "` must NOT carry over.
    const carryCtx = await createProject("r1-3-carryover", {});
    const outDir = join(carryCtx.root, "dist/wechat");
    await Bun.write(
      join(outDir, "project.config.json"),
      JSON.stringify({
        description: "Built with @takten/build for wechat",
        appid: " TOURISTAPPID ",
      }),
    );
    await carryCtx.build.run("wechat");
    const rebuiltCfg = await Bun.file(join(outDir, "project.config.json")).json();
    expect(rebuiltCfg.appid).toBe("wx6ac3f5090a6b99c5");
  });

  test("R1-4: enforces symlink/casing on absolute in-project paths, rejects '.'/'assets' override dirs without wiping base assets, and rejects duplicate aliases", async () => {
    const symCtx = await createProject(
      "r1-4-abs-symlink",
      {},
      {
        "real/data.txt": "ok",
      },
    );
    await symlink(join(symCtx.root, "real"), join(symCtx.root, "linked-dir"));
    expect(() =>
      resolveInsideProject(symCtx.project, join(symCtx.root, "linked-dir/data.txt"), "overrides"),
    ).toThrow(/symlink/);
    expect(() =>
      resolveInsideProject(
        symCtx.project,
        join(realpathSync(symCtx.root), "linked-dir/data.txt"),
        "overrides",
      ),
    ).toThrow(/symlink/);
    if (existsSyncSafe(join(symCtx.root, "REAL/data.txt"))) {
      expect(() =>
        resolveInsideProject(symCtx.project, join(symCtx.root, "REAL/data.txt"), "overrides"),
      ).toThrow(/casing/);
    }

    for (const forbiddenDir of [".", "assets"]) {
      const wipeCtx = await createProject(
        `r1-4-wipe-${forbiddenDir === "." ? "root" : forbiddenDir}`,
        {
          plugins: [
            {
              use: "@takten/build/overrides",
              config: { wechat: { dir: forbiddenDir } },
            },
          ],
        },
        {
          "assets/keep.bin": new Uint8Array([1, 2, 3]),
        },
      );
      // Base assets must NOT be wiped by an invalid override dir!
      expect(scanAssets(wipeCtx.project).map((a) => a.path)).toEqual(["keep.bin"]);
      await expect(
        wipeCtx.build.stage(
          "wechat",
          join(temp, `r1-4-wipe-out-${forbiddenDir === "." ? "root" : forbiddenDir}`),
        ),
      ).rejects.toThrow();
    }

    // Duplicate normalized alias keys (`"./audio/a.mp3"` and `"audio/a.mp3"`) must fail explicitly instead of silently overwriting.
    const dupAliasCtx = await createProject(
      "r1-4-dup-alias",
      {
        plugins: [
          {
            use: "@takten/build/overrides",
            config: {
              wechat: {
                aliases: {
                  "./audio/a.mp3": "audio/b.mp3",
                  "audio/a.mp3": "audio/c.mp3",
                },
              },
            },
          },
        ],
      },
      {
        "assets/audio/a.mp3": new Uint8Array([1]),
        "assets/audio/b.mp3": new Uint8Array([2]),
        "assets/audio/c.mp3": new Uint8Array([3]),
      },
    );
    await expect(
      dupAliasCtx.build.stage("wechat", join(temp, "r1-4-dup-alias-out")),
    ).rejects.toThrow(/duplicate.*alias/i);

    // Parent directory of `assetsDir` (`assets: "client/assets"`, `dir: "client"`) is also rejected without wiping base assets.
    const ancestorWipeCtx = await createProject(
      "r1-4-wipe-ancestor",
      {
        assets: "client/assets",
        plugins: [
          {
            use: "@takten/build/overrides",
            config: { wechat: { dir: "client" } },
          },
        ],
      },
      {
        "client/assets/keep.bin": new Uint8Array([7, 8, 9]),
      },
    );
    expect(scanAssets(ancestorWipeCtx.project).map((a) => a.path)).toEqual(["keep.bin"]);
    await expect(
      ancestorWipeCtx.build.stage("wechat", join(temp, "r1-4-wipe-ancestor-out")),
    ).rejects.toThrow();

    // Cross-block duplicate plugin entries are rejected by `project.open`, and direct `resolveAllTargetOverrides` also rejects cross-block duplicate aliases.
    await expect(
      createProject("r1-4-cross-block-dup-plugin", {
        plugins: [
          {
            use: "@takten/build/overrides",
            config: { wechat: { aliases: { "audio/a.mp3": "audio/b.mp3" } } },
          },
          {
            use: "@takten/build/overrides",
            config: { wechat: { aliases: { "audio/a.mp3": "audio/c.mp3" } } },
          },
        ],
      }),
    ).rejects.toThrow(/duplicate/i);

    expect(() =>
      resolveAllTargetOverrides({
        ...dupAliasCtx.project,
        config: {
          ...dupAliasCtx.project.config,
          plugins: [
            {
              use: OVERRIDES_PLUGIN_USE,
              config: { wechat: { aliases: { "audio/a.mp3": "audio/b.mp3" } } },
            },
            {
              use: OVERRIDES_PLUGIN_USE,
              config: { wechat: { aliases: { "./audio/a.mp3": "audio/c.mp3" } } },
            },
          ],
        },
      }),
    ).toThrow(/duplicate compliance alias/i);
  });

  test("R1-5: createSubpackageProxy satisfies JS Proxy invariants for non-configurable ESM/CJS exports on Object.keys and object spread", () => {
    const ns = Object.create(null) as Record<string | symbol, unknown>;
    Object.defineProperty(ns, Symbol.toStringTag, {
      value: "Module",
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.defineProperty(ns, "launchPlay", {
      get: () => (x: number) => x + 1,
      enumerable: true,
      configurable: false,
    });
    Object.defineProperty(ns, "VERSION", {
      value: 7,
      writable: false,
      enumerable: true,
      configurable: false,
    });

    configureCodeSubpackages(["invariantPkg"]);
    registerSubpackageModule("invariantPkg", ns);
    activateSubpackageModule("invariantPkg");

    const proxy = createSubpackageProxy<{
      readonly launchPlay: (x: number) => number;
      readonly VERSION: number;
    }>("invariantPkg");

    expect(Object.keys(proxy)).toEqual(["launchPlay", "VERSION"]);
    const copied = { ...proxy };
    expect(copied.VERSION).toBe(7);
    expect(copied.launchPlay(41)).toBe(42);
  });

  test("R1-6: overlay lexical scanner catches multi-line template literals and index.html markup without false-positiving on identifiers between strings", async () => {
    const webOverlayConfig = {
      i18n: {
        dir: "locales",
        source: "en",
        locales: [],
        targetOverlays: {
          web: { en: "locales/en.web.messages" },
        },
      },
    };
    const localeFiles = {
      "locales/en.messages": JSON.stringify({ "combat.hit": "Headshot" }),
      "locales/en.web.messages": JSON.stringify({ "combat.hit": "Knockout" }),
    };

    // 1. Two strings on the same line with an identifier `Headshot` in between (and template `${Headshot}`) must NOT false-positive!
    const cleanBetweenCtx = await createProject("r1-6-between-strings", webOverlayConfig, {
      ...localeFiles,
      "src/main.ts": `${BASE_GAME}
function runCheck(Headshot: string) {
  return ["left " + Headshot + " right", \`tpl \${Headshot} end\`];
}
globalThis.__keep = runCheck("safe");
`,
    });
    const cleanStaged = await cleanBetweenCtx.build.stage("web", join(temp, "r1-6-clean-out"));
    expect(cleanStaged.problems.filter((p) => p.code === "target-overlays")).toEqual([]);

    // 2. Multi-line template literal containing `"Headshot"` MUST be caught!
    const multilineTplCtx = await createProject(
      "r1-6-multiline-tpl",
      {
        targets: { wechat: { appid: "wx1122334455667788" } },
        i18n: {
          dir: "locales",
          source: "en",
          locales: [],
          targetOverlays: { wechat: { en: "locales/en.web.messages" } },
        },
      },
      {
        ...localeFiles,
        "src/main.ts": `${BASE_GAME}\nglobalThis.__multi = \`first line\\nHeadshot\\nthird line\`;\n`,
      },
    );
    const multiStaged = await multilineTplCtx.build.stage("wechat", join(temp, "r1-6-multi-out"));
    expect(
      multiStaged.problems.some(
        (p) => p.code === "target-overlays" && p.file === "subpackages/runtime/game.js",
      ),
    ).toBe(true);

    // 3. `index.html` markup outside `<script>` (e.g. `<title>Headshot</title>` from project name) MUST be caught with `file: "index.html"`!
    const htmlMarkupCtx = await createProject("Headshot", webOverlayConfig, localeFiles);
    const htmlStaged = await htmlMarkupCtx.build.stage("web", join(temp, "r1-6-html-out"));
    expect(
      htmlStaged.problems.some((p) => p.code === "target-overlays" && p.file === "index.html"),
    ).toBe(true);
  });

  test("R1-7: cold-start hashCode without pre-written .takten/subpackages.ts succeeds without ENOENT", async () => {
    const ctx = await createProject(
      "r1-7-cold-hashcode",
      {
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: { entries: { play: "src/play.ts" } },
          },
        ],
      },
      {
        "src/play.ts": `export const wave = () => 1;\n`,
        "src/main.ts": `import { subpackages } from "@project/subpackages";\nglobalThis.__ref = () => subpackages.play.wave();\n${BASE_GAME}`,
      },
    );
    // Note: neither `generate()` nor `ensureTypes()` has been called, so `.takten/` does not exist on disk!
    const first = await hashCode(ctx.project);
    expect(first.hash).toMatch(/^[0-9a-f]{16}$/);

    await Bun.write(join(ctx.root, "src/play.ts"), `export const wave = () => 2;\n`);
    const second = await hashCode(ctx.project);
    expect(second.hash).not.toBe(first.hash);
  });

  test("subpackages and overrides plugins emit structured OwnedFileInfo", async () => {
    const ctx = await createProject(
      "owned-subpkg-overrides",
      {
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: { entries: { play: "src/play.ts" } },
          },
          {
            use: "@takten/build/overrides",
            config: {
              wechat: {
                dir: "overrides/wechat",
                aliases: { "shared/logo.png": "compliance/logo.png" },
              },
            },
          },
        ],
      },
      {
        "src/play.ts": `export const ok = true;\n`,
        "overrides/wechat/banner.png": "png",
        "assets/shared/logo.png": "png",
        "assets/compliance/logo.png": "png",
      },
    );
    expect(ctx.build.ownerInfo("src/play.ts", ctx.project)).toEqual({
      kind: "subpackage-entry",
      subpackage: "play",
      configFile: "takten.json",
    });
    expect(ctx.build.ownerInfo("overrides/wechat/banner.png", ctx.project)).toEqual({
      kind: "override",
      target: "wechat",
      configFile: "takten.json",
    });
    expect(ctx.build.ownerInfo("assets/shared/logo.png", ctx.project)).toEqual({
      kind: "compliance-alias",
      target: "wechat",
      configFile: "takten.json",
    });
    expect(ctx.build.ownerInfo("assets/compliance/logo.png", ctx.project)).toEqual({
      kind: "compliance-alias",
      target: "wechat",
      configFile: "takten.json",
    });
  });
});
