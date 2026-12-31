import { compileSpatialShaderSource } from "./shaders";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  setDefaultTimeout,
  test,
} from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { recordingFromBytes } from "@takten/replay";
import { VisualEffects, visualEffectsPlugin, readVfx } from "@takten/animation/vfx";
import { Assets, assetsPlugin, parseTexturePath, readMaterialTexture } from "@takten/assets";
import { headlessRender } from "@takten/render";
import { buildApp, createApp } from "@takten/core";
import { Particles, particlesPlugin } from "@takten/particles";
import { transformPlugin } from "@takten/transform";
import { Platform, type PlatformApi } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import {
  createHostEffect,
  ENGINE_ROOT,
  formatProblem,
  importCode,
  platformOf,
  ProblemError,
  sha256Hex,
  vfxBakeStore,
  toolPackageFolders,
  type ChangedPaths,
  type Problem,
  type Project,
  type ServerTarget,
  type Target,
  type ToolHost,
} from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";
import sharp from "sharp";

import { looseAssets } from "./assets";
import { bundleCode, gameEntry } from "./bundle";
import { buildDevPage } from "./devPage";
import { hashCode } from "./codeHash";
import { engineSourceInputs } from "./engineResolver";
import { captureBuildInputs, savedBuildInputs } from "./snapshot";
import { looseFiles, replayHeadless, runHeadless } from "./headless";
import { askedTarget } from "./runtime/runHashes";
import {
  AssetsServiceKey,
  AuditServiceKey,
  BuildServiceKey,
  buildTools,
  detectStaleTypes,
  devRenderer,
  findDirectClientRpcReferences,
  inspectMediaArtifacts,
  loadAuthoring,
  scanAssets,
  serverLeakCheck,
  type AssetsServiceShape,
  type BuildOutput,
  type BuildReport,
  type BuildServiceShape,
  type ServerBuildOptions,
  type ServerBuildReport,
  type StagedBuild,
  type StageOptions,
} from "./index";
import { withAssetPaths } from "./runtime/assetPaths";
import { withCompressedTextures } from "./runtime/compressedTextures";
import { createGameApp, type GameModule } from "./runtime/createGameApp";
import type { HeadlessGame } from "./runtime/headless";

setDefaultTimeout(60_000);

let temp: string;
const scopes: Scope.Closeable[] = [];
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-build-test-"));
});
// The tools of a project watch it: they end with its test.
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
afterAll(() => rm(temp, { recursive: true, force: true }));

interface Rgba {
  r: number;
  g: number;
  b: number;
  alpha: number;
}
const RED: Rgba = { r: 255, g: 0, b: 0, alpha: 1 };
const BLUE: Rgba = { r: 0, g: 0, b: 255, alpha: 1 };
const CLEAR: Rgba = { r: 0, g: 0, b: 0, alpha: 0 };

const image = (width: number, height: number, background: Rgba) =>
  sharp({ create: { width, height, channels: 4, background } });

const GAME = `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`;
const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`;

interface TestBuildHost {
  readonly host: ToolHost;
  readonly project: {
    readonly current: Project;
    readonly refresh: (paths: ChangedPaths) => Promise<boolean>;
  };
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
    readonly runServer: (
      target: ServerTarget,
      out?: string,
      options?: ServerBuildOptions,
    ) => Promise<ServerBuildReport>;
    readonly generate: (
      ...args: Parameters<BuildServiceShape["generate"]>
    ) => Promise<Effect.Success<ReturnType<BuildServiceShape["generate"]>>>;
    readonly ensureTypes: (
      ...args: Parameters<BuildServiceShape["ensureTypes"]>
    ) => Promise<Effect.Success<ReturnType<BuildServiceShape["ensureTypes"]>>>;
    readonly typeTargetsFor: BuildServiceShape["typeTargetsFor"];
  };
}

async function newProject(
  name: string,
  plugins: unknown[],
  assets: Record<string, Uint8Array>,
  config: object = {},
  /** By path; they replace the ones below. */
  sources: Record<string, string> = {},
): Promise<TestBuildHost> {
  const root = join(temp, name);
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name, plugins, ...config }));
  await Bun.write(join(root, "src/main.ts"), GAME);
  await Bun.write(join(root, "src/authoring.ts"), AUTHORING);
  await Bun.write(join(root, "scenes/main.scene"), `{"entities":{}}`);
  for (const [path, bytes] of Object.entries(assets)) {
    await Bun.write(join(root, "assets", path), bytes);
  }
  for (const [path, text] of Object.entries(sources)) await Bun.write(join(root, path), text);
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const { host, opened, assetsService, buildService } = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const project = yield* created.project.open(root);
      const loadedAssets = yield* created.service(AssetsServiceKey);
      const loadedBuild = yield* created.service(BuildServiceKey);
      return {
        host: created,
        opened: project,
        assetsService: loadedAssets,
        buildService: loadedBuild,
      };
    }).pipe(Scope.provide(scope)),
  );
  let current = opened;
  return {
    host,
    project: {
      get current() {
        return current;
      },
      async refresh(paths) {
        const changed = await Effect.runPromise(host.project.refresh(paths));
        current = await Effect.runPromise(host.project.current);
        return changed;
      },
    },
    assets: assetsService,
    build: {
      stage: (target, dir, options) => Effect.runPromise(buildService.stage(target, dir, options)),
      run: (target, out, options) => Effect.runPromise(buildService.run(target, out, options)),
      runServer: (target, out, options) =>
        Effect.runPromise(buildService.runServer(target, out, options)),
      generate: (...args) => Effect.runPromise(buildService.generate(...args)),
      ensureTypes: (...args) => Effect.runPromise(buildService.ensureTypes(...args)),
      typeTargetsFor: buildService.typeTargetsFor,
    },
  };
}

const publish = (ctx: TestBuildHost, target: Target, out: string) =>
  ctx.assets.publish(ctx.project.current, platformOf(target), join(temp, out), {
    hashNames: false,
  });

async function files(dir: string): Promise<string[]> {
  return (await readdir(join(temp, dir), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
}

describe("atlas", () => {
  const ATLAS = { use: "@takten/build/atlas", config: { maxImageSize: 64 } };
  /** Left half red, right half blue. */
  const sheet = () =>
    image(32, 16, RED)
      .composite([
        {
          input: { create: { width: 16, height: 16, channels: 4, background: BLUE } },
          left: 16,
          top: 0,
        },
      ])
      .png()
      .toBuffer();

  test("a texture path leads to its own pixels on a shared page, and a cell of a sheet to its cell", async () => {
    const ctx = await newProject("atlas", [ATLAS], {
      "hero.png": await image(20, 10, RED).png().toBuffer(),
      "ui/icon.png": await image(8, 8, BLUE).png().toBuffer(),
      "sheet.png": await sheet(),
      "background.png": await image(65, 10, BLUE).png().toBuffer(),
      "level.json": new TextEncoder().encode("{}"),
    });
    const { published } = await publish(ctx, "web", "atlas-out");
    expect(await files("atlas-out")).toEqual(["background.png", "level.json", "main-0.webp"]);

    const platform = withAssetPaths(headlessForTests(), published) as ReturnType<
      typeof headlessForTests
    > & { texturePath(path: string): string };
    const colours = async (path: string) => {
      const [page = "", rect = ""] = platform.texturePath(path).split("#xywh=");
      const [left = 0, top = 0, width = 0, height = 0] = rect.split(",").map(Number);
      const { data } = await sharp(join(temp, "atlas-out", published.files[page] ?? "missing"))
        .extract({ left, top, width, height })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const pixels = new Set<string>();
      for (let i = 0; i < data.length; i += 4) pixels.add(data.subarray(i, i + 4).join());
      return { size: [width, height], pixels: [...pixels] };
    };
    expect(await colours("hero.png")).toEqual({ size: [20, 10], pixels: ["255,0,0,255"] });
    expect(await colours("ui/icon.png")).toEqual({ size: [8, 8], pixels: ["0,0,255,255"] });
    expect(await colours("sheet.png#xywh=16,0,16,16")).toEqual({
      size: [16, 16],
      pixels: ["0,0,255,255"],
    });
    expect(platform.texturePath("background.png")).toBe("background.png");
    // The pixels past its edge belong to another image.
    expect(() => platform.texturePath("hero.png#xywh=10,0,20,10")).toThrow("outside");
  });

  test("an image that no page can hold or that is stored rotated fails by name", async () => {
    const config = { maxSize: 64 };
    const big = await newProject("atlas-big", [{ ...ATLAS, config }], {
      "big.png": await image(80, 10, RED).png().toBuffer(),
    });
    await expect(publish(big, "web", "atlas-big-out")).rejects.toThrow("big.png");
    const rotated = await newProject("atlas-rotated", [ATLAS], {
      "photo.jpg": await image(20, 10, RED).jpeg().withMetadata({ orientation: 6 }).toBuffer(),
    });
    await expect(publish(rotated, "web", "atlas-rotated-out")).rejects.toThrow("photo.jpg");
  });

  test("mini games get png pages", async () => {
    const ctx = await newProject("atlas-mini", [ATLAS], {
      "hero.webp": await image(20, 10, RED).webp().toBuffer(),
    });
    await publish(ctx, "wechat", "atlas-mini-out");
    expect(await files("atlas-mini-out")).toEqual(["main-0.png"]);
  });
});

describe("subpackages", () => {
  test("private outputs follow the source package and replace one complete generation", async () => {
    const source = "actors.v2/prop.bundle";
    const imageBytes = await image(2, 2, RED).png().toBuffer();
    const ctx = await newProject(
      "private-outputs",
      [{ use: "@takten/build/atlas" }],
      { [source]: new Uint8Array([1]) },
      { subpackages: { actors: [source] } },
    );
    const project = ctx.project.current;
    const scope = scopes.at(-1)!;
    await Effect.runPromise(
      ctx.assets
        .importer("bundle", {
          extensions: ["bundle"],
          async convert({ path, content }) {
            const bytes = await content.bytes();
            const prefix = path + ".parts/" + bytes[0];
            const siblings = [
              { path: prefix + "/0.bin", bytes },
              { path: prefix + "/1.png", bytes: imageBytes },
            ];
            return {
              name: path + ".json",
              content: new Blob([JSON.stringify(siblings.map((part) => part.path))]),
              siblings,
            };
          },
        })
        .pipe(Scope.provide(scope)),
    );

    const bin = source + ".parts/1/0.bin";
    const png = source + ".parts/1/1.png";
    const folder = join(temp, "private-published");
    const result = await ctx.assets.publish(project, "web", folder, { hashNames: true });
    expect(result.published.regions).toEqual({});
    expect(result.published.files[png]).toMatch(/\/1\.[a-f0-9]+\.png$/);
    expect(scanAssets(project).map(({ path }) => path)).toEqual([source]);
    const loose = withAssetPaths(
      headlessForTests(
        { readFile: looseFiles(ctx, project, { wasm: new Map(), read: new Map() }) },
        scope,
      ),
      looseAssets(project, (path) => path),
    );
    const release = withAssetPaths(
      headlessForTests({ readFile: (path) => Bun.file(join(folder, path)).bytes() }, scope),
      result.published,
    );
    for (const platform of [loose, release]) {
      for (const path of [source, bin, png]) {
        await expect(Effect.runPromise(platform.fetchBytes(path))).rejects.toThrow(
          'loadSubpackage("actors")',
        );
      }
      await Effect.runPromise(platform.loadSubpackage("actors"));
      expect(JSON.parse(await Effect.runPromise(platform.fetchText(source)))).toEqual([bin, png]);
      expect(await Effect.runPromise(platform.fetchBytes(bin))).toEqual(new Uint8Array([1]));
      expect(await Effect.runPromise(platform.fetchBytes(png))).toEqual(new Uint8Array(imageBytes));
    }

    const first = await ctx.build.run("wechat");
    const parts = first.packageSizes
      .find((size) => size.package === "actors")!
      .files.filter((file) => file.asset === source);
    expect(parts).toHaveLength(3);
    expect(first.assetChanges.find(({ by }) => by === "bundle")?.bytesAfter).toBe(
      parts.reduce((size, file) => size + file.bytes, 0),
    );
    // WeChat's package reader cannot descend into directories containing dots.
    for (const { path } of parts) {
      expect(path).toStartWith("subpackages/actors/");
      expect(path.slice(0, path.lastIndexOf("/"))).not.toContain(".");
    }
    const old = join(first.outDir, parts.find(({ path }) => path.endsWith(".bin"))!.path);
    const collision = join(project.assetsDir, source + ".parts/2/0.bin");
    await Bun.write(join(project.assetsDir, source), new Uint8Array([2]));
    expect(await ctx.assets.read(project, bin)).toBeUndefined();
    await Bun.write(collision, "conflict");
    await expect(ctx.build.run("wechat")).rejects.toThrow("duplicate private output");
    expect(await Bun.file(old).bytes()).toEqual(new Uint8Array([1]));
    await rm(collision);
    const second = await ctx.build.run("wechat");
    expect(await Bun.file(old).exists()).toBeFalse();
    const replacement = second.packageSizes
      .find((size) => size.package === "actors")!
      .files.find((file) => file.asset === source && file.path.endsWith(".bin"))!;
    expect(await Bun.file(join(second.outDir, replacement.path)).bytes()).toEqual(
      new Uint8Array([2]),
    );
  });

  const SUBPACKAGES = { levels: ["levels/*"], boss: ["boss/*"] };
  const assets = async () => ({
    "hero.png": await image(8, 8, RED).png().toBuffer(),
    "levels/a.png": await image(8, 8, BLUE).png().toBuffer(),
    "boss/b.png": await image(8, 8, CLEAR).png().toBuffer(),
    "boss/data.bin": new Uint8Array(50_000),
  });
  const ATLAS = [{ use: "@takten/build/atlas" }];

  for (const [target, field] of [
    ["wechat", "subpackages"],
    ["douyin", "subPackages"],
  ] as const) {
    test(`${target}: the host is told about each, and no atlas page is in two of them`, async () => {
      const ctx = await newProject(`sub-${target}`, ATLAS, await assets(), {
        subpackages: SUBPACKAGES,
      });
      const { problems, dir } = await ctx.build.stage(target, join(temp, `sub-${target}-out`));
      expect(problems).toEqual([]);
      const { [field]: declared } = await Bun.file(join(dir, "game.json")).json();
      expect(declared).toEqual([
        { name: "runtime", root: "subpackages/runtime/" },
        { name: "levels", root: "subpackages/levels/" },
        { name: "boss", root: "subpackages/boss/" },
      ]);
      const pixel = async (path: string) => {
        const { data } = await sharp(join(dir, path))
          .ensureAlpha()
          .extract({ left: 4, top: 4, width: 1, height: 1 })
          .raw()
          .toBuffer({ resolveWithObject: true });
        return [...data];
      };
      expect(await pixel("assets/atlas/main-0.png")).toEqual([255, 0, 0, 255]);
      expect(await pixel("subpackages/levels/atlas/main-0.png")).toEqual([0, 0, 255, 255]);
      for (const { root } of declared) {
        expect(await Bun.file(join(dir, root, "game.js")).exists()).toBe(true);
      }
    });
  }

  describe("with scenes", () => {
    const CAVE = "rooms/cave.scene";
    const room = (entity: string, texture: string) =>
      JSON.stringify({ entities: { [entity]: { Transform2D: {}, Sprite: { texture } } } });
    const open = async (name: string, main: string, cave: string) =>
      newProject(
        name,
        [],
        await assets(),
        { subpackages: { boss: { assets: ["boss/*"], scenes: [CAVE] }, levels: ["levels/*"] } },
        {
          "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["main"] } }).use(transform, sprite);
`,
          "src/main.ts": `import { documents } from "@project/documents"; console.log(documents);\n${GAME}`,
          "scenes/main.scene": main,
          [CAVE]: cave,
        },
      );

    test("WeChat: the data is in the subpackage only, and a release with other data has another id", async () => {
      const ctx = await open("sub-scene", room("hero", "hero.png"), room("bat", "boss/b.png"));
      const stage = async (out: string) => {
        const { problems, dir, files, buildId } = await ctx.build.stage("wechat", join(temp, out));
        expect(problems).toEqual([]);
        const mentions = async (text: string) => {
          const found: string[] = [];
          for (const { path } of files) {
            if ((await Bun.file(join(dir, path)).text()).includes(text)) found.push(path);
          }
          return found;
        };
        return { buildId, hero: await mentions('"hero"'), bat: await mentions('"bat"') };
      };
      const first = await stage("sub-scene-out");
      expect(first.hero).toEqual(["subpackages/runtime/game.js"]);
      expect(first.bat).toEqual([
        expect.stringMatching(/^subpackages\/boss\/scene-data\/rooms\/cave\.[0-9a-f]+\.scene$/),
      ]);
      await Bun.write(
        join(ctx.project.current.root, CAVE),
        room("bat", "boss/b.png").replace("{}", `{"x":5}`),
      );
      expect((await stage("sub-scene-out-2")).buildId).not.toBe(first.buildId);
    });

    test("presentation assets must be reachable when the scene is entered", async () => {
      const backdrop = (texture: string) =>
        JSON.stringify({
          entities: { art: { domain: "presentation", Transform2D: {}, Sprite: { texture } } },
        });
      const ctx = await open("sub-visual", backdrop("boss/b.png"), backdrop("levels/a.png"));
      const { problems } = await ctx.build.stage("wechat", join(temp, "sub-visual-out"));
      expect(problems).toMatchObject([
        {
          file: CAVE,
          entity: "art",
          message: expect.stringContaining('levels/a.png of the subpackage "levels"'),
        },
        {
          file: "scenes/main.scene",
          entity: "art",
          message: expect.stringContaining('boss/b.png of the subpackage "boss"'),
        },
      ]);
    });

    test("startup packages make visual assets available and must exist in the manifest", async () => {
      const ctx = await open(
        "sub-startup",
        JSON.stringify({
          entities: {
            art: { domain: "presentation", Transform2D: {}, Sprite: { texture: "boss/b.png" } },
          },
        }),
        room("bat", "boss/b.png"),
      );
      await Bun.write(
        join(ctx.project.current.root, "src/main.ts"),
        GAME + 'export const startupSubpackages = ["boss", "missing"];',
      );
      const { problems } = await ctx.build.stage("douyin", join(temp, "sub-startup-out"));
      expect(problems).toMatchObject([
        { file: "src/main.ts", message: 'startupSubpackages names unknown subpackage "missing"' },
      ]);
    });

    test("a scene that names an asset which may not be loaded fails the build by entity", async () => {
      const ctx = await open("sub-wrong", room("hero", "boss/b.png"), room("bat", "levels/a.png"));
      const { problems } = await ctx.build.stage("wechat", join(temp, "sub-wrong-out"));
      expect(problems).toMatchObject([
        {
          file: CAVE,
          entity: "bat",
          message: `entity "bat" uses levels/a.png of the subpackage "levels", which may not be loaded then, because the scene is in the subpackage "boss"`,
        },
        {
          file: "scenes/main.scene",
          entity: "hero",
          message: `entity "hero" uses boss/b.png of the subpackage "boss", which may not be loaded then, because the scene starts the game`,
        },
      ]);
    });
  });

  test("WeChat is told which to download early, and for which launches", async () => {
    const ctx = await newProject("sub-preload", [], await assets(), {
      subpackages: SUBPACKAGES,
      targets: {
        wechat: { preload: { levels: {}, boss: { platforms: ["iOS"], query: { room: "boss" } } } },
      },
    });
    const { dir } = await ctx.build.stage("wechat", join(temp, "sub-preload-out"));
    const { preloadPackages } = await Bun.file(join(dir, "game.json")).json();
    const platforms = (value: string[]) => ({
      logic: "all",
      rules: [{ source: "system", field: "platform", operator: "in", value }],
    });
    expect(preloadPackages).toEqual({
      version: "1.0.0",
      packages: [
        { name: "levels", staticRules: platforms(["iOS", "Android"]) },
        {
          name: "boss",
          staticRules: platforms(["iOS"]),
          dynamicRules: {
            logic: "all",
            rules: [{ source: "query", field: "room", operator: "equal", value: "boss" }],
          },
        },
      ],
    });
  });

  test("a preload of a subpackage that does not exist is an error", async () => {
    const project = newProject("sub-preload-unknown", [], await assets(), {
      subpackages: SUBPACKAGES,
      targets: { wechat: { preload: { bos: {} } } },
    });
    await expect(project).rejects.toThrow('"bos" is not in "subpackages"');
  });

  test("a file can only be read once its subpackage is loaded, also on the web", async () => {
    const ctx = await newProject("sub-load", ATLAS, await assets(), { subpackages: SUBPACKAGES });
    const { published } = await publish(ctx, "web", "sub-load-out");
    const asked: string[] = [];
    let fail = true;
    const host = {
      fetchBytes: (path: string) => Effect.sync(() => void asked.push(path)),
      createAudioStream: () => ({ src: "" }),
      loadSubpackage: (name: string) =>
        fail ? Effect.fail(new Error(`no network for ${name}`)) : Effect.void,
    };
    const platform = withAssetPaths(host as unknown as PlatformApi, published);
    const read = () => Effect.runPromise(platform.fetchBytes("boss/data.bin"));
    const region = () => platform.texturePath?.("boss/b.png");
    await expect(read()).rejects.toThrow(`loadSubpackage("boss")`);
    expect(region).toThrow(`"boss/b.png" is in the subpackage "boss"`);
    expect(() => (platform.createAudioStream().src = "boss/data.bin")).toThrow("boss");
    await expect(Effect.runPromise(platform.loadSubpackage("boss"))).rejects.toThrow("no network");
    await expect(read()).rejects.toThrow(`loadSubpackage("boss")`);
    expect(asked).toEqual([]);
    fail = false;
    await Effect.runPromise(platform.loadSubpackage("boss"));
    await read();
    expect(asked).toEqual([published.files["boss/data.bin"] ?? "missing"]);
    expect(region()).toContain("subpackages/boss/");
    expect(() => platform.texturePath?.("levels/a.png")).toThrow("levels");
    await expect(Effect.runPromise(platform.loadSubpackage("bos"))).rejects.toThrow(
      `no subpackage "bos"`,
    );
  });

  test("over the project's budget is a warning and over the host's limit an error, for the main package and for all", async () => {
    const check = async (name: string, sizes: object) => {
      const ctx = await newProject(name, [], await assets(), {
        subpackages: SUBPACKAGES,
        targets: { wechat: sizes },
      });
      const { problems, warnings } = await ctx.build.stage("wechat", join(temp, `${name}-out`));
      return {
        errors: problems.map((problem) => problem.message),
        warnings: warnings.filter(({ code }) => code === "sizes").map(({ message }) => message),
      };
    };
    const main = await check("sub-main", { budgets: { main: 1000, total: 10_000_000 } });
    expect(main.errors).toEqual([]);
    expect(main.warnings).toHaveLength(1);
    expect(main.warnings[0]).toMatch(
      /main package [\d,]+ B \(budget 1,000 B, [\d,]+ B over; wechat limit 4,194,304 B, [\d,]+ B left\)/,
    );
    expect(main.warnings[0]).not.toContain("boss/data.bin");
    const total = await check("sub-total", { limits: { total: 40_000 } });
    expect(total.warnings).toEqual([]);
    expect(total.errors).toHaveLength(1);
    expect(total.errors[0]).toMatch(/all packages .*wechat limit 40,000 B, [\d,]+ B over/);
    expect(total.errors[0]).toContain("subpackages/boss/boss/data.bin");
  });

  test("one that matches nothing fails the build by name", async () => {
    const ctx = await newProject("sub-empty", [], {}, { subpackages: { levels: ["lvl/*"] } });
    await expect(publish(ctx, "web", "sub-empty-out")).rejects.toThrow(`"levels"`);
  });
});

test("every way to load a file finds it under its published name", async () => {
  const asked: string[] = [];
  const stream = { src: "", volume: 1, play: () => asked.push(`play ${stream.src}`) };
  const ask = (path: string, ...rest: unknown[]) =>
    Effect.sync(() => void asked.push([path, ...rest].join()));
  const host = {
    loadImage: ask,
    loadFont: ask,
    fetchBytes: ask,
    fetchText: ask,
    loadWasm: ask,
    createAudioStream: () => stream,
  };
  const files = { a: "assets/a.1", b: "assets/b.2" };
  const platform = withAssetPaths(host as unknown as PlatformApi, { files, regions: {} });
  await Effect.runPromise(platform.loadImage("a"));
  await Effect.runPromise(platform.loadFont("a", "Egg", { variationSettings: "x" }));
  await Effect.runPromise(platform.fetchBytes("a"));
  await Effect.runPromise(platform.fetchText("a"));
  await Effect.runPromise(platform.loadWasm("a"));
  const music = platform.createAudioStream();
  music.src = "b";
  music.volume = 0.5;
  music.play();
  expect(asked).toEqual([
    "assets/a.1",
    "assets/a.1,Egg,[object Object]",
    "assets/a.1",
    "assets/a.1",
    "assets/a.1,",
    "play assets/b.2",
  ]);
  expect(stream.volume).toBe(0.5);
  await expect(Effect.runPromise(platform.fetchText("c"))).rejects.toThrow(
    `"c" is not in the project's assets`,
  );
});

describe("images", () => {
  const IMAGES = { use: "@takten/build/images" };

  test("material textures stay byte-exact across dev, atlas and compressed release loading", async () => {
    const path = "surface.layers.png";
    const map = "weights.srgba.png";
    const top = [73, 124, 143, 0, 77, 129, 188, 8];
    const bottom = [82, 203, 106, 125, 33, 43, 227, 192];
    const png = await sharp(new Uint8Array([...top, ...bottom, ...bottom, ...top]), {
      raw: { width: 2, height: 4, channels: 4 },
    })
      .png()
      .toBuffer();
    const middle = [73, 124, 143, 9, 73, 124, 143, 255];
    const weights = await sharp(new Uint8Array([...top, ...middle, ...bottom]), {
      raw: { width: 2, height: 3, channels: 4 },
    })
      .png()
      .toBuffer();
    const ctx = await newProject(
      "layers",
      [
        { use: "@takten/build/atlas" },
        { use: "@takten/media/textures", config: { astc: [{ include: ["**/*.png"] }] } },
        { ...IMAGES, config: { wechat: [{ include: ["**/*.png"], to: "jpg" }] } },
      ],
      { [path]: png, [map]: weights },
    );
    const project = ctx.project.current;
    const dev = await ctx.assets.read(project, path);
    const dir = join(temp, "layers-out");
    const { published } = await ctx.assets.publish(project, "wechat", dir, { hashNames: true });
    expect(published.regions).toEqual({});
    expect(Object.keys(published.files).sort()).toEqual([path, map]);
    const platform = withCompressedTextures(
      withAssetPaths(
        headlessForTests({ readFile: (file) => Bun.file(join(dir, file)).bytes() }, scopes.at(-1)!),
        published,
      ),
      published.compressed ?? [],
    );
    const released = await Effect.runPromise(platform.fetchBytes(path));
    expect(released).toEqual(await dev!.bytes());
    const { width, layers, data } = readMaterialTexture(released, "layers");
    expect([width, layers]).toEqual([2, 2]);
    expect([...data]).toEqual([...bottom, ...top, ...top, ...bottom]);
    expect(platform.compressedTexture?.(path)).toBeUndefined();
    const file = published.files[path]!;
    const audit = await inspectMediaArtifacts(project, "wechat", dir, [
      { path: file, asset: path, bytes: Bun.file(join(dir, file)).size, sha256: "layer-fixture" },
    ]);
    expect(audit.costs[0]).toMatchObject({ kind: "texture", decodedBytes: 32, gpuBytes: 40 });
    const uploaded = await Effect.runPromise(platform.fetchBytes(map));
    expect(uploaded).toEqual(await (await ctx.assets.read(project, map))!.bytes());
    const raster = readMaterialTexture(uploaded, "srgba");
    expect([raster.width, raster.height, raster.layers]).toEqual([2, 3, 1]);
    expect([...raster.data]).toEqual([...bottom, ...middle, ...top]);
    expect(platform.compressedTexture?.(map)).toBeUndefined();
    expect(() => parseTexturePath(map + "#xywh=0,0,2,2")).toThrow(/weights.srgba.png.*regions/);
    expect(() => parseTexturePath(map + "?alphaMode=no-premultiply-alpha#xywh=0,0,1,1")).toThrow(
      /regions/,
    );
    const mapped = published.files[map]!;
    const mapAudit = await inspectMediaArtifacts(project, "wechat", dir, [
      { path: mapped, asset: map, bytes: Bun.file(join(dir, mapped)).size, sha256: "map-fixture" },
    ]);
    expect(mapAudit.costs[0]).toMatchObject({ kind: "texture", decodedBytes: 24, gpuBytes: 28 });
    await Bun.write(
      join(project.assetsDir, map),
      await image(2, 3, BLUE).removeAlpha().png().toBuffer(),
    );
    await expect(ctx.assets.read(project, map)).rejects.toThrow(/weights.srgba.png.*RGBA8/);
    const packed = await Bun.file(join(dir, file)).bytes();
    for (const count of [1, 3]) {
      new DataView(packed.buffer, packed.byteOffset).setUint32(4, count, true);
      await Bun.write(join(dir, file), packed);
      await expect(Effect.runPromise(platform.fetchBytes(path))).rejects.toThrow(
        /surface.layers.png.*payload/,
      );
    }
    for (const bad of [
      await image(2, 3, BLUE).png().toBuffer(),
      await image(2, 4, BLUE).removeAlpha().png().toBuffer(),
      await image(2, 4, CLEAR).png({ palette: true }).toBuffer(),
    ]) {
      await Bun.write(join(project.assetsDir, path), bad);
      await expect(ctx.assets.read(project, path)).rejects.toThrow(/surface.layers.png.*RGBA8/);
    }
  });

  test("a converted image and the project's own file of that name both reach the game", async () => {
    const ctx = await newProject("images", [IMAGES], {
      "hero.webp": await image(4, 4, RED).webp({ lossless: true }).toBuffer(),
      "hero.png": await image(4, 4, BLUE).png().toBuffer(),
    });
    const { published, changes } = await publish(ctx, "wechat", "images-out");
    const pixel = async (path: string) => {
      const file = join(temp, "images-out", published.files[path] ?? "missing");
      expect((await sharp(file).metadata()).format).toBe("png");
      return [...(await sharp(file).ensureAlpha().raw().toBuffer()).subarray(0, 4)];
    };
    expect(await pixel("hero.webp")).toEqual([255, 0, 0, 255]);
    expect(await pixel("hero.png")).toEqual([0, 0, 255, 255]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      from: ["hero.webp"],
      bytesBefore: Bun.file(join(ctx.project.current.assetsDir, "hero.webp")).size,
      bytesAfter: Bun.file(join(temp, "images-out", published.files["hero.webp"] ?? "")).size,
    });
  });

  test("an image that would lose its transparency fails the build by name", async () => {
    const config = { wechat: [{ to: "jpg" }] };
    const ctx = await newProject("jpg", [{ ...IMAGES, config }], {
      "ghost.png": await image(4, 4, CLEAR).png().toBuffer(),
    });
    await expect(publish(ctx, "wechat", "jpg-out")).rejects.toThrow("ghost.png");
  });

  test("minigame PNG-8 palette quality and dither reduce both images and atlas sizes while changing atlas cache keys", async () => {
    const width = 128;
    const height = 128;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        rgba[off] = (x * 2) & 0xff;
        rgba[off + 1] = (y * 2) & 0xff;
        rgba[off + 2] = ((x * 3 + y * 5) ^ (x * y)) & 0xff;
        rgba[off + 3] = 180 + ((x + y) % 76);
      }
    }
    const gradWebp = await sharp(Buffer.from(rgba), { raw: { width, height, channels: 4 } })
      .webp({ lossless: true })
      .toBuffer();

    const losslessImgCtx = await newProject(
      "images-lossless",
      [{ ...IMAGES, config: { wechat: [{ include: ["**/*.webp"], to: "png", palette: false }] } }],
      { "bg.webp": gradWebp },
    );
    const paletteImgCtx = await newProject(
      "images-palette",
      [
        {
          ...IMAGES,
          config: {
            wechat: [{ include: ["**/*.webp"], to: "png", palette: true, quality: 58, dither: 0 }],
          },
        },
      ],
      { "bg.webp": gradWebp },
    );
    const losslessImg = await publish(losslessImgCtx, "wechat", "images-lossless-out");
    const paletteImg = await publish(paletteImgCtx, "wechat", "images-palette-out");
    expect(paletteImg.changes[0]!.bytesAfter).toBeLessThan(losslessImg.changes[0]!.bytesAfter);

    // Source `.png` with `palette: true` is quantized in place (keeping `bg.png`, never `bg.png.png`),
    // while `palette: false` leaves source `.png` untouched.
    const gradPng = await sharp(Buffer.from(rgba), { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 9 })
      .toBuffer();
    const pngSkipCtx = await newProject(
      "images-png-skip",
      [{ ...IMAGES, config: { wechat: [{ include: ["**/*.png"], to: "png", palette: false }] } }],
      { "bg.png": gradPng },
    );
    const pngPaletteCtx = await newProject(
      "images-png-palette",
      [
        {
          ...IMAGES,
          config: {
            wechat: [{ include: ["**/*.png"], to: "png", palette: true, quality: 58, dither: 0 }],
          },
        },
      ],
      { "bg.png": gradPng },
    );
    const pngSkipped = await publish(pngSkipCtx, "wechat", "images-png-skip-out");
    const pngQuantized = await publish(pngPaletteCtx, "wechat", "images-png-palette-out");
    expect(pngSkipped.changes).toHaveLength(0);
    expect(pngQuantized.changes).toHaveLength(1);
    expect(pngQuantized.changes[0]!.to).toBe("bg.png");
    expect(pngQuantized.changes[0]!.bytesAfter).toBeLessThan(gradPng.byteLength);

    const atlasLosslessCtx = await newProject(
      "atlas-lossless",
      [
        {
          use: "@takten/build/atlas",
          config: { formats: { wechat: { type: "png", palette: false } } },
        },
      ],
      { "sprite.webp": gradWebp },
    );
    const atlasPaletteCtx = await newProject(
      "atlas-palette",
      [
        {
          use: "@takten/build/atlas",
          config: {
            formats: { wechat: { type: "png", palette: true, quality: 58, dither: 0 } },
          },
        },
      ],
      { "sprite.webp": gradWebp },
    );
    const atlasLossless = await publish(atlasLosslessCtx, "wechat", "atlas-lossless-out");
    const atlasPalette = await publish(atlasPaletteCtx, "wechat", "atlas-palette-out");
    expect(atlasPalette.changes[0]!.bytesAfter).toBeLessThan(atlasLossless.changes[0]!.bytesAfter);

    // Synthesizing `.takten/takten.schema.json` with atlas & images plugins exposes `quality` and `dither`.
    await atlasPaletteCtx.build.ensureTypes();
    const atlasSchema = await Bun.file(
      join(atlasPaletteCtx.project.current.root, ".takten/takten.schema.json"),
    ).text();
    expect(atlasSchema).toContain('"dither"');
    expect(atlasSchema).toContain('"quality"');

    await paletteImgCtx.build.ensureTypes();
    const imagesSchema = await Bun.file(
      join(paletteImgCtx.project.current.root, ".takten/takten.schema.json"),
    ).text();
    expect(imagesSchema).toContain('"dither"');
  });
});

test("no target bundles anything of the tools or atlas, whether imported by package name or relative source path", async () => {
  const ctx = await newProject("bundle", [{ use: "@takten/build/atlas" }], {});
  const project = ctx.project.current;
  // Before anything bundles: Bun keeps what it found in a folder for as long as the process runs.
  await mkdir(join(project.root, "node_modules"), { recursive: true });
  await symlink(join(ENGINE_ROOT, "atlas"), join(project.root, "node_modules/sneaky-atlas"), "dir");
  await ctx.build.generate();
  const toolDirs = toolPackageFolders();
  const buildRuntimeDir = realpathSync(join(ENGINE_ROOT, "tools/build/src/runtime"));
  const bundle = (target: Target) =>
    bundleCode(project, target, gameEntry(project, target, { files: {}, regions: {} }));
  for (const target of ["web", "wechat", "douyin"] as const) {
    const { modules } = await bundle(target);
    expect(modules.some((path) => path.endsWith("src/main.ts"))).toBe(true);
    const tools = modules.filter((path) => {
      const real = existsSync(path) ? realpathSync(path) : path;
      return (
        /[/\\]sharp[@/\\]/.test(path) ||
        /scene[/\\]src[/\\](?:registry|document|resolve)/.test(path) ||
        (!real.startsWith(`${buildRuntimeDir}/`) &&
          toolDirs.some((dir) => real === dir || real.startsWith(`${dir}/`)))
      );
    });
    expect(tools).toEqual([]);
  }

  const entryDir = dirname(realpathSync(project.entry));
  const relAtlas = relative(entryDir, join(ENGINE_ROOT, "atlas/src/index.ts")).replaceAll(
    "\\",
    "/",
  );
  // A tools file that bundles for browsers, so the build reaches the check (tools files that need Bun fail earlier).
  const relTool = relative(entryDir, join(ENGINE_ROOT, "tools/build/src/pixiStatic.ts")).replaceAll(
    "\\",
    "/",
  );

  const audit = () =>
    Effect.runPromise(ctx.host.service(AuditServiceKey).pipe(Effect.flatMap((a) => a.run())));

  for (const spec of [
    "@takten/tools-host",
    "@takten/atlas",
    "@takten/atlas/plugin",
    relAtlas,
    relTool,
  ]) {
    await Bun.write(
      project.entry,
      `import * as forbidden from ${JSON.stringify(spec)};\nconsole.log(forbidden);\n${GAME}`,
    );
    await expect(bundle("web")).rejects.toThrow(
      /belongs to the tools and cannot be part of a game/,
    );
    await expect(ctx.build.stage("web", join(temp, "forbidden-tool-out"))).rejects.toThrow(
      /belongs to the tools and cannot be part of a game/,
    );
    const problems = await audit();
    expect(problems.some((p) => p.severity === "error")).toBe(true);
    expect(problems.map((p) => p.message).join("\n")).toContain(
      "belongs to the tools and cannot be part of a game",
    );
  }

  // Symlinked non-@takten package pointing into `packages/atlas` is also rejected via realpath.
  await Bun.write(
    project.entry,
    `import { defineAtlasConfig } from "sneaky-atlas";\nconsole.log(defineAtlasConfig);\n${GAME}`,
  );
  await expect(bundle("web")).rejects.toThrow(/belongs to the tools and cannot be part of a game/);
  await expect(ctx.build.stage("web", join(temp, "sneaky-atlas-out"))).rejects.toThrow(
    /belongs to the tools and cannot be part of a game/,
  );
  const sneakyProblems = await audit();
  expect(sneakyProblems.some((p) => p.severity === "error")).toBe(true);
  expect(sneakyProblems.map((p) => p.message).join("\n")).toContain(
    "belongs to the tools and cannot be part of a game",
  );
});

test("a module that a project plugin generates is the game's, and cannot import the tools or atlas", async () => {
  const root = join(temp, "plugin-module-tools");
  const fromModule = (file: string) =>
    relative(join(root, ".takten"), join(ENGINE_ROOT, file)).replaceAll("\\", "/");
  const sources: Record<string, string> = {
    "atlas-data": `export { defineAtlasConfig as data } from "@takten/atlas";`,
    "atlas-file": `export { defineAtlasConfig as data } from ${JSON.stringify(fromModule("atlas/src/index.ts"))};`,
    "tool-file": `export { pixiStaticCode as data } from ${JSON.stringify(fromModule("tools/build/src/pixiStatic.ts"))};`,
  };
  const plugin = `import { BuildServiceKey } from "@takten/build";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";
const sources = ${JSON.stringify(sources)};
export default definePlugin({
  name: "sneaky",
  requires: [BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        for (const [name, text] of Object.entries(sources)) {
          yield* build.module(name, { source: async () => text });
        }
      }),
    ),
});`;
  const ctx = await newProject(
    "plugin-module-tools",
    [{ use: "./plugins/sneaky.ts" }],
    {},
    {},
    { "plugins/sneaky.ts": plugin },
  );
  const forbidden = /belongs to the tools and cannot be part of a game/;
  for (const name of Object.keys(sources)) {
    await Bun.write(
      join(root, "src/main.ts"),
      `import { data } from "@project/${name}";\nconsole.log(data);\n${GAME}`,
    );
    await expect(Effect.runPromise(runHeadless(ctx.host, { steps: 1 }))).rejects.toThrow(forbidden);
    await expect(ctx.build.stage("web", join(temp, `plugin-module-${name}`))).rejects.toThrow(
      forbidden,
    );
  }
});

test("a game that imports its authoring file or a plugin is not built", async () => {
  const ctx = await newProject("authoring", [], {});
  const { root, entry } = ctx.project.current;
  const out = join(temp, "authoring-out");
  await Bun.write(join(root, "plugins/levels.ts"), `export const levels = () => "levels";`);
  await Bun.write(
    entry,
    `import { registry } from "./authoring";
import { levels } from "../plugins/levels";
console.log(registry, levels());
${GAME}`,
  );
  const { problems } = await ctx.build.stage("web", out);
  expect(problems.map((p) => p.code)).toEqual(["tools-code"]);
  expect(problems[0]?.message).toContain("src/authoring.ts");
  expect(problems[0]?.message).toContain("plugins/levels.ts");
});

test("a file the code imports as a URL fails the build by name", async () => {
  const ctx = await newProject("import-image", [], {});
  const { root, entry } = ctx.project.current;
  await Bun.write(join(root, "src/icon.png"), await image(2, 2, RED).png().toBuffer());
  await Bun.write(entry, `import icon from "./icon.png";\nconsole.log(icon);\n${GAME}`);
  await expect(ctx.build.stage("wechat", join(temp, "import-image-out"))).rejects.toThrow("icon");
});

test("the engine files behind a bundle are read anew each time, with imports added since and those of .tsx files", async () => {
  const dir = join(temp, "engine-scan");
  const [a, b, c] = ["a.ts", "b.ts", "c.tsx"].map((name) => join(dir, name)) as [
    string,
    string,
    string,
  ];
  await Bun.write(a, `import "./b";\n`);
  await Bun.write(b, "export const b = 1;\n");
  await Bun.write(c, "export const C = () => <b />;\n");
  const real = (paths: readonly string[]) => paths.map((path) => realpathSync(path)).sort();
  expect([...engineSourceInputs([a])].sort()).toEqual(real([a, b]));
  await Bun.write(a, `import "./b";\nimport "./c";\n`);
  expect([...engineSourceInputs([a])].sort()).toEqual(real([a, b, c]));
});

test("a scene with a component the registry does not know fails the build by name", async () => {
  const ctx = await newProject("bad-scene", [], {});
  const scene = join(ctx.project.current.root, "scenes/main.scene");
  await Bun.write(scene, `{"entities":{"a":{"Nope":{}}}}`);
  await expect(ctx.build.generate()).rejects.toThrow(/scenes\/main\.scene[^]*Nope/);
  await rm(scene);
  await expect(ctx.build.generate()).rejects.toThrow(scene);
});

test("a broken file of a format of the project fails the build with its place in the file", async () => {
  const ctx = await newProject("data-kind", [], {});
  const { root } = ctx.project.current;
  await Bun.write(
    join(root, "src/authoring.ts"),
    `import { DocumentError } from "@takten/scene";
${AUTHORING}
export const dataKinds = [{
  suffix: ".wave.json",
  normalize(raw, file) {
    if (raw.count > 0) return raw;
    throw new DocumentError({ issues: [{ file, path: "/count", message: "has to be positive" }] });
  },
  serialize: JSON.stringify,
}];`,
  );
  await Bun.write(join(root, "assets/1.wave.json"), `{"count":1}`);
  await ctx.build.generate();
  await Bun.write(join(root, "assets/2.wave.json"), `{"count":0}`);
  await expect(ctx.build.generate()).rejects.toThrow(
    "assets/2.wave.json#/count: has to be positive",
  );
});

test("two assets whose files differ in case only do not overwrite each other", async () => {
  const groups = { UI: { include: ["big/*"] }, ui: { include: ["small/*"] } };
  const ctx = await newProject("case", [{ use: "@takten/build/atlas", config: { groups } }], {
    "big/a.png": await image(4, 4, RED).png().toBuffer(),
    "small/a.png": await image(4, 4, BLUE).png().toBuffer(),
  });
  await expect(publish(ctx, "wechat", "case-out")).rejects.toThrow(/UI-0\.png.*ui-0\.png/);
});

test("an asset is served under its exact name only, and links do not lead out of the folder", async () => {
  const ctx = await newProject("links", [], { "hero.png": new Uint8Array([1]) });
  const project = ctx.project.current;
  await symlink(join(project.root, "src"), join(project.assetsDir, "src"));
  expect(await ctx.assets.read(project, "hero.png")).toBeDefined();
  expect(await ctx.assets.read(project, "Hero.png")).toBeUndefined();
  expect(await ctx.assets.read(project, "src/main.ts")).toBeUndefined();
});

test("a build does not leave out a folder that may not be read, and the rest of the assets are still found", async () => {
  const files = { "hero.png": new Uint8Array([1]), "closed/a.png": new Uint8Array([2]) };
  const ctx = await newProject("closed", [], files);
  const project = ctx.project.current;
  const folder = join(project.assetsDir, "closed");
  await chmod(folder, 0);
  try {
    expect(scanAssets(project).map(({ path }) => path)).toEqual(["hero.png"]);
    await expect(publish(ctx, "web", "closed-out")).rejects.toThrow(/closed.* may not be read/);
  } finally {
    await chmod(folder, 0o755);
  }
});

describe("open data context", () => {
  for (const target of ["wechat", "douyin"] as const) {
    test(`${target}: the script of the engine runs without the game`, async () => {
      const ctx = await newProject(
        `open-data-${target}`,
        [],
        {},
        {
          openDataContext: "@takten/platform-services/open-data",
        },
      );
      const { problems, dir } = await ctx.build.stage(
        target,
        join(temp, `open-data-${target}-out`),
      );
      expect(problems).toEqual([]);
      const { openDataContext } = await Bun.file(join(dir, "game.json")).json();
      const code = await Bun.file(join(dir, openDataContext, "index.js")).text();
      const listeners: unknown[] = [];
      const host = {
        onMessage: (listener: unknown) => listeners.push(listener),
        getSharedCanvas: () => ({ getContext: () => ({}) }),
      };
      new Function(target === "wechat" ? "wx" : "tt", code)(host);
      expect(listeners).toHaveLength(1);
    });
  }

  test("a project can bring its own, and a build without one declares none", async () => {
    const own = await newProject("open-data-own", [], {}, { openDataContext: "./src/friends.ts" });
    const { root } = own.project.current;
    await Bun.write(join(root, "src/friends.ts"), `globalThis.ran("own script");`);
    const { dir } = await own.build.stage("wechat", join(temp, "open-data-own-out"));
    const ran: string[] = [];
    const code = await Bun.file(join(dir, "openDataContext/index.js")).text();
    new Function("globalThis", code)({ ran: (text: string) => ran.push(text) });
    expect(ran).toEqual(["own script"]);

    const none = await newProject("open-data-none", [], {});
    const built = await none.build.stage("wechat", join(temp, "open-data-none-out"));
    expect(await Bun.file(join(built.dir, "game.json")).json()).not.toHaveProperty(
      "openDataContext",
    );
  });
});

test("a build folder can be read by whoever can read other new folders", async () => {
  const ctx = await newProject("mode", [], {});
  const { outDir } = await ctx.build.run("web");
  const ordinary = join(temp, "mode-ordinary");
  await mkdir(ordinary);
  expect((await stat(outDir)).mode).toBe((await stat(ordinary)).mode);
});

describe("code that must not ship", () => {
  const problems = async (
    name: string,
    main: string,
    files: Record<string, string> = {},
    plugins: object[] = [],
  ) => {
    const sources = { "src/main.ts": main + GAME, ...files };
    const ctx = await newProject(name, plugins, {}, {}, sources);
    const stage = await ctx.build.stage("wechat", join(temp, `${name}-out`));
    return stage.problems.map((p) => `${p.code} ${p.message}`).join("\n");
  };

  test("a plugin of the project, wherever it is", async () => {
    const found = await problems(
      "ship-plugin",
      `import { label } from "../extra/p"; console.log(label);`,
      {
        "extra/p.ts": `import { Layer } from "effect";
export const label = "plugin";
export default { name: "extra-p", layer: () => Layer.empty };`,
      },
      [{ use: "./extra/p.ts" }],
    );
    expect(found).toContain("extra/p.ts");
  });

  test("JavaScript that old phones lack, also in packages, but not what is asked for first", async () => {
    const js = {
      new: `export const sorted = (list) => {\n  return list.toSorted();\n};`,
      asked: `export const last = (list) =>
  Array.prototype.findLast ? list.findLast((x) => x > 1) : [...list].reverse().find((x) => x > 1);`,
      own: `class List { toReversed() { return 2; } }\nexport const own = () => new List().toReversed();`,
      // Neither the word elsewhere in the file nor a function by that name is a question.
      named: `export function findLast(list) { return list.findLast((x) => x > 1); }
export const copy = (value) => { try { return Promise.try(() => structuredClone(value)); } catch { return value; } };`,
    };
    const main = `import { sorted } from "new";
import { last } from "asked";
import { own } from "own";
import { copy, findLast } from "named";
const first = <T>(list: readonly T[]) => list[0];
const price = /(?<=\\$)\\d+/;
export const inputs = [];
export const configure = (_platform, options) => {
  console.log(sorted([2, 1]), last([1, 2]), own(), price.exec("$12"), copy(1), findLast([2]), first([1]));
  return Promise.withResolvers();
};
`;
    const packages = Object.entries(js).flatMap(([name, code]) => [
      [`node_modules/${name}/package.json`, JSON.stringify({ name, main: "i.js" })],
      [`node_modules/${name}/i.js`, code],
    ]);
    const start = `export const startScreen = () => () => {};\n\nconsole.log(Object.groupBy([1], String));`;
    const ctx = await newProject(
      "newer",
      [],
      {},
      { startScreen: { use: "./src/start.ts" } },
      {
        ...Object.fromEntries(packages),
        "src/main.ts": main,
        "src/start.ts": start,
      },
    );
    for (const target of ["web", "wechat"] as const) {
      const { problems } = await ctx.build.stage(target, join(temp, `newer-${target}`));
      const places = problems
        .filter(({ code }) => code === "newer-code")
        .map(({ file, line, message }) => `${file}:${line} ${message.split(" is ")[0]}`);
      expect(places.sort()).toEqual([
        "node_modules/named/i.js:1 findLast",
        "node_modules/named/i.js:2 Promise.try",
        "node_modules/named/i.js:2 structuredClone",
        "node_modules/new/i.js:2 toSorted",
        "src/main.ts:10 Promise.withResolvers",
        "src/main.ts:6 a lookbehind in a regular expression",
        "src/start.ts:3 Object.groupBy",
      ]);
    }
  });

  test("the byte loader checks for native decoding without hiding unguarded game calls", async () => {
    const ctx = await newProject(
      "binary-entry",
      [],
      { "late/extra.bin": Uint8Array.of(1) },
      { subpackages: { late: ["late/*"] } },
      {
        "src/main.ts": `import bytes from "./terrain.land" with { type: "bytes" };
import { decode } from "./decode.js";
console.log(bytes, decode("AQ=="));
${GAME}`,
        "src/decode.js": "export function decode(value) { return Uint8Array.fromBase64(value); }",
        "src/terrain.land": "field",
      },
    );
    for (const target of ["web", "wechat", "douyin"] as const) {
      const { problems } = await ctx.build.stage(target, join(temp, `binary-${target}`));
      expect(problems.map(({ code, file, line }) => [code, file, line])).toEqual([
        ["newer-code", "src/decode.js", 1],
      ]);
    }
  });

  test("calls that build code from strings, but not methods with the same name", async () => {
    const curve = `class Curve { eval(t = Math.max(1, 2)) { return t * 2; } }
console.log(new Curve().eval(Math.random()), "do not call eval(x) here", configure instanceof Function);`;
    expect(await problems("eval-method", curve)).toBe("");
    for (const [name, call] of [
      ["eval", `globalThis.eval?.("1")`],
      ["indirect", `(0, eval)("1")`],
      ["function", `new Function("return 1")()`],
    ]) {
      const found = await problems(`real-${name}`, `console.log(${call});`);
      expect(found).toContain("dynamic-code");
    }
  });
});

test("the code hash changes with the code of a run, and with nothing else", async () => {
  const main = `import { speed } from "../shared/speed"; import balance from "./balance.json";
import { Size } from "./size";
import { hp as hero } from "./hero/stats";
import { hp as boss } from "./boss/stats";
console.log(speed, balance.hp, Size.Big, hero, boss);
${GAME}`;
  const ctx = await newProject(
    "code-hash",
    [],
    {},
    {},
    {
      "src/main.ts": main,
      "src/balance.json": `{"hp":1}`,
      "src/size.ts": `export enum Size { Big = 1 }`,
      "src/hero/stats.ts": `export const hp = 1;`,
      "src/boss/stats.ts": `export const hp = 2;`,
      "shared/speed.ts": `export const speed = 1;`,
    },
  );
  const { root } = ctx.project.current;
  const hash = async () => (await hashCode(ctx.project.current)).hash;
  await ctx.build.generate();
  const first = await hash();
  await Bun.write(join(root, "src/unused.ts"), `export const unused = 1;`);
  await Bun.write(join(root, "dist/web/main.js"), `console.log("a build");`);
  expect(await hash()).toBe(first);
  await Bun.write(join(root, "shared/speed.ts"), `export const speed = 2;`);
  const second = await hash();
  expect(second).not.toBe(first);
  await Bun.write(join(root, "src/balance.json"), `{"hp":2}`);
  const third = await hash();
  expect(third).not.toBe(second);
  await Bun.write(join(root, "src/size.ts"), `export enum Size { Big = 2 }`);
  const fourth = await hash();
  expect(fourth).not.toBe(third);
  await Bun.write(join(root, "src/hero/stats.ts"), `export const hp = 2;`);
  await Bun.write(join(root, "src/boss/stats.ts"), `export const hp = 1;`);
  expect(await hash()).not.toBe(fourth);
});

test("the code hash of a project is the same in every folder", async () => {
  const hash = async (folder: string) => {
    const ctx = await newProject(folder, [], {}, { name: "same-project" });
    await ctx.build.generate();
    return (await hashCode(ctx.project.current)).hash;
  };
  expect(await hash("place/deep/er")).toBe(await hash("place-one"));
});

test("the code hash needs no scenes that compile, and does not depend on them", async () => {
  const main = `import { documents, prefabFiles, sceneEntities } from "@project/documents";
import { sceneEntities as byLayout } from "@project/prefabs";
export const lookups = { documents, prefabFiles, sceneEntities, byLayout };
${GAME}`;
  const ctx = await newProject("code-hash-fresh", [], {}, {}, { "src/main.ts": main });
  const project = ctx.project.current;
  const hash = async () => (await hashCode(project)).hash;
  const fresh = await hash();
  await ctx.build.generate();
  expect(await hash()).toBe(fresh);
  await Bun.write(join(project.root, "scenes/main.scene"), `{"entities":{"a":{}}}`);
  await ctx.build.generate();
  expect(await hash()).toBe(fresh);
  await Bun.write(join(project.root, "scenes/main.scene"), "not JSON");
  expect(await hash()).toBe(fresh);
});

test("a module given as text replaces the generated file, and one of the tools may import what the entry may", async () => {
  const main = `import { documents } from "@project/documents"; console.log(documents);`;
  const ctx = await newProject("module-text", [], {}, {}, { "src/main.ts": main });
  const project = ctx.project.current;
  const text = (mark: string) => `import { authoringFile } from "@takten/build";
import { registry } from ${JSON.stringify(join(project.root, "src/authoring.ts"))};
export const documents = [${JSON.stringify(mark)}, authoringFile, registry];`;
  const bundled = async () => {
    const source = `import ${JSON.stringify(project.entry)};`;
    const options = {
      modules: new Map([["documents", text("unsaved")]]),
      toolModules: new Set(["documents"]),
    };
    const { entry } = await bundleCode(project, "headless", source, options);
    return entry.text();
  };
  expect(await bundled()).toContain("unsaved");
  await ctx.build.generate();
  expect(await bundled()).toContain("unsaved");
});

test("the content hash covers prefabs that only code spawns, and the numbers of names", async () => {
  const prefab = (root: string) => `{"root":"${root}","entities":{"${root}":{}}}`;
  const ctx = await newProject("content-hash", [], {}, {}, { "slime.prefab": prefab("a") });
  const hash = async () => (await ctx.build.generate()).contentHashFrom("scenes/main.scene");
  const contentHash = await hash();
  await Bun.write(join(ctx.project.current.root, "slime.prefab"), prefab("b"));
  const changed = await hash();
  expect(changed).not.toBe(contentHash);
  const authoring = AUTHORING.replace("()", `({ names: { weapon: ["bow", "axe"] } })`);
  await Bun.write(join(ctx.project.current.root, "src/authoring.ts"), authoring);
  expect(await hash()).not.toBe(changed);
});

const entryMode = (layout?: string) => `
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { defineScene } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect, Schema } from "effect";
export const inputs = [];
export const configure = options => Effect.gen(function* () {
  const platform = yield* Platform;
  return createApp(options).use(transformPlugin).use(assetsPlugin).use(spritePlugin).use(headlessRender({ platform }));
});
export const scenes = [defineScene({
  id: "training-mode", layout: ${JSON.stringify(layout)}, params: Schema.Struct({ difficulty: Schema.Int }),
  onEnter({ params }) { if (params.difficulty !== 2) throw new Error("wrong difficulty"); }
})];`;
const trainingStart = { id: "training-mode", params: { difficulty: 2 } };

test("a code-only default builds and starts without any document", async () => {
  const ctx = await newProject(
    "code-entry",
    [],
    {},
    { startScene: trainingStart },
    { "src/main.ts": entryMode() },
  );
  await rm(join(ctx.project.current.root, "scenes"), { recursive: true });
  const result = await ctx.build.stage("web", join(temp, "code-entry-out"));
  expect(result.problems).toEqual([]);
  expect(result.configured.entry?.launch).toEqual({
    intent: "project",
    kind: "definition",
    ...trainingStart,
    paramsJson: '{"difficulty":2}',
  });
  expect(result.scenes).toEqual({});
  expect((await Effect.runPromise(runHeadless(ctx.host, { steps: 1 }))).steps).toBe(1);
});

test("a named startup reports missing and delayed dependencies before a mini-game ships", async () => {
  const layout = "rooms/hall.scene";
  const ctx = await newProject(
    "mode-delayed",
    [],
    { "late/map.json": new TextEncoder().encode("{}") },
    { startScene: trainingStart, subpackages: { delayed: { assets: ["late/*"] } } },
    {
      "src/main.ts": entryMode(layout),
      "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { defineComponent, u32 } from "@takten/ecs";
export const registry = new ComponentRegistry().register(defineComponent("Ground", { map: u32(0) }), {
  fields: { map: { asset: "map", inSteps: true } }
});`,
      [layout]: JSON.stringify({ entities: { floor: { Ground: { map: "late/map.json" } } } }),
    },
  );
  const bundle = await ctx.build.stage("wechat", join(temp, "mode-delayed-out"));
  expect(bundle.problems.map((p) => p.message).join()).toMatch(
    /training-mode.*late\/map.json.*delayed/,
  );
  await Bun.write(join(ctx.project.current.root, "src/main.ts"), entryMode("missing.scene"));
  const stale = await ctx.build.stage("douyin", join(temp, "mode-stale-out"));
  expect(stale.problems.map((p) => p.message).join()).toMatch(/training-mode.*missing.scene/);
});

test("renaming the layout preserves the mode, changes content and rejects its former path", async () => {
  const previous = "scenes/main.scene";
  const next = "scenes/renamed.scene";
  const ctx = await newProject(
    "mode-move",
    [],
    {},
    { startScene: trainingStart },
    {
      "src/main.ts": entryMode(previous),
    },
  );
  const run = async (scene?: typeof trainingStart) => {
    const { recording } = await Effect.runPromise(
      runHeadless(ctx.host, { steps: 3, seed: 12, scene, record: true }),
    );
    return recordingFromBytes(recording!);
  };
  const project = await run();
  const direct = await run(trainingStart);
  expect(askedTarget(project.contentHash)).toBeUndefined();
  expect(askedTarget(direct.contentHash)).toEqual(trainingStart);
  expect(direct.contentHash).not.toBe(project.contentHash);
  const root = ctx.project.current.root;
  await rm(join(root, previous));
  await Bun.write(join(root, next), '{"entities":{}}');
  await Bun.write(join(root, "src/main.ts"), entryMode(next));
  expect((await run()).contentHash).not.toBe(project.contentHash);
  await expect(
    Effect.runPromise(runHeadless(ctx.host, { steps: 0, scene: previous })),
  ).rejects.toThrow(/main.scene/);
  const moved = await Effect.runPromise(
    runHeadless(ctx.host, { steps: 3, scene: trainingStart, record: true }),
  );
  const replay = await Effect.runPromise(replayHeadless(ctx.host, moved.recording!));
  expect(replay.diverged).toBe(false);
});

for (const target of ["web", "wechat", "douyin", "native"] as const) {
  const hasHost = existsSync(
    join(ENGINE_ROOT, "native-host/target/release/libtakten_native.dylib"),
  );
  test.skipIf(target === "native" && !hasHost)(
    `${target} packages the startup mode, layout and main asset`,
    async () => {
      const file = "rooms/entry.scene";
      const ctx = await newProject(
        `entry-${target}`,
        [],
        { "entry.png": await image(1, 1, BLUE).png().toBuffer() },
        {
          startScene: trainingStart,
          targets: { web: { budgets: { main: 100_000_000, total: 200_000_000 } } },
        },
        {
          "src/main.ts": entryMode(file),
          "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["main"] } }).use(transform, sprite);`,
          [file]: JSON.stringify({
            entities: { "entry-prop": { Transform2D: {}, Sprite: { texture: "entry.png" } } },
          }),
        },
      );
      if (target === "web") {
        expect((await Effect.runPromise(runHeadless(ctx.host, { steps: 1 }))).steps).toBe(1);
      }
      if (target === "native") {
        await symlink(
          join(import.meta.dir, "../node_modules"),
          join(ctx.project.current.root, "node_modules"),
        );
      }
      const result = await ctx.build.stage(target, join(temp, `entry-${target}-out`));
      expect(result.problems).toEqual([]);
      expect(result.modules.filter((path) => path.endsWith("/transform3d.ts"))).toEqual([]);
      expect(result.configured.entry?.launch).toMatchObject({
        ...trainingStart,
        kind: "definition",
        intent: "project",
        layout: file,
      });
      expect(result.configured.entry?.catalog[0]?.params).toBeDefined();
      expect(result.files.find((f) => /assets\/entry.*\.png$/.test(f.path))?.asset).toBe(
        "entry.png",
      );
      expect(result.budgetReport?.target).toBe(target);
      if (target === "native") {
        const used = result.files.reduce((sum, file) => sum + file.bytes, 0);
        expect(result.budgetReport?.sizes).toEqual([
          { package: "main", used },
          { package: "total", used },
        ]);
      }
      const code = result.files.filter(
        (f) => f.path.endsWith(".js") || f.path.endsWith("/MacOS/entry-native"),
      );
      const artifacts = await Promise.all(
        code.map((f) => Bun.file(join(result.dir, f.path)).bytes()),
      );
      for (const marker of ["training-mode", "entry-prop", "entry.png", "difficulty"]) {
        expect(artifacts.some((bytes) => Buffer.from(bytes).includes(marker))).toBe(true);
      }
    },
  );
}

test("the start scene can be written with ./", async () => {
  const ctx = await newProject("dot-scene", [], {}, { startScene: "./scenes/main.scene" });
  expect((await ctx.build.stage("web", join(temp, "dot-scene-out"))).problems).toEqual([]);
});

test("only a mini game with an open data context is told that it has one", async () => {
  const main = `declare const ENGINE_OPEN_DATA_CONTEXT: boolean;
console.log(ENGINE_OPEN_DATA_CONTEXT ? "has-friends" : "no-friends");
${GAME}`;
  const config = { openDataContext: "./src/friends.ts" };
  const files = { "src/main.ts": main, "src/friends.ts": `console.log("script");` };
  const answer = async (name: string, target: Target, options: object) => {
    const ctx = await newProject(name, [], {}, options, files);
    const { dir } = await ctx.build.stage(target, join(temp, `${name}-out`));
    const scripts = [...new Bun.Glob("**/*.js").scanSync(dir)];
    const code = await Promise.all(scripts.map((path) => Bun.file(join(dir, path)).text()));
    return code.join().match(/(?:has|no)-friends/g);
  };
  expect(await answer("flag-on", "wechat", config)).toEqual(["has-friends"]);
  expect(await answer("flag-off", "wechat", {})).toEqual(["no-friends"]);
  expect(await answer("flag-web", "web", config)).toEqual(["no-friends"]);
});

describe("a game that asks for WebGPU", () => {
  const drawing = (options: string, before = "") => `import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core"; import { Platform } from "@takten/platform";
import { pixiRender } from "@takten/render-pixi"; import { Effect } from "effect";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
${before}
export const inputs = [];
export const configure = (options) => Effect.gen(function* () { const platform = yield* Platform;
  return createApp(options).use(transformPlugin).use(assetsPlugin).use(spritePlugin)
    .use(pixiRender({ ${options} })); });
`;
  const shader = (wgsl = "") => `import { defineShader } from "@takten/render";
export const hint = "call defineShader() first";
export const glow = defineShader({
  name: "glow",
  uniforms: {},
  fragment: "vec4 effect(vec2 uv) { return source(uv); }",${wgsl}
});
`;
  const WGSL = `
  wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }",`;

  async function staged(ctx: TestBuildHost, target: Target, out: string) {
    const { dir, modules, problems, warnings } = await ctx.build.stage(target, join(temp, out));
    expect(modules.some((path) => path.includes("/three/"))).toBeFalse();
    const scripts = [...new Bun.Glob("**/*.js").scanSync(dir)];
    const code = await Promise.all(scripts.map((path) => Bun.file(join(dir, path)).text()));
    return {
      // Only the WebGPU renderer makes these.
      hasWebGPU: code.some((text) => text.includes("createRenderPipeline(")),
      problems: [...problems, ...warnings]
        .filter(({ code: id }) => id === "webgpu")
        .map(formatProblem),
    };
  }

  test("ships the code of WebGPU, and other games do not", async () => {
    const project = (name: string, options: string) =>
      newProject(name, [], {}, {}, { "src/main.ts": drawing(options) });
    const on = await project("webgpu-on", 'backend: "webgpu"');
    // The build calls `configure`, which may load files.
    await Bun.write(join(on.project.current.root, "assets/level.json"), "{}");
    const main = drawing('backend: "webgpu"').replace(
      "return createApp(options)",
      "(yield* platform.fetchText('level.json')); return createApp(options)",
    );
    await Bun.write(join(on.project.current.root, "src/main.ts"), main);
    expect(await staged(on, "web", "webgpu-on-out")).toEqual({ hasWebGPU: true, problems: [] });
    const off = await project("webgpu-off", "");
    expect(await staged(off, "web", "webgpu-off-out")).toEqual({ hasWebGPU: false, problems: [] });
  });

  test("cannot be built for a mini game, unless it asks on the web only", async () => {
    const always = { "src/main.ts": drawing('backend: "webgpu"') };
    const web = 'backend: import.meta.env.PLATFORM === "web" ? "webgpu" : "webgl2"';
    const ctx = await newProject("webgpu-mini", [], {}, {}, always);
    for (const target of ["wechat", "douyin"] as const) {
      const { problems } = await staged(ctx, target, `webgpu-${target}`);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(`backend: "webgpu", and ${target} has no WebGPU`);
      expect(problems[0]).toContain("src/main.ts:10");
    }
    await Bun.write(join(ctx.project.current.root, "src/main.ts"), drawing(web));
    const mini = await staged(ctx, "wechat", "webgpu-web-only");
    expect(mini).toEqual({ hasWebGPU: false, problems: [] });
    expect((await staged(ctx, "web", "webgpu-web-only-web")).hasWebGPU).toBe(true);
  });

  test("is warned if it decides in the browser, and can decide in a JSON file", async () => {
    const main = (backend: string) =>
      drawing(`backend: ${backend}`, 'import draw from "./draw.json";');
    const ctx = await newProject(
      "webgpu-decides",
      [],
      {},
      {},
      { "src/main.ts": main('platform.webGPU ? "webgpu" : draw.backend') },
    );
    const { root } = ctx.project.current;
    await Bun.write(join(root, "src/draw.json"), '{ "backend": "webgl2" }');
    const unknown = await staged(ctx, "web", "webgpu-decides-out");
    expect(unknown.hasWebGPU).toBe(false);
    expect(unknown.problems).toHaveLength(1);
    expect(unknown.problems[0]).toMatch(/^warning .*src\/main\.ts/);

    await Bun.write(join(root, "src/main.ts"), main("draw.backend"));
    await Bun.write(join(root, "src/draw.json"), '{ "backend": "webgpu" }');
    const json = await staged(ctx, "web", "webgpu-decides-json");
    expect(json).toEqual({ hasWebGPU: true, problems: [] });
  });

  test("is told every shader without WGSL at once, from code and from files", async () => {
    const main = drawing(
      'backend: "webgpu"',
      'export * as a from "./a";\nexport * as b from "./b";',
    );
    const file = {
      name: "mist",
      uniforms: {},
      fragment: "vec4 effect(vec2 uv) { return source(uv); }",
    };
    const ctx = await newProject(
      "webgpu-wgsl",
      [],
      { "mist.shader.json": new TextEncoder().encode(JSON.stringify(file)) },
      {},
      { "src/main.ts": main, "src/a.ts": shader(), "src/b.ts": shader() },
    );
    const missing = async () => (await staged(ctx, "web", "webgpu-wgsl-out")).problems;
    const [first = "", ...others] = await missing();
    expect(others).toEqual([]);
    for (const at of ["src/a.ts:3", "src/b.ts:3"]) expect(first).toContain(`"glow" (${at})`);
    expect(first).toContain('"mist" (assets/mist.shader.json)');

    await Bun.write(join(ctx.project.current.root, "src/a.ts"), shader(WGSL));
    const [second = ""] = await missing();
    expect(second).not.toContain("src/a.ts");
    expect(second).toContain("src/b.ts:3");
  });

  test("is understood with renamed imports, and its texts stay as they are", async () => {
    const main = drawing('backend: "webgpu"', 'import { hint } from "./glow";')
      .replace("import { pixiRender }", "import { pixiRender as draw }")
      .replace("pixiRender({", "(hint === 'call defineShader(x) first' ? draw : undefined)({");
    const glow = `import * as render from "@takten/render";
export const hint = "call defineShader(x) first";
const fragment = "vec4 effect(vec2 uv) { return source(uv); }";
export const shaders = ["glow"].map((name) => render.defineShader({ name, uniforms: {}, fragment }));
`;
    const sources = { "src/main.ts": main, "src/glow.ts": glow };
    const ctx = await newProject("webgpu-renamed", [], {}, {}, sources);
    // Builds of one process must not see each other's calls.
    const [first, second] = await Promise.all(
      ["a", "b"].map((out) => staged(ctx, "web", `webgpu-renamed-${out}`)),
    );
    expect(first?.problems).toHaveLength(1);
    expect(first?.problems[0]).toContain('"glow" (src/glow.ts:4)');
    expect(second).toEqual(first);
  });

  test("cannot ask for two backends", async () => {
    const two = drawing('backend: "webgpu"').replace(
      "createApp(options)",
      'pixiRender({ backend: "webgl2" }) && createApp(options)',
    );
    const ctx = await newProject("webgpu-two", [], {}, {}, { "src/main.ts": two });
    await expect(ctx.build.stage("web", join(temp, "webgpu-two-out"))).rejects.toThrow(
      /"webgl2" at src\/main\.ts:9 and "webgpu" at src\/main\.ts:10/,
    );
  });
});

test("high performance+ is only on if the project says so", async () => {
  const gameJson = async (name: string, target: "wechat" | "douyin", config: object) => {
    const ctx = await newProject(name, [], {}, { targets: { [target]: config } });
    const { dir } = await ctx.build.stage(target, join(temp, `${name}-out`));
    return Bun.file(join(dir, "game.json")).json();
  };
  const plus = { highPerformancePlus: true };
  expect(await gameJson("plus-wechat", "wechat", plus)).toMatchObject({
    iOSHighPerformance: true,
    "iOSHighPerformance+": true,
  });
  expect(await gameJson("plus-douyin", "douyin", plus)).toMatchObject({
    enableIOSHighPerformanceModePlus: true,
  });
  expect(await gameJson("plus-off", "wechat", {})).not.toHaveProperty("iOSHighPerformance+");
});

/** Where `marker` of the generated script comes from, according to its map. */
async function originOf(code: string, map: string, marker: string) {
  const offset = code.indexOf(marker);
  if (offset < 0) throw new Error(`the script does not contain ${marker}`);
  const before = code.slice(0, offset).split("\n");
  // Both count from 0. Bun's `findOrigin` finds nothing.
  const found = new SourceMap(JSON.parse(map)).findEntry(
    before.length - 1,
    before.at(-1)?.length ?? 0,
  );
  if (!("originalSource" in found)) throw new Error(`the map does not cover ${marker}`);
  return { source: found.originalSource, line: found.originalLine + 1 };
}

describe("releases can be traced back to their sources", () => {
  const files = {
    // The import in a function makes a chunk of its own on the web.
    "src/main.ts": `${GAME}\n
console.log("find-main", import.meta.env.BUILD_ID);
void import("./later").then((later) => later.run());\n`,
    "src/later.ts": `// stage\n\nexport const run = () => console.log("find-later", "鑫");\n`,
  };
  const lineOf = (file: keyof typeof files, marker: string) =>
    files[file].split("\n").findIndex((text) => text.includes(marker)) + 1;

  for (const target of ["web", "wechat"] as const) {
    test(`${target}: the maps lead to the lines of the sources, and are not in the output`, async () => {
      const ctx = await newProject(`maps-${target}`, [], {}, {}, files);
      const report = await ctx.build.run(target);
      const origins: Record<string, unknown> = {};
      for (const [path, map] of Object.entries(report.sourceMaps)) {
        const code = await Bun.file(join(report.outDir, path)).text();
        expect(code).not.toContain("sourceMappingURL");
        if (code.includes("find-main")) expect(code).toContain(report.buildId);
        for (const marker of ["find-main", "find-later"]) {
          if (code.includes(marker)) origins[marker] = await originOf(code, map, `"${marker}"`);
        }
      }
      expect(origins).toEqual({
        "find-main": {
          source: expect.stringMatching(/src\/main\.ts$/),
          line: lineOf("src/main.ts", "find-main"),
        },
        "find-later": {
          source: expect.stringMatching(/src\/later\.ts$/),
          line: lineOf("src/later.ts", "find-later"),
        },
      });
      const scripts = report.files.filter(({ path }) => path.endsWith(".js"));
      const mapped = scripts.map(({ path }) => path);
      // The page has the script of the start screen.
      if (target === "web") mapped.push("index.html");
      expect(Object.keys(report.sourceMaps).sort()).toEqual(mapped.sort());
      expect(report.files.filter(({ path }) => path.endsWith(".map"))).toEqual([]);
    });

    test(`${target}: the project's own start screen has the build id, which depends on it`, async () => {
      const screen = (word: string) =>
        `document.title = "${word} " + import.meta.env.BUILD_ID;\nexport const startScreen = () => () => {};\n`;
      const config = { startScreen: { use: "./src/start.ts" } };
      const name = `start-id-${target}`;
      const ctx = await newProject(name, [], {}, config, {
        ...files,
        "src/start.ts": screen("one"),
      });
      const stage = async (word: string) => {
        const { dir, buildId } = await ctx.build.stage(target, join(temp, `${name}-${word}`));
        const script = target === "web" ? "index.html" : "game.js";
        expect(await Bun.file(join(dir, script)).text()).toContain(`${word} ${buildId}`);
        return buildId;
      };
      const first = await stage("one");
      await Bun.write(join(ctx.project.current.root, "src/start.ts"), screen("two"));
      expect(await stage("two")).not.toBe(first);
    });

    test(`${target}: the build id follows the code and the names of assets, not the folder`, async () => {
      let builds = 0;
      const id = async (ctx: TestBuildHost) =>
        (await ctx.build.stage(target, join(temp, `id-${target}-${builds++}`))).buildId;
      const release = (letter: string) => ({
        ...files,
        "src/main.ts": `${files["src/main.ts"]}if (import.meta.env.BUILD_ID !== "") console.log("${letter}");`,
      });
      const ctx = await newProject(`id-${target}-one`, [], {}, { name: "same" }, release("A"));
      const { root } = ctx.project.current;
      const first = await id(ctx);
      const other = await newProject(`id-${target}/two`, [], {}, { name: "same" }, release("A"));
      expect(await id(other)).toBe(first);
      await Bun.write(join(root, "src/main.ts"), release("B")["src/main.ts"]);
      const second = await id(ctx);
      expect(second).not.toBe(first);
      await Bun.write(join(root, "assets/new.bin"), "x");
      expect(await id(ctx)).not.toBe(second);
    });
  }
});

async function collisionProject(name: string) {
  const path = "collision/gangway.collision.json";
  const source = "collision/gangway.glb";
  const recipe = { source, kind: "trimesh", name: "gangway" };
  const scene = (type: string) =>
    JSON.stringify({
      entities: {
        a: {
          prefab: "prefabs/ramp",
          overrides: { root: { Transform3D: { x: 5 }, RigidBody3D: { type } } },
        },
      },
    });
  const ctx = await newProject(
    name,
    [{ use: "@takten/media/collision" }],
    {},
    {},
    {
      [path]: JSON.stringify(recipe),
      "src/authoring.ts": `
      import { baked } from "@project/collision";
      import { ComponentRegistry } from "@takten/scene";
      import { authoring } from "@takten/transform/authoring";
      import { physics3dAuthoring } from "@takten/physics3d/authoring";
      import { geometryCatalog3D } from "@takten/physics3d";
      export const navigation3D=[{scene:"scenes/main.scene",profile:{radius:.12,height:.4,climb:.11,slope:38,cellSize:.1,cellHeight:.05}}];
      const catalog = geometryCatalog3D([...baked, {name:"terrain",kind:"heightfield",rows:1,columns:1,width:1,depth:1,heights:[0,0,0,0]}]);
      export const registry=new ComponentRegistry({ names:{physics3d:["world"]} }).use(authoring,physics3dAuthoring(catalog));
    `,
      "prefabs/ramp.prefab": JSON.stringify({
        root: "root",
        entities: {
          root: { Transform3D: {}, RigidBody3D: { type: "fixed" } },
          ramp: {
            parent: "root",
            Transform3D: { x: 1 },
            Collider3D: { shape: "trimesh", geometry: "gangway", x: 0.5 },
          },
          trigger: { parent: "root", Collider3D: { sensor: true } },
        },
      }),
      "scenes/main.scene": scene("fixed"),
    },
  );
  const { root } = ctx.project.current;
  await Bun.write(
    join(root, source),
    Bun.file(new URL("../../media/tests/fixtures/gangway.glb", import.meta.url)),
  );
  const update = (x: number) =>
    Bun.write(
      join(root, path),
      JSON.stringify({ ...recipe, transform: [1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0] }),
    );
  const publication = async () => ({
    collision: await Bun.file(join(root, ".takten/collision.ts")).text(),
    documents: await Bun.file(join(root, ".takten/documents.ts")).text(),
    manifest: await Bun.file(join(root, ".takten/.types-manifest.json")).text(),
  });
  return { ctx, root, path, recipe, scene, update, publication };
}

async function pauseNextGeneration(ctx: TestBuildHost) {
  const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  let first = true;
  await Effect.runPromise(
    service
      .module("pause", {
        async source() {
          if (first) {
            first = false;
            entered.resolve();
            await release.promise;
          }
          return "export {};";
        },
      })
      .pipe(Scope.provide(scope)),
  );
  return { entered: entered.promise, release: release.resolve };
}

for (const [older, newer] of [
  ["generate", "ensureTypes"],
  ["ensureTypes", "generate"],
  ["ensureTypes", "ensureTypes"],
  ["generateModules", "ensureTypes"],
  ["generate", "cliTypes"],
] as const) {
  test(`${newer} supersedes an older ${older} across the map, collision module and manifest`, async () => {
    const { ctx, update, publication } = await collisionProject(`collision-${older}-${newer}`);
    const initial = await ctx.build.generate();
    const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
    const pause = await pauseNextGeneration(ctx);
    const run = {
      generate: () => ctx.build.generate(),
      generateModules: () => Effect.runPromise(service.generateModules()),
      ensureTypes: () => ctx.build.ensureTypes(undefined, new Set(["modules", "documents"])),
      cliTypes: async () => {
        const cli = join(import.meta.dir, "../../cli/src/main.ts");
        const child = Bun.spawn(
          [process.execPath, cli, "types", ctx.project.current.root, "--json"],
          {
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [code, out, err] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(code, out + err).toBe(0);
      },
    };
    const old = run[older]();
    let current;
    try {
      expect(await Promise.race([pause.entered, old])).toBeUndefined();
      await update(2);
      await run[newer]();
      current = await publication();
    } finally {
      pause.release();
    }
    const result = await old;
    if (older === "ensureTypes") expect(result).toEqual([]);
    expect(current.collision).not.toBe(initial.modules!.get("collision")!);
    expect(current.documents).not.toContain(initial.navigation3D!["scenes/main.scene"]!.digest);
    expect(await publication()).toEqual(current);
  });
}

test("authoring can repair an invalid scene using new geometry without replacing the published map or catalog", async () => {
  const { ctx, root, scene, update, publication } = await collisionProject("collision-repair");
  const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
  const initial = await ctx.build.generate();
  const lastGood = await publication();
  await update(2);
  await Bun.write(join(root, "scenes/main.scene"), '{"entities":{}}');
  const modules = await Effect.runPromise(service.generateModules());
  expect(await publication()).toEqual(lastGood);
  const { registry } = await loadAuthoring(ctx.project.current, modules);
  expect(registry.geometry3D?.fingerprint).not.toBe(initial.geometry3D?.fingerprint);
  await expect(Effect.runPromise(service.prepareDev())).rejects.toThrow(/fixed/i);
  const problems: Problem[] = [];
  await ctx.build.ensureTypes(undefined, new Set(["documents"]), undefined, (found) =>
    problems.push(...found),
  );
  expect(problems).toMatchObject([
    { file: "scenes/main.scene", code: "document", message: expect.stringContaining("fixed") },
  ]);
  expect(await publication()).toEqual(lastGood);
  await Bun.write(join(root, "scenes/main.scene"), scene("fixed"));
  const repaired = await ctx.build.generate();
  expect(repaired.geometry3D?.fingerprint).toBe(registry.geometry3D?.fingerprint);
  expect((await publication()).documents).toContain(
    repaired.navigation3D!["scenes/main.scene"]!.digest,
  );
});

test("a bake cannot certify a recipe edited while its generated catalog was pending", async () => {
  const { ctx, update, publication, path } = await collisionProject("collision-input");
  const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
  await ctx.build.generate();
  const lastGood = await publication();
  const pause = await pauseNextGeneration(ctx);
  await update(1);
  const old = Effect.runPromise(service.prepareDev());
  try {
    expect(await Promise.race([pause.entered, old])).toBeUndefined();
    await update(2);
  } finally {
    pause.release();
  }
  const pending = await old;
  expect(pending.publish(pending.documents.models)).toBe(false);
  expect(await publication()).toEqual(lastGood);
  expect(detectStaleTypes(ctx.project.current).staleInputs).toContain(path);
  await ctx.build.ensureTypes();
  expect(detectStaleTypes(ctx.project.current).fresh).toBe(true);
});

test.each(["prefab", "scene"])(
  "a new identical %s after enumeration cannot enter the published manifest",
  async (kind) => {
    const { ctx, root, publication } = await collisionProject("late-" + kind);
    const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
    await ctx.build.generate();
    const before = await publication();
    const original = kind === "scene" ? "scenes/main.scene" : "prefabs/ramp.prefab";
    const added = "copy." + kind;
    // Authoring loads between path enumeration and document compilation.
    const authoring = Bun.file(join(root, "src/authoring.ts"));
    await Bun.write(
      authoring,
      `${await authoring.text()}
    import { copyFileSync } from "node:fs";
    copyFileSync(${JSON.stringify(join(root, original))}, ${JSON.stringify(join(root, added))});
  `,
    );
    const pending = await Effect.runPromise(service.prepareDev());
    expect(await Bun.file(join(root, added)).text()).toBe(
      await Bun.file(join(root, original)).text(),
    );
    expect({
      compiled: Object.hasOwn(pending.documents.data, added),
      published: pending.publish(pending.documents.models),
      certified: detectStaleTypes(ctx.project.current).fresh,
    }).toEqual({ compiled: false, published: false, certified: false });
    expect(await publication()).toEqual(before);
    expect(detectStaleTypes(ctx.project.current).staleInputs).toContain(added);
    await ctx.build.ensureTypes();
    expect((await publication()).documents).toContain(added);
    expect(detectStaleTypes(ctx.project.current).fresh).toBeTrue();
  },
);

test("planar publication tracks base documents while each target reads its own asset bytes", async () => {
  const prefab = (id: string) => JSON.stringify({ root: id, entities: { [id]: {} } });
  const file = "assets/unit.prefab";
  const ctx = await newProject(
    "document-overrides",
    [{ use: "@takten/build/overrides", config: { wechat: { dir: "wx" }, douyin: { dir: "tt" } } }],
    {},
    {},
    {
      [file]: prefab("base"),
      "wx/unit.prefab": prefab("wechat"),
      "tt/unit.prefab": prefab("douyin"),
    },
  );
  const project = ctx.project.current;
  const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
  const pending = await Effect.runPromise(service.prepareDev());
  expect(ctx.assets.kinds(project).get("prefab")).toEqual([file]);
  for (const target of ["web", "wechat", "douyin", "native"] as const) {
    const { data } = await ctx.build.generate(undefined, target);
    expect(Object.keys(data)).toEqual([file, "scenes/main.scene"]);
    expect(data[file]?.entities[0]?.id).toBe(
      target === "web" || target === "native" ? "base" : target,
    );
  }
  await Bun.write(join(project.root, "wx/unit.prefab"), prefab("changed"));
  expect(pending.publish(pending.documents.models)).toBeTrue();
  expect(detectStaleTypes(project).fresh).toBeTrue();
  await Bun.write(join(project.root, file), prefab("edit"));
  expect(pending.publish(pending.documents.models)).toBeFalse();
  expect(detectStaleTypes(project).staleInputs).toEqual([file]);
  await ctx.build.ensureTypes(undefined, new Set(["documents"]));
  const next = await Effect.runPromise(service.prepareDev());
  await Bun.write(join(project.root, "added.prefab"), prefab("edit"));
  expect(next.publish(next.documents.models)).toBeFalse();
});

test("a failed planar manifest write restores the previous documents and prefab types", async () => {
  const ctx = await newProject("planar-manifest", [], {});
  const { root } = ctx.project.current;
  await ctx.build.ensureTypes();
  const published = () =>
    Promise.all(
      ["documents.ts", "prefabs.ts"].map((name) => Bun.file(join(root, ".takten", name)).text()),
    );
  const before = await published();
  await Bun.write(join(root, "item.prefab"), '{"root":"item","entities":{"item":{}}}');
  const manifest = join(root, ".takten/.types-manifest.json");
  await chmod(manifest, 0o444);
  try {
    await expect(ctx.build.ensureTypes(undefined, new Set(["documents"]))).rejects.toThrow(
      /read-only/,
    );
    expect(await published()).toEqual(before);
  } finally {
    await chmod(manifest, 0o644);
  }
});

test("baked geometry changes content identity while game source changes code identity", async () => {
  const { ctx, root, update } = await collisionProject("collision-identity");
  const entry = join(root, "src/main.ts");
  const source =
    GAME + '\nimport { baked } from "@project/collision";\nexport const shapes = baked;';
  await Bun.write(entry, source);
  const identity = async () => {
    const built = await ctx.build.generate();
    const project = ctx.project.current;
    const authoring = await loadAuthoring(project);
    return {
      code: (await hashCode(project, authoring.files)).hash,
      content: built.contentHashFrom("scenes/main.scene"),
    };
  };
  const initial = await identity();
  await update(1);
  const moved = await identity();
  expect(moved.code).toBe(initial.code);
  expect(moved.content).not.toBe(initial.content);
  await Bun.write(entry, source.replace("shapes = baked", "shapes = baked.slice(1)"));
  expect((await identity()).code).not.toBe(moved.code);
});

test("a pending page is tied to its physical placement and navigation profile", async () => {
  const { ctx, root } = await collisionProject("collision-page");
  const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
  for (const [path, before, after] of [
    ["scenes/main.scene", '"x":5', '"x":6'],
    ["src/authoring.ts", "radius:.12", "radius:.14"],
  ] as const) {
    const candidate = await Effect.runPromise(service.prepareDev());
    const file = Bun.file(join(root, path));
    const source = await file.text();
    expect(source).toContain(before);
    await Bun.write(file, source.replace(before, after));
    expect(candidate.publish(candidate.documents.models)).toBe(false);
    const updated = await Effect.runPromise(service.prepareDev());
    expect(updated.publish(updated.documents.models)).toBe(true);
    expect(updated.documents.navigation3D).not.toEqual(candidate.documents.navigation3D);
  }
});

test("an imported navigation profile outside src invalidates the page and on-disk map", async () => {
  const { ctx, root } = await collisionProject("collision-profile");
  const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
  const entry = Bun.file(join(root, "src/authoring.ts"));
  const profile = "config/radius.ts";
  await Bun.write(join(root, profile), "export const radius = 0.12;");
  await Bun.write(
    entry,
    'import { radius } from "../config/radius";\n' +
      (await entry.text()).replace("radius:.12", "radius"),
  );
  const pending = await Effect.runPromise(service.prepareDev());
  expect(detectStaleTypes(ctx.project.current).fresh).toBe(true);
  await Bun.write(join(root, profile), "export const radius = 0.14;");
  expect(detectStaleTypes(ctx.project.current).staleInputs).toEqual([profile]);
  expect(pending.publish(pending.documents.models)).toBe(false);
  const updated = await ctx.build.generate();
  expect(updated.navigation3D).not.toEqual(pending.documents.navigation3D);
  expect(detectStaleTypes(ctx.project.current).fresh).toBe(true);
});

test("types rejects an outdated map after loss of the input manifest", async () => {
  const { ctx, root } = await collisionProject("collision-lost-manifest");
  const entry = Bun.file(join(root, "src/authoring.ts"));
  const profile = join(root, "config/radius.ts");
  await Bun.write(profile, "export const radius = 0.12;");
  await Bun.write(
    entry,
    'import { radius } from "../config/radius";\n' +
      (await entry.text()).replace("radius:.12", "radius") +
      "\nif (process.env.TAKTEN_TEST_EDIT_RADIUS) await Bun.write(" +
      JSON.stringify(profile) +
      ', "export const radius = 0.14;");',
  );
  const initial = await ctx.build.generate();
  const manifest = ".takten/.types-manifest.json";
  rmSync(join(root, manifest));
  const command = [
    process.execPath,
    join(import.meta.dir, "../../cli/src/main.ts"),
    "types",
    root,
    "--json",
  ];
  const generate = Bun.spawnSync(command, {
    env: { ...process.env, TAKTEN_TEST_EDIT_RADIUS: "1" },
  });
  expect(generate.exitCode, generate.stderr.toString()).toBe(1);
  expect(JSON.parse(generate.stdout.toString()).result).toEqual({ generated: false });
  const check = Bun.spawnSync([...command, "--check"]);
  expect(check.exitCode, check.stderr.toString()).toBe(1);
  expect(JSON.parse(check.stdout.toString()).result).toMatchObject({
    fresh: false,
    staleOutputs: [manifest],
  });
  const updated = await ctx.build.generate();
  expect(updated.navigation3D).not.toEqual(initial.navigation3D);
  expect(detectStaleTypes(ctx.project.current).fresh).toBe(true);
});

test("types reports a stale cold bake instead of certifying missing files", async () => {
  const { root, path, recipe } = await collisionProject("collision-cli-input");
  const entry = Bun.file(join(root, "src/authoring.ts"));
  // The registry runs between the collision bake and the navigation bake.
  await Bun.write(
    entry,
    (await entry.text()) +
      "\nawait Bun.write(" +
      JSON.stringify(join(root, path)) +
      "," +
      JSON.stringify(JSON.stringify(recipe, null, 2)) +
      ");",
  );
  const cli = join(import.meta.dir, "../../cli/src/main.ts");
  const result = Bun.spawnSync([process.execPath, cli, "types", root, "--json"]);
  expect(result.exitCode, result.stderr.toString()).toBe(1);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({
    ok: false,
    problems: [{ code: "types" }],
    result: { generated: false },
  });
  expect(existsSync(join(root, ".takten/documents.ts"))).toBe(false);
});

test("a clean CLI build started from a publication notice owns the entire map and catalog", async () => {
  const { ctx, root, path, recipe, update, publication } =
    await collisionProject("collision-notify");
  await ctx.build.generate();
  await update(1);
  let notified = false;
  await ctx.build.ensureTypes(undefined, undefined, ({ file }) => {
    if (file !== ".takten/collision.ts" || notified) return;
    notified = true;
    rmSync(join(root, ".takten"), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify(recipe));
    const cli = join(import.meta.dir, "../../cli/src/main.ts");
    const child = Bun.spawnSync([process.execPath, cli, "types", root, "--json"]);
    expect(child.exitCode, child.stderr.toString()).toBe(0);
  });
  expect(notified).toBe(true);
  const accepted = await publication();
  expect(detectStaleTypes(ctx.project.current).fresh).toBe(true);
  await ctx.build.generate();
  expect(await publication()).toEqual(accepted);
});

test("a clean rebuild supersedes a pending first generation across removal of .takten", async () => {
  const { ctx, root, update, publication } = await collisionProject("collision-clean");
  const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
  const pause = await pauseNextGeneration(ctx);
  const old = Effect.runPromise(service.prepareDev());
  let current;
  try {
    expect(await Promise.race([pause.entered, old])).toBeUndefined();
    await rm(join(root, ".takten"), { recursive: true });
    await update(2);
    await ctx.build.generate();
    current = await publication();
  } finally {
    pause.release();
  }
  const pending = await old;
  expect(pending.publish(pending.documents.models)).toBe(false);
  expect(await publication()).toEqual(current);
});

test("a failed newer type generation prevents an older build from publishing over the last good map", async () => {
  const { ctx, update, publication, root, path, recipe } =
    await collisionProject("collision-failed");
  const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
  const initial = await ctx.build.generate();
  const lastGood = await publication();
  const pause = await pauseNextGeneration(ctx);
  await update(2);
  const old = Effect.runPromise(service.prepareDev());
  try {
    expect(await Promise.race([pause.entered, old])).toBeUndefined();
    await Bun.write(join(root, path), JSON.stringify({ ...recipe, limits: { vertices: 3 } }));
    await expect(ctx.build.ensureTypes()).rejects.toThrow(/vertices: 4 exceeds limit 3/);
  } finally {
    pause.release();
  }
  const prepared = await old;
  expect(prepared.documents.navigation3D).not.toEqual(initial.navigation3D);
  expect(prepared.publish(prepared.documents.models)).toBe(false);
  expect(await publication()).toEqual(lastGood);
});

test("a failed map or manifest write restores the published geometry and permits the next build", async () => {
  const { ctx, update, publication, root } = await collisionProject("collision-write");
  await ctx.build.generate();
  const lastGood = await publication();
  await update(2);
  for (const file of ["documents.ts", ".types-manifest.json"]) {
    const output = join(root, ".takten", file);
    await chmod(output, 0o444);
    try {
      await expect(
        ctx.build.ensureTypes(undefined, new Set(["modules", "documents"])),
      ).rejects.toThrow(`${file} is read-only`);
      expect(await publication()).toEqual(lastGood);
    } finally {
      await chmod(output, 0o644);
    }
  }
  const current = await ctx.build.generate();
  expect((await publication()).documents).toContain(
    current.navigation3D!["scenes/main.scene"]!.digest,
  );
});

test("reconciling a collision module also regenerates the map that consumes it", async () => {
  const { ctx, update, publication } = await collisionProject("collision-reconcile");
  const initial = await ctx.build.generate();
  await update(2);
  const targets = ctx.build.typeTargetsFor({
    paths: new Set([".takten/collision.ts"]),
    fileChanges: [{ file: ".takten/collision.ts", kind: "changed" }],
    assetsFolder: "assets/",
    isDocument: () => false,
  });
  await ctx.build.ensureTypes(undefined, targets);
  const current = await publication();
  expect(current.collision).not.toBe(initial.modules!.get("collision")!);
  expect(current.documents).not.toContain(initial.navigation3D!["scenes/main.scene"]!.digest);
  expect(await ctx.build.ensureTypes(undefined, targets)).toEqual([]);
});

test("a superseded collision catalog and an invalid moving surface leave the latest valid module intact", async () => {
  const { ctx, root, path, recipe, scene, update } = await collisionProject("baked-collision");
  const initial = await ctx.build.generate();
  expect(initial.geometry3D?.names).toEqual(["gangway", "terrain"]);
  const originalMap = initial.navigation3D!["scenes/main.scene"]!;
  expect((await ctx.build.generate()).navigation3D).toEqual(initial.navigation3D);
  expect(initial.fixedOccurrences3D?.get("scenes/main.scene")).toMatchObject([
    { id: "a/ramp", body: "a/root", world: { m03: 6.5 } },
  ]);
  const pause = await pauseNextGeneration(ctx);
  const old = ctx.build.generate();
  let current;
  try {
    expect(await Promise.race([pause.entered, old])).toBeUndefined();
    await update(2);
    current = await ctx.build.generate();
  } finally {
    pause.release();
  }
  const superseded = await old;
  expect(superseded.geometry3D).toEqual(initial.geometry3D);
  expect(superseded.navigation3D).toEqual(initial.navigation3D);
  const updatedMap = current.navigation3D!["scenes/main.scene"]!;
  expect(updatedMap.digest).not.toBe(originalMap.digest);
  const maps = () => Bun.file(join(root, ".takten/documents.ts")).text();
  expect(await maps()).toContain(updatedMap.digest);
  expect(await maps()).not.toContain(originalMap.digest);
  expect(current.geometry3D?.fingerprint).not.toBe(initial.geometry3D?.fingerprint);
  const published = () => Bun.file(join(root, ".takten/collision.ts")).text();
  const latest = current.modules!.get("collision")!;
  expect(await published()).toBe(latest);
  await Bun.write(join(root, path), JSON.stringify(recipe));
  await Bun.write(join(root, "scenes/main.scene"), scene("dynamic"));
  await expect(ctx.build.generate()).rejects.toThrow(/fixed/i);
  expect(await maps()).toContain(updatedMap.digest);
  expect(await published()).toBe(latest);
  await Bun.write(join(root, path), JSON.stringify({ ...recipe, limits: { vertices: 3 } }));
  await expect(ctx.build.generate()).rejects.toThrow(/vertices: 4 exceeds limit 3/);
  expect(await published()).toBe(latest);
});

test("a plugin generates a module for the game; without the plugin the import fails by name", async () => {
  const plugin = `import { BuildServiceKey } from "@takten/build";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";
export default definePlugin({
  name: "levels",
  requires: [BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        yield* build.module("levels", {
          source: async () => "export const levels = ['from the plugin'];",
        });
      }),
    ),
});`;
  const ctx = await newProject(
    "module",
    [{ use: "./plugins/levels.ts" }],
    {},
    {},
    {
      "plugins/levels.ts": plugin,
      "src/main.ts": `import { levels } from "@project/levels"; console.log(levels);\n${GAME}`,
    },
  );
  const { root } = ctx.project.current;
  const { dir } = await ctx.build.stage("wechat", join(temp, "module-out"));
  expect(await Bun.file(join(dir, "subpackages/runtime/game.js")).text()).toContain(
    "from the plugin",
  );
  await Bun.write(join(root, "takten.json"), `{"name":"module"}`);
  await ctx.project.refresh(new Set(["takten.json"]));
  await expect(ctx.build.stage("wechat", join(temp, "module-gone"))).rejects.toThrow(
    "@project/levels",
  );
});

test("importers see the compiled scenes of a release, and checks can warn", async () => {
  const plugin = `import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";
export default definePlugin({
  name: "scenes-in-importer",
  requires: [AssetsServiceKey, BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        const build = yield* BuildServiceKey;
        yield* assets.importer("names", {
          extensions: ["names"],
          convert: async ({ path }, { scenes }) => ({
            name: path + ".json",
            content: new Blob([JSON.stringify(Object.keys(scenes))]),
          }),
        });
        yield* build.check("careful", () => [{ severity: "warning", message: "a bit big" }]);
      }),
    ),
});`;
  const ctx = await newProject(
    "scenes-in-importer",
    [{ use: "./plugins/p.ts" }],
    { "all.names": new TextEncoder().encode("x") },
    {},
    { "plugins/p.ts": plugin },
  );
  const { outDir, warnings } = await ctx.build.run("wechat");
  expect(await Bun.file(join(outDir, "assets/all.names.json")).json()).toEqual([
    "scenes/main.scene",
  ]);
  expect(warnings.map(formatProblem)).toContain("warning [careful] wechat: a bit big");
});

describe("animations", () => {
  const AUTHORING_WITH_TRANSFORM = `import { ComponentRegistry } from "@takten/scene";
import { authoring } from "@takten/transform/authoring";
export const registry = new ComponentRegistry().use(authoring);
`;
  const clip = (track: string) =>
    new TextEncoder().encode(`{"tracks":{"${track}":{"keys":{"0":5}}}}`);
  const machine = (clip: string) =>
    new TextEncoder().encode(`{"start":"on","states":{"on":{"clip":"${clip}"}}}`);

  const effect = (image: string) =>
    new TextEncoder().encode(`{"max":1,"lifetime":1,"textures":["${image}"]}`);

  test("games get compiled clips and timelines in dev and releases, and both count as content", async () => {
    const ctx = await newProject(
      "clips",
      [],
      {
        "hero/idle.clip.json": clip("Transform2D.x"),
        "intro.timeline.json": new TextEncoder().encode(
          '{"duration":2,"markers":[{"time":1,"name":"wake"}]}',
        ),
      },
      { subpackages: { hero: ["hero/**"] } },
      { "src/authoring.ts": AUTHORING_WITH_TRANSFORM },
    );
    const project = ctx.project.current;
    const hash = async () => (await ctx.build.generate()).contentHashFrom("scenes/main.scene");
    const contentHash = await hash();
    const dev = await (await ctx.assets.read(project, "hero/idle.clip.json"))?.json();
    expect(dev).toMatchObject({ kind: "clip", version: expect.any(Number) });
    const { dir } = await ctx.build.stage("wechat", join(temp, "clips-out"));
    const shipped = Bun.file(join(dir, "subpackages/hero/hero/idle.clip.json"));
    expect(await shipped.json()).toEqual(dev);
    const intro = "intro.timeline.json";
    const timeline = await (await ctx.assets.read(project, intro))?.json();
    expect(timeline).toMatchObject({ kind: "timeline", doc: { duration: 2 } });
    expect(await Bun.file(join(dir, "assets", intro)).json()).toEqual(timeline);
    await Bun.write(join(project.assetsDir, intro), '{"duration":3}');
    const edited = await hash();
    expect(edited).not.toBe(contentHash);
    await Bun.write(join(project.assetsDir, "hero/idle.clip.json"), clip("Transform2D.y"));
    expect(await hash()).not.toBe(edited);
  });

  test("what only code plays is there in the first step, unless it needs a subpackage", async () => {
    const main = `import { Animations, animationPlugin } from "@takten/animation";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { particlesPlugin } from "@takten/particles";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { effects, machines, named } from "../played";
const look = {
  name: "look",
  build(b) {
    b.system("update", "look", (app) => () => {
      const assets = app.get(Assets);
      const { clip, machine, timeline } = app.get(Animations);
      const played = effects.map((path) => assets.asset("particle", path));
      const picture = assets.texture("spark" + ".png");
      const states = [...named.map(clip), ...machines.map(machine), ...played, picture, timeline("intro.timeline.json")].map(
        (handle) => assets.status(handle).state,
      );
      throw new Error("states: " + states);
    });
  },
};
export const inputs = [];
export const resolveAsset = (app) => app.get(Animations).resolveAsset;
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp(options)
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(headlessRender({ platform }))
      .use(particlesPlugin({ platform }))
      .use(animationPlugin({ readText: platform.fetchText }))
      .use(look);
  });
`;
    const played = `
export const named = ["hero/swing.clip.json", "hero/unused" + ".clip.json", "boss/roar.clip.json"];
export const machines = ["hero/hero.machine.json", "hero/rider.machine.json"];
export const effects = ["hit.particle.json", "roar.particle.json"];
`;
    const ctx = await newProject(
      "clips-of-code",
      [],
      {
        "hero/swing.clip.json": clip("Transform2D.x"),
        "hero/unused.clip.json": clip("Transform2D.x"),
        "boss/roar.clip.json": clip("Transform2D.x"),
        "hero/hero.machine.json": machine("hero/swing.clip.json"),
        "hero/rider.machine.json": machine("boss/roar.clip.json"),
        "intro.timeline.json": Buffer.from(
          JSON.stringify({ duration: 2, markers: [{ time: 1, name: "open" }] }),
        ),
        "hit.particle.json": effect("spark.png"),
        "roar.particle.json": effect("boss/roar.png"),
        "spark.png": await image(8, 8, RED).png().toBuffer(),
        "boss/roar.png": await image(8, 8, RED).png().toBuffer(),
      },
      { subpackages: { boss: ["boss/**"] }, entry: "src/testing/bench.ts" },
      {
        "src/authoring.ts": AUTHORING_WITH_TRANSFORM,
        "src/testing/bench.ts": main,
        "src/played.ts": played,
      },
    );
    await expect(Effect.runPromise(runHeadless(ctx.host, { steps: 1 }))).rejects.toThrow(
      "states: loaded,pending,pending,loaded,pending,loaded,pending,loaded,loaded",
    );
  });

  test("a build needs every file that clips name, by the place, also if the project cannot edit clips", async () => {
    const tracks = (picture: string) => ({
      "Sprite.texture": { keys: { 0: "hero.png", 0.5: picture } },
    });
    const idle = (picture: string) =>
      Buffer.from(
        JSON.stringify({
          length: 1,
          tracks: tracks(picture),
          fadeFrom: { "hero/later.clip.json": 0.1 },
        }),
      );
    const ctx = await newProject(
      "clip-picture",
      [],
      {
        "hero.png": await image(8, 8, RED).png().toBuffer(),
        "hero/idle.clip.json": idle("nowhere.png"),
      },
      {},
      {
        "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, sprite);
`,
      },
    );
    await expect(ctx.build.run("web")).rejects.toThrow(
      "assets/hero/idle.clip.json#/tracks/Sprite.texture/keys/0.5: it uses nowhere.png, which is not in assets",
    );
    await Bun.write(
      join(ctx.project.current.assetsDir, "hero/idle.clip.json"),
      idle("hero.png#xywh=0,0,4,4"),
    );
    await ctx.build.run("web");
  });

  test("a clip that moves an unknown field fails by file", async () => {
    const ctx = await newProject(
      "clip-typo",
      [],
      { "hero/idle.clip.json": clip("Transform2D.z") },
      {},
      {
        "src/authoring.ts": AUTHORING_WITH_TRANSFORM,
      },
    );
    await expect(ctx.build.generate()).rejects.toThrow("hero/idle.clip.json");
  });
});

test("ensureTypes reports exact created/changed/deleted .takten files without reading unrelated files", async () => {
  const ctx = await newProject("ensure-types-no-scan", [], {
    "hero.png": await image(4, 4, RED).png().toBuffer(),
  });
  const root = ctx.project.current.root;
  const unrelated = join(root, ".takten/unrelated-blob.bin");

  // First run creates generated files.
  const first = await ctx.build.ensureTypes();
  expect(first.length).toBeGreaterThan(0);
  expect(first.every((c) => c.kind === "created")).toBe(true);
  expect(first.some((c) => c.file === ".takten/assets.d.ts" && c.kind === "created")).toBe(true);

  // Place an unreadable unrelated file in `.takten/`; if ensureTypes tried to read/hash it, this would fail with EACCES.
  await Bun.write(unrelated, "unrelated-data");
  await chmod(unrelated, 0o000);
  try {
    // No changes => empty change list.
    expect(await ctx.build.ensureTypes()).toEqual([]);

    // Adding an asset updates only `.takten/assets.d.ts` as "changed".
    await Bun.write(
      join(ctx.project.current.assetsDir, "extra.png"),
      await image(4, 4, BLUE).png().toBuffer(),
    );
    const second = await ctx.build.ensureTypes();
    expect(second).toEqual([{ file: ".takten/assets.d.ts", kind: "changed" }]);

    // Adding then removing a scripts tsconfig creates and then deletes `.takten/tsconfig.scripts.json`.
    await Bun.write(
      join(root, "scripts/tsconfig.json"),
      JSON.stringify({ extends: "../.takten/tsconfig.scripts.json" }),
    );
    const withScripts = await ctx.build.ensureTypes();
    expect(withScripts).toContainEqual({
      file: ".takten/tsconfig.scripts.json",
      kind: "created",
    });

    await rm(join(root, "scripts/tsconfig.json"));
    const withoutScripts = await ctx.build.ensureTypes();
    expect(withoutScripts).toContainEqual({
      file: ".takten/tsconfig.scripts.json",
      kind: "deleted",
    });
  } finally {
    await chmod(unrelated, 0o600);
  }
});

test("ensureTypes reports surviving writes and rolls back linked modules when a later write fails", async () => {
  const ctx = await newProject("ensure-types-partial", [], {});
  const root = ctx.project.current.root;
  await ctx.build.ensureTypes();
  const prefabs = join(root, ".takten/prefabs.ts");
  const documents = join(root, ".takten/documents.ts");
  const assets = join(root, ".takten/assets.d.ts");
  // The asset declaration is independent. The prefab and document modules publish together.
  await rm(assets);
  await rm(prefabs);
  await Bun.write(documents, "// stale\n");
  await chmod(documents, 0o444);
  const written: string[] = [];
  try {
    await expect(
      ctx.build.ensureTypes(undefined, new Set(["assets", "documents"]), ({ file, kind }) =>
        written.push(`${kind} ${file}`),
      ),
    ).rejects.toThrow("documents.ts is read-only");
    expect(written).toEqual(["created .takten/assets.d.ts"]);
    expect(await Bun.file(assets).exists()).toBe(true);
    expect(await Bun.file(prefabs).exists()).toBe(false);
    expect(await Bun.file(documents).text()).toBe("// stale\n");
  } finally {
    await chmod(documents, 0o644);
  }
});

test("ensureTypes reports compileScenes failures via onDocumentProblems without invoking onRefused", async () => {
  const ctx = await newProject("ensure-types-doc-problems", [], {});
  const root = ctx.project.current.root;
  await Bun.write(
    join(root, "scenes/main.scene"),
    JSON.stringify({ entities: { bad: { Playr: {} } } }),
  );

  const refused: Problem[] = [];
  const docProblems: Problem[] = [];
  await ctx.build.ensureTypes(
    (problems) => refused.push(...problems),
    undefined,
    undefined,
    (problems) => docProblems.push(...problems),
  );

  expect(refused).toEqual([]);
  expect(docProblems).toMatchObject([
    { severity: "error", code: "document", file: "scenes/main.scene", entity: "bad" },
  ]);
});

function wavTone(seconds: number): Uint8Array {
  const rate = 8_000;
  const samples = Math.round(rate * seconds);
  const data = samples * 2;
  const buf = Buffer.alloc(44 + data);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + data, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(data, 40);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(
      Math.round(0.5 * Math.sin((2 * Math.PI * 440 * i) / rate) * 32_767),
      44 + i * 2,
    );
  }
  return new Uint8Array(buf);
}

test("a scene-only repair publishes the sound metadata withheld by a failed module and document batch", async () => {
  const ctx = await newProject("audio-repair", [{ use: "@takten/media/audio" }], {
    "hit.wav": wavTone(0.5),
  });
  const { root, assetsDir } = ctx.project.current;
  const scene = "scenes/main.scene";
  const sounds = () => Bun.file(join(root, ".takten/sounds.ts")).text();
  const changed = (...files: string[]) =>
    ctx.build.typeTargetsFor({
      paths: new Set(files),
      fileChanges: files.map((file) => ({ file, kind: "changed" })),
      assetsFolder: "assets/",
      isDocument: (file) => file === scene,
    });
  await ctx.build.ensureTypes();
  expect(await sounds()).toContain('"duration": 0.5');
  await Bun.write(join(assetsDir, "hit.wav"), wavTone(1));
  await Bun.write(join(root, scene), '{"entities":{"bad":{"Playr":{}}}}');
  const problems: Problem[] = [];
  await ctx.build.ensureTypes(undefined, changed(scene, "assets/hit.wav"), undefined, (found) =>
    problems.push(...found),
  );
  expect(problems).toMatchObject([{ file: scene, entity: "bad" }]);
  expect(detectStaleTypes(ctx.project.current).staleInputs).toContain(scene);
  expect(await sounds()).toContain('"duration": 0.5');
  await Bun.write(join(root, scene), '{"entities":{}}');
  const written = await ctx.build.ensureTypes(undefined, changed(scene));
  expect(await sounds()).toContain('"duration": 1');
  expect(written).toContainEqual({ file: ".takten/sounds.ts", kind: "changed" });
  expect(detectStaleTypes(ctx.project.current).fresh).toBe(true);
});

test("incremental type generation updates only outputs whose inputs changed, including in-place sound bytes and document-registered WFC files", async () => {
  // 1. Project without content-reading plugins: content-only PNG edit touches zero `.takten/` outputs,
  // while asset addition/deletion updates `.takten/assets.d.ts` without rewriting unrelated outputs.
  const plain = await newProject("type-targets-plain", [], {
    "hero.png": await image(4, 4, RED).png().toBuffer(),
  });
  const plainRoot = plain.project.current.root;
  const plainIsDoc = (path: string) => path.endsWith(".scene") || path.endsWith(".prefab");

  await plain.build.ensureTypes();
  await rm(join(plainRoot, ".takten/tsconfig.json"));
  await rm(join(plainRoot, ".takten/documents.ts"));
  await rm(join(plainRoot, ".takten/assets.d.ts"));

  // Content-only edit to an existing PNG leaves all deleted `.takten/` files untouched.
  await Bun.write(
    join(plain.project.current.assetsDir, "hero.png"),
    await image(4, 4, BLUE).png().toBuffer(),
  );
  await plain.build.ensureTypes(
    undefined,
    plain.build.typeTargetsFor({
      paths: new Set(["assets/hero.png"]),
      fileChanges: [{ file: "assets/hero.png", kind: "changed" }],
      assetsFolder: "assets/",
      isDocument: plainIsDoc,
    }),
  );
  expect(await Bun.file(join(plainRoot, ".takten/assets.d.ts")).exists()).toBe(false);
  expect(await Bun.file(join(plainRoot, ".takten/tsconfig.json")).exists()).toBe(false);
  expect(await Bun.file(join(plainRoot, ".takten/documents.ts")).exists()).toBe(false);

  // Adding a PNG regenerates `.takten/assets.d.ts` while leaving unrelated `.takten/` outputs untouched.
  await Bun.write(
    join(plain.project.current.assetsDir, "extra.png"),
    await image(4, 4, BLUE).png().toBuffer(),
  );
  await plain.build.ensureTypes(
    undefined,
    plain.build.typeTargetsFor({
      paths: new Set(["assets/extra.png"]),
      fileChanges: [{ file: "assets/extra.png", kind: "created" }],
      assetsFolder: "assets/",
      isDocument: plainIsDoc,
    }),
  );
  expect(await Bun.file(join(plainRoot, ".takten/assets.d.ts")).text()).toContain('"extra.png"');
  expect(await Bun.file(join(plainRoot, ".takten/tsconfig.json")).exists()).toBe(false);
  expect(await Bun.file(join(plainRoot, ".takten/documents.ts")).exists()).toBe(false);

  // Removing that PNG removes it from `.takten/assets.d.ts` while leaving unrelated outputs untouched.
  await rm(join(plain.project.current.assetsDir, "extra.png"));
  await plain.build.ensureTypes(
    undefined,
    plain.build.typeTargetsFor({
      paths: new Set(["assets/extra.png"]),
      fileChanges: [{ file: "assets/extra.png", kind: "deleted" }],
      assetsFolder: "assets/",
      isDocument: plainIsDoc,
    }),
  );
  expect(await Bun.file(join(plainRoot, ".takten/assets.d.ts")).text()).not.toContain(
    '"extra.png"',
  );
  expect(await Bun.file(join(plainRoot, ".takten/tsconfig.json")).exists()).toBe(false);

  // 2. Project with `@takten/media/audio` and WFC registered as an editable document kind (like Mapmaker):
  // - Replacing a WAV in-place updates `.takten/sounds.ts`.
  // - Editing `.wfc.json` updates `.takten/wfc.d.ts` even though `isDocument` returns true for `.wfc.json`.
  const rich = await newProject("type-targets-audio-wfc", [{ use: "@takten/media/audio" }], {
    "hit.wav": wavTone(0.5),
    "crypt.wfc.json": Buffer.from(JSON.stringify({ names: { floor: 1 } })),
  });
  const richRoot = rich.project.current.root;
  const mapmakerIsDoc = (path: string) =>
    path.endsWith(".scene") || path.endsWith(".prefab") || path.endsWith(".wfc.json");

  await rich.build.ensureTypes();
  expect(await Bun.file(join(richRoot, ".takten/sounds.ts")).text()).toContain('"duration": 0.5');
  expect(await Bun.file(join(richRoot, ".takten/wfc.d.ts")).text()).toContain('"floor"');

  await rm(join(richRoot, ".takten/tsconfig.json"));

  // In-place replacement of `assets/hit.wav` updates `.takten/sounds.ts` without rewriting `tsconfig.json`.
  await Bun.write(join(rich.project.current.assetsDir, "hit.wav"), wavTone(1));
  await rich.build.ensureTypes(
    undefined,
    rich.build.typeTargetsFor({
      paths: new Set(["assets/hit.wav"]),
      fileChanges: [{ file: "assets/hit.wav", kind: "changed" }],
      assetsFolder: "assets/",
      isDocument: mapmakerIsDoc,
    }),
  );
  expect(await Bun.file(join(richRoot, ".takten/sounds.ts")).text()).toContain('"duration": 1');
  expect(await Bun.file(join(richRoot, ".takten/tsconfig.json")).exists()).toBe(false);

  // Editing `assets/crypt.wfc.json` updates `.takten/wfc.d.ts` even when `isDocument` matches `.wfc.json`.
  await Bun.write(
    join(rich.project.current.assetsDir, "crypt.wfc.json"),
    JSON.stringify({ names: { floor: 1, pillar: 2 } }),
  );
  await rich.build.ensureTypes(
    undefined,
    rich.build.typeTargetsFor({
      paths: new Set(["assets/crypt.wfc.json"]),
      fileChanges: [{ file: "assets/crypt.wfc.json", kind: "changed" }],
      assetsFolder: "assets/",
      isDocument: mapmakerIsDoc,
    }),
  );
  expect(await Bun.file(join(richRoot, ".takten/wfc.d.ts")).text()).toContain('"pillar"');
  expect(await Bun.file(join(richRoot, ".takten/tsconfig.json")).exists()).toBe(false);
});

const SPATIAL_GAME = `import { createApp } from "@takten/core";
import { assetsPlugin } from "@takten/assets";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { cameraPlugin } from "@takten/camera";
import { graphics3D } from "@takten/graphics3d";
import { Effect } from "effect";
export const inputs = [];
export const base = options => createApp(options).use(transformPlugin).use(assetsPlugin).use(spritePlugin).use(cameraPlugin);
`;

test("Play reports the configuration error when renderer selection fails", async () => {
  const ctx = await newProject(
    "failed-renderer-probe",
    [],
    {},
    {},
    {
      "src/main.ts": `export const inputs = [];
export function configure() { throw new Error("invalid lighting preset"); }`,
    },
  );
  const { modules } = await ctx.build.generate();
  await expect(devRenderer(ctx.project.current, ctx.assets, new Map(), modules)).rejects.toThrow(
    /src\/main\.ts:2.*invalid lighting preset/,
  );
});

test("transform3D initializes the world pose on scene entry without graphics3D", async () => {
  const ctx = await newProject(
    "spatial-transform",
    [],
    {},
    { startScene: { id: "main" } },
    {
      "scenes/main.scene": '{"entities":{"box":{"Transform3D":{"x":8}}}}',
      "src/authoring.ts":
        AUTHORING +
        `
import { authoring } from "@takten/transform/authoring";
registry.use(authoring);`,
      "src/main.ts": `import { createApp } from "@takten/core";
import { defineScene, sceneEntity } from "@takten/scene/runtime";
import { GlobalTransform3D, transform3D } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = options => Effect.succeed(createApp(options).use(transform3D()));
export let initialX;
export const scenes = [defineScene({
  id: "main", layout: "scenes/main.scene",
  onEnter({ world }) {
    const box = sceneEntity(world, "box");
    if (world.has(box, GlobalTransform3D)) initialX = world.get(box, GlobalTransform3D).m03;
  }
})];`,
    },
  );
  const project = ctx.project.current;
  const { modules } = await ctx.build.generate();
  const renderer = await devRenderer(project, ctx.assets, new Map(), modules);
  // Run each target's compiled scene code with the same device-free host at step zero.
  const source =
    gameEntry(project, "headless", { files: {}, regions: {} }) +
    `export { initialX } from ${JSON.stringify(project.entry)};`;
  for (const target of ["headless", "web", "wechat", "douyin", "native"] as const) {
    const bundle = await bundleCode(project, target, source, {
      ...(target !== "headless" && renderer),
      modules,
      splitting: false,
    });
    expect(bundle.modules.some((path) => path.includes("/three/"))).toBeFalse();
    const game = await importCode<HeadlessGame & { initialX?: number }>(bundle.entry);
    await game.run({
      steps: 0,
      options: {},
      record: false,
      readFile: looseFiles(ctx, project, bundle),
    });
    expect(game.initialX, target).toBe(8);
  }
});

test("inspection is available headlessly but cannot draw a native spatial client", async () => {
  const ctx = await newProject(
    "spatial-inspect",
    [],
    {},
    {},
    {
      "scenes/main.scene": JSON.stringify({
        entities: {
          parent: { Transform3D: { x: 3 } },
          child: { parent: "parent", Transform3D: { x: 4 } },
        },
      }),
      "src/authoring.ts":
        AUTHORING +
        `
import { authoring } from "@takten/transform/authoring";
registry.use(authoring);`,
      "src/main.ts":
        SPATIAL_GAME +
        `
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { onSceneEnter, scenesPlugin } from "@takten/scene/runtime";
import { GlobalTransform3D } from "@takten/transform";
export const configure = options => Effect.gen(function* () {
  const platform = yield* Platform;
  return base(options).use(scenesPlugin).use(graphics3D()).use(headlessRender({ platform }))
    .beforeStep("input.sample", app => {
      let position;
      onSceneEnter(app, event => {
        position = app.world.get(event.instance.entities.get("child"), GlobalTransform3D).m03;
      });
      return () => {
        if (position !== 7) throw new Error("incorrect initial headless position " + position);
      };
    });
});`,
    },
  );
  await Effect.runPromise(runHeadless(ctx.host, { steps: 1 }));
  await expect(ctx.build.stage("native", join(temp, "spatial-native"))).rejects.toThrow(
    /src\/main\.ts.*graphics3D.*native/,
  );
});

test("the configured renderer selects the Three graph in development and web releases", async () => {
  const entry = (spatial: boolean, backend: string) =>
    SPATIAL_GAME +
    `
import { pixiRender } from "@takten/render-pixi";
import { Platform } from "@takten/platform";
export const configure = options => Effect.gen(function* () {
  const platform = yield* Platform;
  const builder = base(options);
  if (${spatial} && platform.name === "web") builder.use(graphics3D());
  return builder.use(pixiRender({ backend: "${backend}" }));
});`;
  const ctx = await newProject(
    "spatial-graphs",
    [],
    {},
    {},
    {
      "src/main.ts": entry(false, "webgl2"),
    },
  );
  const dev = await Effect.runPromise(buildDevPage(ctx.host, ""));
  expect(dev.modules.some((path) => path.includes("/three/"))).toBeFalse();
  for (const [target, backend] of [
    ["cloudflare", "webgl2"],
    ["web", "webgpu"],
  ] as const) {
    await Bun.write(ctx.project.current.entry, entry(true, backend));
    const staged = await ctx.build.stage(target, join(temp, "spatial-" + backend));
    expect(staged.problems).toEqual([]);
    const page = await Effect.runPromise(buildDevPage(ctx.host, ""));
    for (const { modules } of [staged, page]) {
      expect(modules.filter((path) => path.endsWith("/three/build/three.core.js"))).toHaveLength(1);
      expect(modules.some((path) => path.endsWith("/three/build/three.webgpu.js"))).toBe(
        backend === "webgpu",
      );
      expect(modules.join("\n")).not.toMatch(/\/controls\/|gltf-validator|@gltf-transform/);
    }
  }
});

test("spatial views ship only the selected filters, reflections and lookup data", async () => {
  for (const [name, spatial, option, fxaa, smaa, ssr, ssil] of [
    ["planar", false, 'aa: "auto", ssr: {}, ssil: {}', false, false, false, false],
    ["default", true, "", false, false, false, false],
    ["fast", true, 'aa: "fxaa", ssil: {}', true, false, false, true],
    ["morphological", true, 'aa: "smaa", ssr: {}', false, true, true, false],
    [
      "per-view",
      true,
      'aa: (view) => view.camera ? "auto" : "off", ssr: () => false, ssil: () => false',
      true,
      true,
      true,
      true,
    ],
  ] as const) {
    const entry =
      SPATIAL_GAME +
      `
import { pixiRender } from "@takten/render-pixi";
export const configure = options => Effect.gen(function* () {
  const builder = base(options);
  if (${spatial}) builder.use(graphics3D());
  return builder.use(pixiRender({ backend: "webgpu", ${option} }));
});`;
    const ctx = await newProject("aa-" + name, [], {}, {}, { "src/main.ts": entry });
    const { dir, modules, problems } = await ctx.build.stage("web", join(temp, "aa-" + name));
    expect(problems).toEqual([]);
    expect(modules.some((file) => file.endsWith("/smaaTables.ts"))).toBe(smaa);
    const scripts = [...new Bun.Glob("**/*.js").scanSync(dir)];
    const code = (await Promise.all(scripts.map((path) => Bun.file(join(dir, path)).text()))).join(
      "\n",
    );
    // A WebGPU game must also ship the matching WebGL2 fallback.
    expect(code.includes("vec2 endOfSpan(")).toBe(fxaa);
    expect(code.includes("fn endOfSpan(")).toBe(fxaa);
    expect(code.includes("2014-2015, NVIDIA CORPORATION")).toBe(fxaa);
    expect(code.includes("vec2 diagonalWeights(")).toBe(smaa);
    expect(code.includes("fn diagonalWeights(")).toBe(smaa);
    expect(code.includes("smaaWeights")).toBe(smaa);
    expect(code.includes("vec4 tkReflection(")).toBe(ssr);
    expect(code.includes("fn tkReflection(")).toBe(ssr);
    // Water and camera culling can request depth independently of screen reflections.
    expect(code.includes("spatial.view.hiz")).toBe(spatial);
    expect(code.includes("spatial.view.reflections")).toBe(ssr);
    expect(code.includes("ssr requires maxRoughness")).toBe(ssr);
    expect(code.includes("uint popcnt32(")).toBe(ssil);
    expect(code.includes("fn tkIndirect(")).toBe(ssil);
    expect(code.includes("spatial.view.ssil")).toBe(ssil);
  }
});

test("external projects resolve effect, pixi.js and Three to the engine's single canonical copy even with local node_modules", async () => {
  const ctx = await newProject(
    "external-singletons",
    [],
    {},
    {},
    {
      "src/main.ts": `import { Container } from "pixi.js";
import { Vector3 } from "three";
import { Pass } from "three/addons/postprocessing/Pass.js";
export const keepThree = [Vector3, Pass];
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const keepPixi = Container;
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp(options)
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender());
  });
`,
    },
  );
  const project = ctx.project.current;
  const canonicalEffect = realpathSync(Bun.resolveSync("effect", import.meta.dir));
  const canonicalPixi = realpathSync(Bun.resolveSync("pixi.js", import.meta.dir));
  const canonicalEffectDir = realpathSync(
    dirname(Bun.resolveSync("effect/package.json", import.meta.dir)),
  );
  const canonicalPixiDir = realpathSync(
    dirname(Bun.resolveSync("pixi.js/package.json", import.meta.dir)),
  );

  // Simulate an external standalone game repo with its own installed copies of `effect` and `pixi.js`.
  await mkdir(join(project.root, "node_modules"), { recursive: true });
  await cp(canonicalEffectDir, join(project.root, "node_modules/effect"), { recursive: true });
  await cp(canonicalPixiDir, join(project.root, "node_modules/pixi.js"), { recursive: true });
  await Bun.write(
    join(project.root, "node_modules/three/package.json"),
    JSON.stringify({ name: "three", exports: { ".": "./absent.js", "./*": "./absent.js" } }),
  );
  await Bun.write(
    join(project.root, "package.json"),
    JSON.stringify({ name: "external-singletons", type: "module" }),
  );

  await ctx.build.generate();
  const generatedTsconfig = (await Bun.file(
    join(project.root, ".takten/tsconfig.json"),
  ).json()) as {
    compilerOptions: { paths: Record<string, string[]> };
  };
  const effectDirNorm = canonicalEffectDir.replaceAll("\\", "/");
  const pixiDirNorm = canonicalPixiDir.replaceAll("\\", "/");
  expect(generatedTsconfig.compilerOptions.paths["effect"]).toEqual([
    `${effectDirNorm}/dist/index.d.ts`,
    `${effectDirNorm}/dist/index.js`,
  ]);
  expect(generatedTsconfig.compilerOptions.paths["effect/Option"]).toEqual([
    `${effectDirNorm}/dist/Option.d.ts`,
    `${effectDirNorm}/dist/Option.js`,
  ]);
  expect(generatedTsconfig.compilerOptions.paths["effect/*"]).toEqual([
    "./.forbidden/effect.ts",
    "./.takten/.forbidden/effect.ts",
  ]);
  expect(generatedTsconfig.compilerOptions.paths["effect/internal/core"]).toBeUndefined();
  expect(generatedTsconfig.compilerOptions.paths["effect/index"]).toBeUndefined();
  expect(generatedTsconfig.compilerOptions.paths["effect/http/index"]).toBeUndefined();
  expect(generatedTsconfig.compilerOptions.paths["effect/package.json"]).toEqual([
    `${effectDirNorm}/package.json`,
  ]);
  expect(generatedTsconfig.compilerOptions.paths["effect/ui/html/MarkdownContent"]).toEqual([
    `${effectDirNorm}/src/ui/html/MarkdownContent.d.ts`,
  ]);
  expect(generatedTsconfig.compilerOptions.paths["effect/ui/html/HtmlServerViteDocument"]).toEqual([
    `${effectDirNorm}/src/ui/html/HtmlServerViteDocument.d.ts`,
  ]);
  expect(generatedTsconfig.compilerOptions.paths["pixi.js"]).toEqual([
    `${pixiDirNorm}/lib/index.d.ts`,
    `${pixiDirNorm}/lib/index.mjs`,
  ]);

  const pluginsTsconfig = (await Bun.file(
    join(project.root, ".takten/tsconfig.plugins.json"),
  ).json()) as {
    compilerOptions: { paths: Record<string, string[]> };
  };
  expect(pluginsTsconfig.compilerOptions.paths["pixi.js"]).toEqual([
    `${pixiDirNorm}/lib/index.d.ts`,
    `${pixiDirNorm}/lib/index.mjs`,
  ]);
  expect(pluginsTsconfig.compilerOptions.paths["effect/package.json"]).toEqual([
    `${effectDirNorm}/package.json`,
  ]);
  expect(existsSync(join(project.root, ".takten/game/env.d.ts"))).toBe(false);
  expect(existsSync(join(project.root, ".takten/types/game/env.d.ts"))).toBe(false);
  expect(existsSync(join(project.root, ".takten/.forbidden/effect.ts"))).toBe(true);
  const gameTsconfig = (await Bun.file(
    join(project.root, ".takten/tsconfig.game.json"),
  ).json()) as {
    files: string[];
  };
  expect(gameTsconfig.files.some((f) => f.endsWith("/types/game.d.ts"))).toBe(true);

  // Notice there is no root `tsconfig.json` in this fixture, proving `toolsEffect` alone enforces singletons.
  for (const target of ["web", "wechat"] as const) {
    const bundled = await bundleCode(
      project,
      target,
      gameEntry(project, target, { files: {}, regions: {} }),
    );
    const effectEntries = bundled.inputs
      .filter((file) => /[/\\]effect[/\\]dist[/\\]index\.js$/.test(file))
      .map((file) => realpathSync(file));
    const pixiEntries = bundled.inputs
      .filter((file) => /[/\\]pixi\.js[/\\]lib[/\\]index\.m?js$/.test(file))
      .map((file) => realpathSync(file));
    expect([...new Set(effectEntries)]).toEqual([canonicalEffect]);
    expect([...new Set(pixiEntries)]).toEqual([canonicalPixi]);
    const three = bundled.inputs.filter((file) => file.includes("/node_modules/three/"));
    expect(three.some((file) => file.endsWith("/examples/jsm/postprocessing/Pass.js"))).toBeTrue();
    expect(new Set(three.map((file) => file.split("/node_modules/three/")[0])).size).toBe(1);
  }
});

test("server leak audit catches external bun/node/sql/redis/server/migrations edges and allows clean client graphs", async () => {
  const ctx = await newProject("leak-unit", [], {}, { server: { entry: "server-app/index.ts" } });
  const project = ctx.project.current;
  const importer = join(project.root, "src/net.ts");

  const makeOutput = (
    imports: ReadonlyMap<string, ReadonlyMap<string, string>>,
    modules: readonly string[] = [importer],
  ): BuildOutput => ({
    project,
    target: "wechat",
    dir: join(temp, "leak-unit-out"),
    files: [],
    generatedFiles: {},
    modules,
    inputs: modules,
    imports,
    sourceMaps: {},
    scenes: {},
    namedByData: [],
    release: false,
    render: { webGPU: undefined, unused: undefined, withoutWgsl: [] },
    configured: {
      failure: undefined,
      pixiRender: [],
      defineShader: [],
      wechatServices: [],
      douyinServices: [],
    },
  });

  const platform = join(ENGINE_ROOT, "platform/src/native.ts");
  const nodeProcess = new Map([["node:process", "node:process"]]);
  const platformProcess = makeOutput(new Map([[platform, nodeProcess]]));
  expect(serverLeakCheck({ ...platformProcess, target: "native" })).toEqual([]);
  for (const target of ["web", "wechat", "douyin", "cloudflare"] as const) {
    expect(serverLeakCheck({ ...platformProcess, target })).toHaveLength(1);
  }
  for (const file of [importer, join(project.root, "node_modules/example/native.ts")]) {
    const mixed = makeOutput(
      new Map([
        [platform, nodeProcess],
        [file, nodeProcess],
      ]),
    );
    expect(serverLeakCheck({ ...mixed, target: "native" })).toHaveLength(1);
  }

  const badEdges: readonly [string, string][] = [
    ["bun", "bun"],
    ["bun:sqlite", "bun:sqlite"],
    ["fs", "fs"],
    ["fs/promises", "fs/promises"],
    ["node:crypto", "node:crypto"],
    ["@takten/server", "@takten/server"],
    ["@takten/server/rpc", "@takten/server/rpc"],
    ["@effect/platform-bun", "/repo/node_modules/@effect/platform-bun/dist/index.js"],
    ["effect/sql", "/repo/node_modules/effect/dist/sql/index.js"],
    ["effect/sql/PgClient", "/repo/node_modules/effect/dist/sql/PgClient.js"],
    ["effect/persistence/Redis", "/repo/node_modules/effect/dist/persistence/Redis.js"],
    ["@project/migrations.gen", join(project.root, ".takten/migrations.gen.ts")],
    ["@project/services", join(project.root, ".takten/services.ts")],
    ["../server-app/db", join(project.root, "server-app/db.ts")],
  ];

  for (const [spec, resolved] of badEdges) {
    const res = serverLeakCheck(makeOutput(new Map([[importer, new Map([[spec, resolved]])]])));
    expect(res.length).toBeGreaterThan(0);
    expect(JSON.stringify(res)).toContain("src/net.ts");
  }

  const clean = serverLeakCheck(
    makeOutput(
      new Map([
        [
          importer,
          new Map([
            ["@takten/api-client/rpc", "/repo/packages/api-client/src/rpc/index.ts"],
            ["effect/rpc", "/repo/node_modules/effect/dist/rpc/index.js"],
          ]),
        ],
      ]),
    ),
  );
  expect(clean).toEqual([]);
});

test("client rpc gate rejects direct RpcClient/Socket HTTP & WS imports and aliases while ignoring comments and strings", () => {
  const aliasedBad = `import { RpcClient as RC, type RpcGroup } from "effect/rpc";
import * as SockMod from "effect/socket/Socket";
import { makeWebSocket as rawWs } from "effect/socket/Socket";
const x = RC.layerProtocolHttp({ url: "/rpc" });
const { makeProtocolHttp } = RC;
const y = SockMod["layerWebSocketConstructorGlobal"];
const z = rawWs("wss://example.com");
export { x, makeProtocolHttp, y, z };
export type { RpcGroup };
`;
  expect(findDirectClientRpcReferences(aliasedBad)).toEqual([
    { symbol: "Socket.makeWebSocket", line: 3 },
    { symbol: "RpcClient.layerProtocolHttp", line: 4 },
    { symbol: "RpcClient.makeProtocolHttp", line: 5 },
    { symbol: "Socket.layerWebSocketConstructorGlobal", line: 6 },
    { symbol: "Socket.makeWebSocket", line: 7 },
    { symbol: "RpcClient.makeProtocolHttp", line: 8 },
  ]);
});

describe("server builds", () => {
  test("runServer bundles server, api, and game-server in memory without writing .takten/migrations.gen.ts", async () => {
    const ctx = await newProject(
      "server-targets",
      [],
      {},
      {
        server: {
          entry: "src/server/main.ts",
          apiEntry: "src/api/main.ts",
          gameEntry: "src/game/main.ts",
          migrationsDir: "db/migrations",
        },
      },
      {
        "db/migrations/0001_init.sql": "CREATE TABLE users (id INTEGER PRIMARY KEY);\n",
        "db/migrations/0002_room.pg.sql": "CREATE TABLE rooms (id TEXT PRIMARY KEY);\n",
        "src/server/main.ts": `import { migrations } from "@project/migrations.gen";
console.log(JSON.stringify({ kind: "server", buildId: import.meta.env.BUILD_ID, count: migrations.length, names: migrations.map((m) => m.name) }));
`,
        "src/api/main.ts": `import { migrations } from "@project/migrations.gen";
console.log(JSON.stringify({ kind: "api", count: migrations.length }));
`,
        "src/game/main.ts": `console.log(JSON.stringify({ kind: "game-server" }));
`,
      },
    );

    const genPath = join(ctx.project.current.root, ".takten/migrations.gen.ts");
    await rm(genPath, { force: true });

    const serverReport = await ctx.build.runServer("server");
    expect(existsSync(genPath)).toBe(false);
    expect(serverReport.target).toBe("server");
    expect(serverReport.entry).toBe("src/server/main.ts");
    expect(serverReport.migrations.map((m) => [m.id, m.name, m.dialect])).toEqual([
      [1, "init", "portable"],
      [2, "room", "pg"],
    ]);

    const manifest = JSON.parse(await Bun.file(join(serverReport.outDir, "server.json")).text());
    expect(manifest.target).toBe("server");
    expect(manifest.script).toBe("server.js");
    expect(manifest.buildId).toBe(serverReport.buildId);
    expect(manifest.migrations).toEqual(serverReport.migrations);

    const runResult = Bun.spawnSync(["bun", "run", join(serverReport.outDir, "server.js")]);
    expect(runResult.exitCode).toBe(0);
    expect(JSON.parse(runResult.stdout.toString().trim())).toEqual({
      kind: "server",
      buildId: serverReport.buildId,
      count: 2,
      names: ["init", "room"],
    });

    const apiReport = await ctx.build.runServer("api");
    expect(apiReport.outDir).toBe(join(ctx.project.current.root, "dist/api"));
    expect(existsSync(join(apiReport.outDir, "server.js"))).toBe(true);
    expect(existsSync(join(apiReport.outDir, "server.json"))).toBe(true);

    const gameReport = await ctx.build.runServer("game-server");
    expect(gameReport.outDir).toBe(join(ctx.project.current.root, "dist/game-server"));
    expect(existsSync(join(gameReport.outDir, "server.js"))).toBe(true);
    expect(existsSync(join(gameReport.outDir, "server.json"))).toBe(true);
    expect(existsSync(genPath)).toBe(false);
  });

  test("runServer with AOT compiles standalone executables for server, api, and game-server", async () => {
    const entry = "src/server/main.ts";
    const ctx = await newProject(
      "server-aot",
      [],
      {},
      {
        server: {
          entry,
          apiEntry: entry,
          gameEntry: entry,
          migrationsDir: "db/migrations",
        },
      },
      {
        ".env": "TAKTEN_AOT_DOTENV=loaded\n",
        "tsconfig.json": JSON.stringify({ extends: "./.takten/tsconfig.json" }),
        "db/migrations/0001_init.sql": "CREATE TABLE users (id INTEGER PRIMARY KEY);\n",
        [entry]: `import { migrations } from "@project/migrations.gen";
console.log(JSON.stringify({
  standalone: Bun.isStandaloneExecutable,
  buildId: import.meta.env.BUILD_ID,
  env: process.env.NODE_ENV,
  dotenv: process.env.TAKTEN_AOT_DOTENV ?? null,
  names: migrations.map((m) => m.name),
}));
`,
      },
    );
    const root = ctx.project.current.root;
    const genPath = join(root, ".takten/migrations.gen.ts");
    await rm(genPath, { force: true });

    const executable = process.platform === "win32" ? "server.exe" : "server";
    for (const target of ["server", "api", "game-server"] as const) {
      const report = await ctx.build.runServer(target, undefined, { aot: true });
      expect(report.aot).toBe(true);
      expect(report.warnings).toEqual([]);
      expect(report.files.map(({ path }) => path).sort()).toEqual(
        [executable, "server.json"].sort(),
      );
      expect(existsSync(genPath)).toBe(false);
      expect(existsSync(join(root, ".takten/tsconfig.json"))).toBe(false);

      const manifest = JSON.parse(await Bun.file(join(report.outDir, "server.json")).text());
      expect(manifest).toMatchObject({
        target,
        entry,
        script: executable,
        aot: true,
        platform: `${process.platform}-${process.arch}`,
        buildId: report.buildId,
      });
      expect(manifest.migrations).toEqual(report.migrations);

      const run = Bun.spawnSync([join(report.outDir, executable)], { cwd: root });
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout.toString().trim())).toEqual({
        standalone: true,
        buildId: report.buildId,
        env: "production",
        dotenv: "loaded",
        names: ["init"],
      });
    }
  });

  test("runServer AOT failure diagnostics map to project source and keep the previous output", async () => {
    const entry = "src/server/main.ts";
    const ctx = await newProject(
      "server-aot-failure",
      [],
      {},
      { server: { entry } },
      {
        [entry]: `const marker = 1;
Array.prototype.push = function () { return 0; };
console.log(marker);
`,
      },
    );
    const out = join(ctx.project.current.root, "dist/server");
    await ctx.build.runServer("server");
    expect(existsSync(join(out, "server.js"))).toBe(true);

    let failure: unknown;
    try {
      await ctx.build.runServer("server", undefined, { aot: true });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ProblemError);
    const problemError = failure as ProblemError;
    expect(problemError.problems).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "aot",
        target: "server",
        file: entry,
        line: 2,
      }),
    ]);
    expect(problemError.problems[0]!.column).toBeGreaterThan(0);
    expect(problemError.problems[0]!.message).toContain("built-in objects are read-only");
    expect(problemError.message).toContain(`${entry}:2:`);
    expect(problemError.message).not.toContain(".takten-aot-server.js");

    const executable = process.platform === "win32" ? "server.exe" : "server";
    expect(existsSync(join(out, executable))).toBe(false);
    expect(existsSync(join(out, "server.js"))).toBe(true);
    const manifest = JSON.parse(await Bun.file(join(out, "server.json")).text());
    expect(manifest.script).toBe("server.js");
    expect(manifest.aot).toBeUndefined();
  });

  test("runServer AOT loads .env but does not autoload bunfig preloads", async () => {
    const entry = "src/server/main.ts";
    const ctx = await newProject(
      "server-aot-bunfig",
      [],
      {},
      { server: { entry } },
      {
        ".env": "TAKTEN_AOT_ENV=dotenv\n",
        "bunfig.toml": `preload = ["./preload.ts"]\n`,
        "preload.ts": `(globalThis as { __TAKTEN_PRELOADED?: string }).__TAKTEN_PRELOADED = "bunfig";\n`,
        [entry]: `console.log(JSON.stringify({
  env: process.env.TAKTEN_AOT_ENV ?? null,
  preloaded: (globalThis as { __TAKTEN_PRELOADED?: string }).__TAKTEN_PRELOADED ?? null,
}));
`,
      },
    );
    const root = ctx.project.current.root;
    const jit = await ctx.build.runServer("server");
    const jitRun = Bun.spawnSync([process.execPath, join(jit.outDir, "server.js")], { cwd: root });
    expect(jitRun.exitCode).toBe(0);
    expect(JSON.parse(jitRun.stdout.toString().trim())).toEqual({
      env: "dotenv",
      preloaded: "bunfig",
    });

    const aot = await ctx.build.runServer("server", undefined, { aot: true });
    const executable = process.platform === "win32" ? "server.exe" : "server";
    const aotRun = Bun.spawnSync([join(aot.outDir, executable)], { cwd: root });
    expect(aotRun.exitCode).toBe(0);
    expect(JSON.parse(aotRun.stdout.toString().trim())).toEqual({
      env: "dotenv",
      preloaded: null,
    });
  });

  test("server targets spawn an authored prefab from a shared simulation step", async () => {
    const entry = "src/server/main.ts";
    const ctx = await newProject(
      "server-prefab",
      [],
      { "unit.png": await image(2, 2, RED).png().toBuffer() },
      {
        subpackages: { rooms: { scenes: ["rooms/cave.scene"] } },
        server: { entry, apiEntry: entry, gameEntry: entry },
      },
      {
        "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["main"] } }).use(transform, sprite);`,
        "prefabs/unit.prefab":
          '{"root":"body","entities":{"body":{"Transform2D":{"x":42},"Sprite":{"texture":"unit.png"}}}}',
        "rooms/cave.scene": '{"entities":{"gate":{"Transform2D":{"x":19}}}}',
        "src/shared/spawn.ts": `import { documents, names } from "@project/documents";
import { prefabFiles } from "@project/prefabs";
import { loadPrefabs, spawnPrefab } from "@takten/scene/runtime";
import { Sprite } from "@takten/sprite";
import { Transform2D } from "@takten/transform";
export const spawn = (app) => {
  const prefabs = loadPrefabs(prefabFiles, documents, { components: app.components, relations: app.relations, names, resolveAsset(kind, path) { if (kind !== "texture" || path !== "unit.png") throw new Error("unexpected asset"); return 7; } });
  return () => {
    const { root } = spawnPrefab(app, prefabs.unit, undefined, undefined, { ownership: "caller" });
    app.world.flush();
    console.log(app.world.getField(root, Transform2D, "x"), app.world.getField(root, Sprite, "texture"), documents["rooms/cave.scene"].entities[0].id);
  };
};`,
        [entry]: `import { createApp, buildApp } from "@takten/core";
import { Sprite } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { spawn } from "../shared/spawn";
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const app = yield* buildApp(createApp().use(transformPlugin).component(Sprite).beforeStep("spawn", spawn));
  app.step();
})));`,
      },
    );
    const root = ctx.project.current.root;
    for (const target of ["server", "api", "game-server"] as const) {
      const report = await ctx.build.runServer(target);
      expect(report.files.map(({ path }) => path).sort()).toEqual(["server.js", "server.json"]);
      const run = Bun.spawnSync([process.execPath, join(report.outDir, "server.js")]);
      expect([run.exitCode, run.stdout.toString().trim(), run.stderr.toString()]).toEqual([
        0,
        "42 7 gate",
        "",
      ]);
    }
    expect(existsSync(join(root, ".takten/documents.ts"))).toBe(false);
    expect(existsSync(join(root, ".takten/prefabs.ts"))).toBe(false);
  });

  test("an API entry without document imports builds with invalid authored documents", async () => {
    const entry = "src/server/main.ts";
    const ctx = await newProject(
      "api-invalid-scenes",
      [],
      {},
      { server: { entry, apiEntry: entry } },
      {
        "scenes/main.scene": "{ invalid JSON",
        [entry]: 'console.log("API ready");',
      },
    );
    const report = await ctx.build.runServer("api");
    const run = Bun.spawnSync([process.execPath, join(report.outDir, "server.js")]);
    expect([run.exitCode, run.stdout.toString().trim()]).toEqual([0, "API ready"]);
  });

  test("runServer rejects missing entry config and unsafe SQL migrations", async () => {
    const missingApi = await newProject(
      "server-missing-api",
      [],
      {},
      { server: { entry: "src/server/main.ts" } },
      { "src/server/main.ts": `console.log("ok");\n` },
    );
    await expect(missingApi.build.runServer("api")).rejects.toThrow(/apiEntry/);

    const unsafeSql = await newProject(
      "server-unsafe-sql",
      [],
      {},
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/main.ts": `console.log("ok");\n`,
        "db/migrations/0001_bad.sql":
          "CREATE TABLE t (id INTEGER PRIMARY KEY ON CONFLICT ROLLBACK);\n",
      },
    );
    await expect(unsafeSql.build.runServer("server")).rejects.toThrow(/ROLLBACK/);
  });

  test("client web build blocks @project/migrations.gen and server code via serverLeakCheck", async () => {
    const ctx = await newProject(
      "client-leak-migrations",
      [],
      {},
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/secret.ts": "export const SECRET = 'top-secret';\n",
        "src/server/main.ts": "export const ok = true;\n",
        "src/main.ts": `${GAME}
import { migrations } from "@project/migrations.gen";
export const leaked = migrations.length;
`,
      },
    );
    await expect(ctx.build.run("web")).rejects.toThrow(/@project\/migrations\.gen/);

    const secretCtx = await newProject(
      "client-leak-server-dir",
      [],
      {},
      { server: { entry: "src/server/main.ts" } },
      {
        "src/server/secret.ts": "export const SECRET = 'top-secret';\n",
        "src/server/main.ts": "export const ok = true;\n",
        "src/main.ts": `${GAME}
import { SECRET } from "./server/secret";
export const leaked = SECRET;
`,
      },
    );
    await expect(secretCtx.build.run("web")).rejects.toThrow(/server code|server\/secret/i);
  });
});

describe("takten.schema.json generation in writeGenerated / ensureTypes / generate", () => {
  test("cold start generates .takten/takten.schema.json, keeps mtime on no-op, updates on plugin/config change, and stage() leaves disk untouched", async () => {
    const customPluginV1 = `import { Layer, Schema } from "effect";
import { definePlugin } from "@takten/tools-host";

export default definePlugin({
  name: "custom-waves",
  Config: Schema.Struct({
    maxWaves: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  layer: () => Layer.empty,
});
`;
    const ctx = await newProject(
      "takten-schema-pipeline",
      [{ use: "./plugins/waves.ts", config: { maxWaves: 5 } }],
      {},
      { $schema: "./.takten/takten.schema.json" },
      { "plugins/waves.ts": customPluginV1 },
    );
    const root = ctx.project.current.root;
    const schemaPath = join(root, ".takten/takten.schema.json");
    const sceneSchemaPath = join(root, ".takten/scene.schema.json");
    const prefabSchemaPath = join(root, ".takten/prefab.schema.json");

    // stage() in a temp dir must NOT materialize `.takten/takten.schema.json` on disk.
    await ctx.build.stage("web", join(temp, "takten-schema-stage"));
    expect(existsSync(schemaPath)).toBe(false);

    // Cold start via ensureTypes() creates `.takten/takten.schema.json`, `scene.schema.json`, `prefab.schema.json`.
    const createdChanges = await ctx.build.ensureTypes();
    expect(createdChanges).toContainEqual({
      file: ".takten/takten.schema.json",
      kind: "created",
    });
    expect(existsSync(schemaPath)).toBe(true);
    expect(existsSync(sceneSchemaPath)).toBe(true);
    expect(existsSync(prefabSchemaPath)).toBe(true);

    const firstText = await Bun.file(schemaPath).text();
    expect(firstText.endsWith("\n")).toBe(true);
    const firstJson = JSON.parse(firstText) as {
      readonly $schema?: string;
      readonly properties?: Record<string, Record<string, unknown>>;
    };
    expect(firstJson.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    const oneOf =
      (
        firstJson.properties?.plugins?.items as
          { readonly oneOf?: readonly Record<string, unknown>[] } | undefined
      )?.oneOf ?? [];
    expect(
      oneOf.some(
        (branch) =>
          (branch.properties as Record<string, Record<string, unknown>>)?.use?.const ===
            "./plugins/waves.ts" &&
          (
            (branch.properties as Record<string, Record<string, unknown>>)?.config?.properties as
              Record<string, unknown> | undefined
          )?.maxWaves !== undefined,
      ),
    ).toBe(true);

    // Repeating ensureTypes() and generate() with unchanged inputs does not rewrite or touch mtime.
    const stat1 = await stat(schemaPath, { bigint: true });
    await Bun.sleep(20);
    expect(await ctx.build.ensureTypes()).toEqual([]);
    await ctx.build.generate();
    const stat2 = await stat(schemaPath, { bigint: true });
    expect(stat2.mtimeNs).toBe(stat1.mtimeNs);
    expect(await Bun.file(schemaPath).text()).toBe(firstText);

    // Deleting `.takten/takten.schema.json` routes `typeTargetsFor` to `"configs"` and recreates it.
    await rm(schemaPath);
    const deleteTargets = ctx.build.typeTargetsFor({
      paths: new Set([".takten/takten.schema.json"]),
      fileChanges: [{ file: ".takten/takten.schema.json", kind: "deleted" }],
      assetsFolder: "assets/",
      isDocument: (p) => p.endsWith(".scene") || p.endsWith(".prefab"),
    });
    expect(deleteTargets.has("configs")).toBe(true);
    const recreated = await ctx.build.ensureTypes(undefined, deleteTargets);
    expect(recreated).toEqual([{ file: ".takten/takten.schema.json", kind: "created" }]);

    // Updating plugin Config Schema + refreshing project updates `.takten/takten.schema.json` cleanly.
    const customPluginV2 = customPluginV1.replace(
      "maxWaves: Schema.Int.check(Schema.isGreaterThan(0)),",
      'maxWaves: Schema.Int.check(Schema.isGreaterThan(0)),\n    difficulty: Schema.Literals(["normal", "hard"]),',
    );
    await Bun.write(join(root, "plugins/waves.ts"), customPluginV2);
    await Bun.write(
      join(root, "takten.json"),
      JSON.stringify({
        $schema: "./.takten/takten.schema.json",
        name: "takten-schema-pipeline",
        plugins: [{ use: "./plugins/waves.ts", config: { maxWaves: 5, difficulty: "hard" } }],
      }),
    );
    await ctx.project.refresh(new Set(["takten.json", "plugins/waves.ts"]));

    const updateTargets = ctx.build.typeTargetsFor({
      paths: new Set(["takten.json", "plugins/waves.ts"]),
      fileChanges: [
        { file: "takten.json", kind: "changed" },
        { file: "plugins/waves.ts", kind: "changed" },
      ],
      assetsFolder: "assets/",
      isDocument: (p) => p.endsWith(".scene") || p.endsWith(".prefab"),
    });
    expect(updateTargets.has("configs")).toBe(true);
    const updatedChanges = await ctx.build.ensureTypes(undefined, updateTargets);
    expect(updatedChanges).toContainEqual({
      file: ".takten/takten.schema.json",
      kind: "changed",
    });

    const secondJson = JSON.parse(await Bun.file(schemaPath).text()) as {
      readonly properties?: Record<string, Record<string, unknown>>;
    };
    const oneOfV2 =
      (
        secondJson.properties?.plugins?.items as
          | {
              readonly oneOf?: readonly Record<string, unknown>[];
            }
          | undefined
      )?.oneOf ?? [];
    const wavesBranchV2 = oneOfV2.find(
      (branch) =>
        (branch.properties as Record<string, Record<string, unknown>>)?.use?.const ===
        "./plugins/waves.ts",
    );
    const wavesProps = (
      wavesBranchV2?.properties as Record<string, Record<string, Record<string, unknown>>>
    )?.config?.properties;
    expect(wavesProps?.difficulty).toBeDefined();
  });

  test("generated project tsconfig configures react-jsx with @takten/ui and typechecks game .tsx components", async () => {
    const ctx = await newProject(
      "tsx-project",
      [],
      {},
      {},
      {
        "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
import { Hud } from "./hud.tsx";
export const inputs = [];
export const configure = (options: Parameters<typeof createApp>[0]) => {
  void Hud;
  return Effect.succeed(createApp(options));
};
`,
        "src/hud.tsx": `
import { Box, Text } from "@takten/ui";

export function Hud() {
  return (
    <Box width={100}>
      <Text>Hello</Text>
    </Box>
  );
}
`,
      },
    );
    const project = ctx.project.current;
    await ctx.build.ensureTypes(undefined);

    const rootTsconfig = (await Bun.file(join(project.root, ".takten/tsconfig.json")).json()) as {
      compilerOptions: { jsx?: string; jsxImportSource?: string };
    };
    const gameTsconfig = (await Bun.file(
      join(project.root, ".takten/tsconfig.game.json"),
    ).json()) as {
      compilerOptions: { jsx?: string; jsxImportSource?: string };
    };
    expect(rootTsconfig.compilerOptions.jsx).toBe("react-jsx");
    expect(rootTsconfig.compilerOptions.jsxImportSource).toBe("@takten/ui");
    expect(gameTsconfig.compilerOptions.jsx).toBe("react-jsx");
    expect(gameTsconfig.compilerOptions.jsxImportSource).toBe("@takten/ui");

    const proc = Bun.spawnSync(
      [
        join(dirname(ENGINE_ROOT), "node_modules/.bin/tsc"),
        "--noEmit",
        "-p",
        join(project.root, ".takten/tsconfig.game.json"),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = proc.stdout.toString();
    const err = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, out, err }).toEqual({
      exitCode: 0,
      out: "",
      err: "",
    });
  });
});

describe("layered visual effects", () => {
  const layer = (id: string, source: object) => ({ id, source, start: 0, duration: 1 });
  const planar = (layers: object[]) => ({ formatVersion: 2, space: "planar", layers });
  const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
  const puff = { max: 1, lifetime: 0.2, loop: false, bursts: [{ at: 0, count: 1 }] };
  const authoring =
    AUTHORING +
    `
import { animationKinds } from "@takten/animation/authoring";
import { particleKind } from "@takten/particles/authoring";
export const dataKinds = [...animationKinds({registry}), particleKind];
export { particleEffects } from "./recipes";`;
  const recipes = `import { defineEffect } from "@takten/particles";
const puff = ${JSON.stringify(puff)};
export const particleEffects = [
  defineEffect("dust", { ...puff, textures: ["dust.png"] }),
  defineEffect("rare", { ...puff, textures: ["optional/star.png"] }),
];`;
  const inspecting = (inspect: string) => `
import { createApp } from "@takten/core";
import { Assets, assetsPlugin } from "@takten/assets";
import { visualEffectsPlugin } from "@takten/animation/vfx";
import { particlesPlugin } from "@takten/particles";
import { pixiRender, pixiParticles } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { Platform } from "@takten/platform";
import { transformPlugin } from "@takten/transform";
import { headlessRender } from "@takten/render";
import { Effect } from "effect";
import { particleEffects } from "./recipes";
export const inputs = [];
export const configure = options => Effect.gen(function*() {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const builder = createApp(options).use(assetsPlugin).use(transformPlugin).use(spritePlugin)
    .use(headless ? headlessRender({platform}) : pixiRender())
    .use(particlesPlugin({platform, effects: particleEffects}))
    .use(visualEffectsPlugin({platform}));
  if (!headless) builder.use(pixiParticles());
  return builder
    .system("update", "inspect", app => () => {
      const files = app.get(Assets);
      const status = (path, kind = "vfx") => files.status(files.asset(kind, path)).state;
      ${inspect}
    });
});`;
  const game = inspecting(`
    const local = import.meta.env.PLATFORM === "douyin" ? "bloom.vfx.json" : "land.vfx.json";
    throw new Error("vfx states " + [status(local), status("late.vfx.json"), status("bonus.vfx.json")]);
  `);

  const spatialGame = (renderer: string) =>
    inspecting('throw new Error(status("cast.vfx.json"));')
      .replace("createApp(options)", "createApp({...options, presentationEntities:128})")
      .replace(
        ".use(headless ?",
        '.use(cameraPlugin).use(graphics3D({storage:"presentation"})).use(headless ?',
      )
      .replace("pixiRender()", "pixiRender(" + renderer + ")")
      .replace(
        "visualEffectsPlugin({platform})",
        "visualEffectsPlugin({platform, spatial:spatialEffects})",
      )
      .replace("if (!headless) builder.use(pixiParticles());", "") +
    `
import { cameraPlugin } from "@takten/camera";
import { graphics3D } from "@takten/graphics3d";
import { spatialEffects } from "@takten/animation/vfx/spatial";`;

  test("a reviewed portable layer ships exact shared pages and rejects stale or interactive replacements", async () => {
    const page = await image(4, 4, BLUE).png().toBuffer();
    const pagePath = "optional/glow.png";
    const source = "assets/live.vfx.json";
    const file = "reviews/glow.vfx-bake.json";
    const live = encode({ formatVersion: 2, space: "spatial", layers: [] });
    const camera = { position: [0, 0, 10], target: [0, 0, 0], orthographicHeight: 3.5 };
    const layers = ["glow"];
    const generation = {
      slot: vfxBakeStore.slot(source, layers),
      inputs: { [source]: sha256Hex(live) },
      sequence: {
        tool: "takten-vfx-bake/1",
        color: "srgb",
        alpha: "straight",
        viewing: "fixed",
        camera,
        pivot: [2, 2],
        recipe: {
          file: source,
          layers,
          start: 0,
          duration: 1,
          fps: 1,
          width: 4,
          height: 4,
          camera,
        },
        samples: [{ frame: "effect#0", time: 0 }],
        trace: {},
        liveInputs: [],
        liveLayers: [],
        bakeable: layers,
        contributors: layers,
        atlas: {
          pages: { page: { id: "page", url: "glow.png", width: 4, height: 4 } },
          entries: {
            effect: {
              kind: "sequence",
              frames: { "0": { page: "page", x: 0, y: 0, width: 4, height: 4, trimmed: false } },
            },
          },
        },
        pages: { "glow.png": page.toString("base64") },
      },
    };
    const frame = pagePath + "#xywh=0,0,4,4";
    function cast(pitch = 0) {
      const review = {
        file,
        source,
        pitch,
        height: camera.orthographicHeight,
        sha256: sha256Hex(encode(generation)),
      };
      return encode({
        formatVersion: 2,
        space: "spatial",
        layers: [layer("glow", { billboard: { frames: [frame], portableOnly: true, review } })],
      });
    }
    const main = spatialGame("{}") + '\nexport const includedEffects=["shared.vfx.json"];';
    const ctx = await newProject(
      "vfx-baked",
      [],
      {
        "cast.vfx.json": cast(),
        "shared.vfx.json": cast(),
        "live.vfx.json": live,
        [pagePath]: page,
        "unused.vfx.json": encode({
          formatVersion: 2,
          space: "spatial",
          layers: [layer("spare", { billboard: "unused.png" })],
        }),
        "unused.png": page,
      },
      { subpackages: { optional: ["optional/**"] } },
      {
        "src/main.ts": main,
        "src/authoring.ts": authoring,
        "src/recipes.ts": recipes,
        [file]: JSON.stringify(generation),
      },
    );
    const project = ctx.project.current;
    const docs = await ctx.build.generate();
    const code = await hashCode(project, new Map(), docs.modules);
    expect(await code.playedByCode(docs, "web")).toEqual([]);
    const out = join(temp, "vfx-baked-out");
    const portable = await ctx.build.run("wechat", out);
    expect(portable.effectPages).toEqual([
      {
        asset: pagePath,
        path: expect.stringMatching(/^subpackages\/optional\//),
        subpackage: "optional",
        owners: ["assets/cast.vfx.json#glow", "assets/shared.vfx.json#glow"],
        bytes: page.length,
        rgbaBytes: 64,
        samplePixels: 16,
      },
    ]);
    const packed = portable.files.filter((item) => item.asset);
    expect(packed.map((item) => item.asset).sort()).toEqual([
      "cast.vfx.json",
      pagePath,
      "shared.vfx.json",
    ]);
    const png = Bun.file(join(out, portable.effectPages![0]!.path));
    expect(await png.bytes()).toEqual(new Uint8Array(page));
    const runtime = await Bun.file(
      join(out, packed.find((item) => item.asset === "cast.vfx.json")!.path),
    ).json();
    expect(runtime.layers[0].source.billboard).toEqual({
      frames: [frame],
      portableOnly: true,
      worldSize: 3.5,
    });
    const path = join(project.assetsDir, "cast.vfx.json");
    await Bun.write(path, cast(-0.4));
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(
      /wechat.*cast.vfx.json#glow.*viewing angle/,
    );
    await Bun.write(path, cast());
    await Bun.write(join(project.root, source), Buffer.concat([live, Buffer.from(" ")]));
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(
      /wechat.*glow.*live.vfx.json.*stale bake/,
    );
    await Bun.write(join(project.root, source), live);
    generation.sequence.bakeable = [];
    await Bun.write(join(project.root, file), encode(generation));
    await Bun.write(path, cast());
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(/wechat.*glow.*scene refraction/);
    expect(await png.bytes()).toEqual(new Uint8Array(page));
    await Bun.write(
      join(project.root, "src/main.ts"),
      spatialGame('{backend:"webgpu",particleCompute:true}'),
    );
    const strict = await ctx.build.run("web", join(temp, "vfx-baked-strict"));
    expect(strict.files.flatMap((f) => (f.asset ? [f.asset] : []))).toEqual(["cast.vfx.json"]);
    expect(strict.effectPages).toBeUndefined();
  });

  test("spatial profiles package only executable tiers and reject a missing portable alternative before publication", async () => {
    const emitter = (count: number) =>
      encode({
        formatVersion: 1,
        definitions: {
          plume: { kind: "emitter", capacity: 8, lifetime: 1, bursts: [{ at: 0, count }] },
        },
      });
    const program = { id: "plume", library: "heavy.vfxlib.json" };
    const fallback = { id: "plume", library: "portable.vfxlib.json" };
    const output = { size: 0.25, color: 0xffffff };
    const cast = (options: object) =>
      encode({
        formatVersion: 2,
        space: "spatial",
        layers: [layer("plume", { execution: "compute", program, output, ...options })],
      });
    const ctx = await newProject(
      "vfx-profiles",
      [],
      {
        "cast.vfx.json": cast({ fallback, computeTiers: ["high"] }),
        "heavy.vfxlib.json": emitter(6),
        "portable.vfxlib.json": emitter(2),
      },
      {},
      {
        "src/authoring.ts": authoring,
        "src/recipes.ts": recipes,
        "src/main.ts": spatialGame("{}"),
      },
    );
    const out = join(temp, "profiles");
    const portable = await ctx.build.run("wechat", out);
    expect(portable.files.flatMap((f) => (f.asset ? [f.asset] : [])).sort()).toEqual([
      "cast.vfx.json",
      "portable.vfxlib.json",
    ]);
    const packaged = await Bun.file(
      join(out, portable.files.find((f) => f.asset === "cast.vfx.json")!.path),
    ).json();
    expect(packaged.layers[0].source).toMatchObject({ program: { id: fallback.id }, output });
    expect(packaged.executable.variants[packaged.executable.portable.high].programs).toEqual([
      ["plume", 0, fallback.library],
    ]);
    expect(JSON.stringify(packaged)).not.toContain("heavy.vfxlib.json");
    expect(
      portable.modules.filter((path) =>
        /\/render-pixi\/src\/compute\/|\/program\/lower\.|\/tools\/(editor|media)\/|\/volume\//.test(
          path,
        ),
      ),
    ).toEqual([]);
    const original = await Bun.file(join(out, "game.js")).bytes();
    const path = join(ctx.project.current.assetsDir, "cast.vfx.json");
    await Bun.write(path, cast({}));
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(
      /cast.vfx.json.*layers\/0.*wechat.*plume.*WebGPU.*fallback/,
    );
    expect(await Bun.file(join(out, "game.js")).bytes()).toEqual(original);
    await Bun.write(
      join(ctx.project.current.root, "src/main.ts"),
      spatialGame('{backend:"webgpu",particleCompute:true}'),
    );
    await Bun.write(path, cast({ fallback, computeTiers: ["high"] }));
    const mixed = await ctx.build.run("web", join(temp, "profiles-web"));
    expect(mixed.files.flatMap((f) => (f.asset ? [f.asset] : [])).sort()).toEqual([
      "cast.vfx.json",
      "heavy.vfxlib.json",
      "portable.vfxlib.json",
    ]);
    const { executable } = await Bun.file(
      join(mixed.outDir, mixed.files.find((f) => f.asset === "cast.vfx.json")!.path),
    ).json();
    expect(executable.variants[executable.compute.high].programs).toEqual([
      ["plume", 0, program.library],
    ]);
    expect(executable.variants[executable.compute.low].programs).toEqual([
      ["plume", 0, fallback.library],
    ]);
    expect(mixed.modules.some((path) => path.includes("/render-pixi/src/compute/"))).toBeTrue();
  });

  test("a project validates named and file recipes, including children, before expanding a ring", async () => {
    const dust = layer("dust", { recipe: "dust" });
    const chips = layer("chips", { particle: "chips.particle.json" });
    const ctx = await newProject(
      "invalid-vfx",
      [],
      {
        "dust.png": await image(4, 4, BLUE).png().toBuffer(),
        "chips.particle.json": encode(puff),
        "land.vfx.json": encode(planar([dust, chips])),
      },
      {},
      { "src/authoring.ts": authoring, "src/recipes.ts": recipes },
    );
    const dir = ctx.project.current.assetsDir;
    const validate = async (layers: object[]) => {
      await Bun.write(join(dir, "land.vfx.json"), encode(planar(layers)));
      return ctx.build.generate();
    };
    await expect(validate([dust, dust])).rejects.toThrow(/land.vfx.json.*layers\/1\/id.*duplicate/);
    await expect(validate([dust, layer("lost", { recipe: "missing" })])).rejects.toThrow(
      /layers\/1\/source\/recipe.*missing/,
    );
    await expect(validate([dust, layer("lost", { recipe: "rare" })])).rejects.toThrow(
      /layers\/1\/source\/recipe.*optional\/star.png/,
    );
    await expect(validate([layer("wrong", { plane: "dust.png" })])).rejects.toThrow(
      /land.vfx.json.*layers\/0\/source/,
    );
    const file = join(dir, "chips.particle.json");
    await Bun.write(
      file,
      encode({ ...puff, onDeath: { count: 2, effect: "chips.particle.json" } }),
    );
    await expect(validate([dust, chips])).rejects.toThrow(/layers\/1\/source\/particle.*cycle/);
    await Bun.write(
      file,
      encode({ ...puff, bursts: [{ at: 0, count: 1, times: 1e12, every: 0 }] }),
    );
    await expect(validate([dust, chips])).rejects.toThrow(/layers\/1\/source\/particle.*bursts/);
    await Bun.write(file, encode({ ...puff, max: 1024 }));
    await expect(
      validate([{ ...chips, placement: { kind: "ring", count: 32, radii: [10, 8] } }]),
    ).rejects.toThrow(/chips.*capacity/);
    await Bun.write(
      join(ctx.project.current.root, "src/recipes.ts"),
      recipes.replace('"rare"', '"dust"'),
    );
    await expect(validate([dust])).rejects.toThrow(
      /authoring.ts.*particleEffects.*dust.*different/,
    );
  });

  test("the startup package follows a named texture and file children, and a planar release omits the unused 3D effect", async () => {
    const texture = await image(4, 4, BLUE).png().toBuffer();
    const material = (curve: string) => ({
      kind: "material",
      nodes: {
        age: { op: "attribute", attribute: "age", layout: { x: 1, y: 0 } },
        scratch: { op: "curve", curve: "unused.curve.json", at: { node: "age", port: "value" } },
        ramp: { op: "curve", curve, at: { node: "age", port: "value" } },
      },
      output: { node: "ramp", port: "value" },
    });
    const sparks = {
      ...layer("fire", {
        program: { library: "fire.vfxlib.json", id: "sparks" },
        output: { size: 8, color: 0xffcc00, opacity: 0.5 },
      }),
      material: { library: "heat.vfxlib.json", id: "glow" },
    };
    const ctx = await newProject(
      "vfx-closure",
      [],
      {
        "dust.png": texture,
        "optional/star.png": texture,
        "optional/tail.gradient.json": encode([{ t: 0, color: "#ffffff" }]),
        "fade.curve.json": encode([{ t: 0, v: 1 }]),
        "heat.curve.json": encode([{ t: 0, v: 0.75 }]),
        "unused.curve.json": encode([{ t: 0, v: 0.25 }]),
        "heat.vfxlib.json": encode({
          formatVersion: 1,
          definitions: { glow: material("heat.curve.json"), idle: material("unused.curve.json") },
        }),
        "fire.vfxlib.json": encode({
          formatVersion: 1,
          definitions: {
            sparks: {
              kind: "emitter",
              capacity: 4,
              lifetime: 1,
              bursts: [{ at: 0, count: 1 }],
              render: [
                {
                  id: "disabled",
                  enabled: false,
                  write: "unused",
                  graph: { library: "heat.vfxlib.json", id: "idle" },
                },
                {
                  id: "glow",
                  write: "intensity",
                  graph: { library: "heat.vfxlib.json", id: "glow" },
                },
              ],
            },
          },
        }),
        "chips.particle.json": encode({
          ...puff,
          textures: ["dust.png"],
          alpha: { min: 1, curve: "fade.curve.json" },
          onDeath: { count: 1, effect: "dust" },
        }),
        "tail.particle.json": encode({ ...puff, color: "optional/tail.gradient.json" }),
        "late.particle.json": encode({
          ...puff,
          onDeath: { count: 1, effect: "tail.particle.json" },
        }),
        "land.vfx.json": encode({
          ...planar([
            layer("dust", { recipe: "dust" }),
            layer("chips", { particle: "chips.particle.json" }),
            sparks,
          ]),
          parameters: { power: { type: "number", default: 1, max: 4 } },
          uniforms: { gain: { id: "gain", overrides: { strength: { input: "power" } } } },
          definitions: {
            gain: {
              kind: "material",
              inputs: { strength: { type: "number", default: 1, max: 2 } },
              nodes: { value: { op: "input", input: "strength" } },
              output: { node: "value", port: "value" },
            },
          },
        }),
        "late.vfx.json": encode(planar([layer("late", { particle: "late.particle.json" })])),
        "bonus.vfx.json": encode(
          planar([layer("bonus", { recipe: "rare" }), { ...sparks, id: "bonusFire" }]),
        ),
        "unused.vfx.json": encode(planar([layer("unused", { particle: "unused.particle.json" })])),
        "unused.particle.json": encode({
          ...puff,
          textures: ["dust.png"],
          color: "unused.gradient.json",
        }),
        "unused.gradient.json": encode([{ t: 0, color: "#ffaa00" }]),
        "bloom.vfx.json": encode({
          formatVersion: 2,
          space: "spatial",
          layers: [layer("petal", { model: "petal.glb", slot: "shell", texture: "petal.png" })],
        }),
        "petal.glb": Buffer.from("not imported"),
        "petal.png": texture,
      },
      { subpackages: { optional: ["optional/**"] } },
      { "src/authoring.ts": authoring, "src/main.ts": game, "src/recipes.ts": recipes },
    );
    const docs = await ctx.build.generate();
    expect(docs.effects.get("land.vfx.json")?.dependencies).toEqual(
      new Set([
        "dust.png",
        "chips.particle.json",
        "fade.curve.json",
        "fire.vfxlib.json",
        "heat.vfxlib.json",
        "heat.curve.json",
      ]),
    );
    const code = await hashCode(ctx.project.current, new Map(), docs.modules);
    expect(await code.playedByCode(docs, "web")).toEqual([{ kind: "vfx", path: "land.vfx.json" }]);
    await expect(Effect.runPromise(runHeadless(ctx.host, { steps: 1 }))).rejects.toThrow(
      "vfx states loaded,pending,pending",
    );
    const service = await Effect.runPromise(ctx.host.service(BuildServiceKey));
    const candidate = await Effect.runPromise(service.prepareDev());
    const added = join(ctx.project.current.assetsDir, "new.vfx.json");
    await Bun.write(added, encode(planar([layer("dust", { recipe: "dust" })])));
    expect(candidate.publish(candidate.documents.models)).toBeFalse();
    await rm(added);
    const curve = "fade.curve.json";
    await Bun.write(join(ctx.project.current.assetsDir, curve), encode([{ t: 0, v: 0.5 }]));
    expect(candidate.publish(candidate.documents.models)).toBeFalse();
    expect(JSON.parse(candidate.documents.compiled!.get(curve)!)).toEqual([{ t: 0, v: 1 }]);
    const out = join(temp, "vfx-release");
    const built = await ctx.build.run("wechat", out);
    const script = await Bun.file(join(out, "subpackages/runtime/game.js")).text();
    expect(
      script.match(
        /expanded graph exceeds|recursive or excessive stack reference|expected an emitter stack|expanded shader exceeds|recursive or excessive shader reference|read before initialization of|expression limit exceeded/g,
      ),
    ).toBeNull();
    const assets = built.files.filter(({ asset }) => asset);
    const shipped = new Map<string, string>();
    for (const { asset, path } of assets) {
      if (asset?.endsWith(".json")) shipped.set(asset, await Bun.file(join(out, path)).text());
    }
    expect(shipped.has("heat.vfxlib.json")).toBeFalse();
    expect(shipped.get("fire.vfxlib.json")).not.toMatch(
      /"definitions"|"nodes"|unused.curve.json|disabled/,
    );
    expect(JSON.parse(shipped.get("fire.vfxlib.json")!).programs).toHaveLength(1);
    const spark = (files?: ReadonlyMap<string, string>) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const platform = {
              fetchText: (file: string) =>
                Effect.succeed((files ?? candidate.documents.effectFiles).get(file)!),
              fetchBytes: () => Effect.succeed(new Uint8Array(texture)),
              texturePath: (path: string) => path,
            };
            const app = yield* buildApp(
              createApp()
                .use(assetsPlugin)
                .use(transformPlugin)
                .use(headlessRender({ platform }))
                .use(
                  particlesPlugin({
                    platform,
                    effects: { dust: { ...puff, textures: ["dust.png"] } },
                  }),
                )
                .use(visualEffectsPlugin({ platform })),
            );
            const file = "land.vfx.json";
            const fx = app.get(VisualEffects);
            const assets = app.get(Assets);
            let handle: number;
            if (files) {
              handle = assets.asset("vfx", file);
              yield* assets.whenLoaded([handle]);
            } else {
              const doc = readVfx(JSON.parse(candidate.documents.effectFiles.get(file)!), file);
              handle = yield* fx.prepare(
                { ...doc, layers: doc.layers.filter((layer) => layer.id === "fire") },
                file,
              );
            }
            const instance = fx.start(handle, { seed: 1, parameters: { power: 1.5 } });
            expect(instance.sample.uniforms.gain).toBe(1.5);
            expect(() => instance.setParameters({ power: 3 })).toThrow(/power.*gain.*strength/);
            instance.cancel();
            const play = fx.preview(handle, { seed: 1 });
            play.sample(0);
            app.frame(0);
            const view = app.get(Particles).views.find((view) => "program" in view);
            if (!view || !("program" in view)) throw new Error("missing spark output");
            const { color, size, rows, opacity } = view.program;
            return {
              color,
              size,
              intensity: rows.value("intensity", 0),
              opacity: typeof opacity === "string" ? rows.value(opacity, 0) : opacity,
            };
          }),
        ),
      );
    const preview = await spark();
    expect(preview).toEqual({ color: 0xffcc00, size: 8, intensity: 0.75, opacity: 0.375 });
    expect(await spark(shipped)).toEqual(preview);
    expect(assets.map(({ asset }) => asset).sort()).toEqual([
      "bonus.vfx.json",
      "chips.particle.json",
      "dust.png",
      "fade.curve.json",
      "fire.vfxlib.json",
      "heat.curve.json",
      "land.vfx.json",
      "late.particle.json",
      "late.vfx.json",
      "optional/star.png",
      "optional/tail.gradient.json",
      "tail.particle.json",
    ]);
    expect(assets.find(({ asset }) => asset === "optional/star.png")?.path).toStartWith(
      "subpackages/optional/",
    );
    expect(built.modules.join("\n")).not.toMatch(
      /\/three\/|\/vfx\/(spatial|graphs)\.|\/render-pixi\/src\/compute\/|\/program\/(lower|compile)\.|\/volume\/|\/tools\/(editor|media)\/|gltf-validator|@gltf-transform/,
    );
    const original = await Bun.file(join(out, "game.js")).bytes();
    const entry = join(ctx.project.current.root, "src/main.ts");
    await Bun.write(
      entry,
      game.replace("visualEffectsPlugin({platform})", "visualEffectsPlugin()"),
    );
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(
      /\.vfx.json.*wechat.*visualEffectsPlugin.*platform/,
    );
    await Bun.write(entry, game.replace("platform, effects:", "effects:"));
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(
      /land.vfx.json.*layers\/1.*wechat.*chips.*particlesPlugin.*platform/,
    );
    await Bun.write(
      entry,
      game.replace("effects: particleEffects", "effects: particleEffects.slice(1)"),
    );
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(
      /land.vfx.json.*layers\/0.*wechat.*dust.*particlesPlugin/,
    );
    await Bun.write(
      entry,
      game.replace(
        "effects: particleEffects",
        "effects: { dust: particleEffects[1], rare: particleEffects[1] }",
      ),
    );
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(
      /land.vfx.json.*wechat.*dust.*same definition/,
    );
    await Bun.write(entry, game.replace("if (!headless) builder.use(pixiParticles());", ""));
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(/\.vfx.json.*wechat.*pixiParticles/);
    await Bun.write(entry, game.replace('=== "douyin"', '=== "wechat"'));
    await expect(ctx.build.run("wechat", out)).rejects.toThrow(
      /bloom.vfx.json.*wechat.*petal.*graphics3D/,
    );
    expect(await Bun.file(join(out, "game.js")).bytes()).toEqual(original);
  });

  test("Play and headless follow their imports, and manual effects and child recipes wait for their package", async () => {
    const texture = await image(4, 4, BLUE).png().toBuffer();
    const local = encode(planar([layer("dust", { recipe: "dust" })]));
    const main =
      'import { local } from "./landing";\n' +
      inspecting(`
        const name = names[0];
        const manual = status(\`fx/\${name}.vfx.json\`);
        const body = status("body.particle.json", "particle");
        throw new Error("vfx states " + [status(local), status("body.vfx.json"), body, manual]);
      `);
    const manifest =
      'const names = ["manual"]; export const includedEffects = names.map(name => `fx/${name}.vfx.json`);';
    const ctx = await newProject(
      "vfx-platform",
      [],
      {
        "dust.png": texture,
        "optional/star.png": texture,
        "web.vfx.json": local,
        "headless.vfx.json": local,
        "fx/manual.vfx.json": local,
        "fx/unused.vfx.json": local,
        "body.vfx.json": encode(planar([layer("body", { particle: "body.particle.json" })])),
        "body.particle.json": encode({ ...puff, onDeath: { count: 1, effect: "rare" } }),
        "fallback.vfx.json": encode({
          formatVersion: 2,
          space: "spatial",
          layers: [layer("halo", { billboard: "dust.png" })],
        }),
      },
      { subpackages: { optional: ["optional/**"] } },
      {
        "src/main.ts": main + manifest,
        "src/authoring.ts": authoring,
        "src/recipes.ts": recipes,
        "src/landing.ts": 'export const local = "fallback.vfx.json";',
        "src/landing.web.ts": 'export const local = "web.vfx.json";',
        "src/landing.headless.ts": 'export const local = "headless.vfx.json";',
        "src/unrelated.ts": 'export const unused = "fx/unused.vfx.json";',
      },
    );
    const docs = await ctx.build.generate();
    const code = await hashCode(ctx.project.current, new Map(), docs.modules);
    expect(await code.playedByCode(docs, "web")).toEqual([{ kind: "vfx", path: "web.vfx.json" }]);
    expect(await code.playedByCode(docs, "headless")).toEqual([
      { kind: "vfx", path: "headless.vfx.json" },
    ]);
    await expect(Effect.runPromise(runHeadless(ctx.host, { steps: 1 }))).rejects.toThrow(
      "vfx states loaded,pending,pending,pending",
    );
    const out = join(temp, "vfx-platform-web");
    const built = await ctx.build.run("web", out);
    expect(
      built.files.flatMap(({ asset }) => (asset?.endsWith(".vfx.json") ? [asset] : [])).sort(),
    ).toEqual(["body.vfx.json", "fx/manual.vfx.json", "web.vfx.json"]);
    const audit = await Effect.runPromise(
      ctx.host.service(AuditServiceKey).pipe(Effect.flatMap((service) => service.run())),
    );
    expect(
      audit.filter(
        (issue) => issue.severity === "error" || issue.file === "assets/fx/manual.vfx.json",
      ),
    ).toEqual([]);
    const entry = join(ctx.project.current.root, "src/main.ts");
    await Bun.write(entry, main + manifest.replace("manual", "missing"));
    await expect(ctx.build.run("web", out)).rejects.toThrow(
      /web.*includedEffects.*fx\/missing.vfx.json/,
    );
    await Bun.write(
      entry,
      main.replace("effects: particleEffects", "effects: particleEffects.slice(0,1)") + manifest,
    );
    await expect(ctx.build.run("web", out)).rejects.toThrow(/body.vfx.json.*web.*body.*rare/);
  });

  const debrisRecipe = {
    space: "spatial",
    seed: 8,
    maximum: 8,
    spawn: { kind: "burst", count: 4 },
    shape: { kind: "point" },
    lifetime: [1, 1],
    speed: [1, 1],
    gravity: { x: 0, y: 0, z: 0 },
    drag: 0,
    ground: { kind: "none" },
    size: [[0, 0.2]],
    opacity: [[0, 1]],
    tint: 0xffffff,
    priority: "secondary",
  };
  test("spatial recipe diagnostics locate vector and slot errors before publishing a profile", async () => {
    const plate = Bun.file(
      new URL("../../../backends/render-pixi/pixels/fixtures/vfx/fx/plate.glb", import.meta.url),
    );
    const cast = (output: object) =>
      encode({
        formatVersion: 2,
        space: "spatial",
        definitions: {
          debris: { kind: "emitter", recipe: { ...debrisRecipe, outputs: [output] } },
        },
        layers: [layer("bits", { program: { id: "debris" } })],
      });
    const ctx = await newProject(
      "vfx-debris",
      [{ use: "@takten/media/models" }],
      {
        "plate.glb": await plate.bytes(),
        "cast.vfx.json": cast({ kind: "beam", width: 1, endAttribute: "missing" }),
      },
      {},
      {
        "src/main.ts": spatialGame("{}"),
        "src/authoring.ts": authoring,
        "src/recipes.ts": recipes,
      },
    );
    const path = join(ctx.project.current.assetsDir, "cast.vfx.json");
    await expect(ctx.build.generate()).rejects.toThrow(
      /cast.vfx.json.*definitions\/debris\/recipe\/outputs\/0\/endAttribute.*full program/,
    );
    await Bun.write(path, cast({ kind: "ribbon", width: 1, length: 4, edgeAttribute: "velocity" }));
    await expect(ctx.build.generate()).rejects.toThrow(
      /cast.vfx.json.*definitions\/debris\/recipe\/outputs\/0\/edgeAttribute.*full program/,
    );
    const model = { kind: "mesh", model: "plate.glb", lit: false };
    await Bun.write(path, cast({ ...model, slot: "Lost" }));
    await expect(ctx.build.generate()).rejects.toThrow(
      /cast.vfx.json.*definitions\/debris\/recipe\/outputs\/0\/slot.*Lost/,
    );
    await Bun.write(path, cast({ ...model, slot: "Shell" }));
    const out = await ctx.build.run("web", join(temp, "vfx-debris-out"));
    expect(out.files.some((item) => item.asset === "plate.glb")).toBe(true);
  });

  test("portable recipe dependencies are checked at their library and shipped only on reachable profiles", async () => {
    const library = "debris.vfxlib.json";
    const debris = (model: string, slot: string) =>
      encode({
        formatVersion: 1,
        definitions: {
          rock: {
            kind: "emitter",
            recipe: {
              ...debrisRecipe,
              outputs: [
                { kind: "mesh", model, slot, lit: false },
                { kind: "billboard", texture: "shard.png" },
              ],
            },
          },
        },
      });
    const ctx = await newProject(
      "vfx-fallback-recipe",
      [{ use: "@takten/media/models" }],
      {
        "plate.glb": await Bun.file(
          new URL(
            "../../../backends/render-pixi/pixels/fixtures/vfx/fx/plate.glb",
            import.meta.url,
          ),
        ).bytes(),
        "shard.png": await image(4, 4, BLUE).png().toBuffer(),
        [library]: debris("missing.glb", "Shell"),
        "cast.vfx.json": encode({
          formatVersion: 2,
          space: "spatial",
          definitions: { gpu: { kind: "emitter", capacity: 8, lifetime: 1 } },
          layers: [
            layer("bits", {
              execution: "compute",
              program: { id: "gpu" },
              fallback: { library, id: "rock" },
            }),
          ],
        }),
      },
      {},
      {
        "src/main.ts": spatialGame(
          'import.meta.env.PLATFORM === "web" ? {backend:"webgpu",particleCompute:true} : {}',
        ),
        "src/authoring.ts": authoring,
        "src/recipes.ts": recipes,
      },
    );
    const path = join(ctx.project.current.assetsDir, library);
    await expect(ctx.build.generate()).rejects.toThrow(
      /debris.vfxlib.json.*definitions\/rock\/recipe\/outputs\/0\/model.*missing.glb/,
    );
    await Bun.write(path, debris("plate.glb", "Lost"));
    await expect(ctx.build.generate()).rejects.toThrow(
      /debris.vfxlib.json.*definitions\/rock\/recipe\/outputs\/0\/slot.*Lost/,
    );
    await Bun.write(path, debris("plate.glb", "Shell"));
    for (const target of ["wechat", "douyin", "web"] as const) {
      const out = await ctx.build.run(target, join(temp, "fallback-" + target));
      const assets = out.files.flatMap((file) => (file.asset ? [file.asset] : []));
      expect(assets).toContain("cast.vfx.json");
      const optional = [library, "plate.glb", "shard.png"];
      expect(optional.filter((asset) => assets.includes(asset))).toEqual(
        target === "web" ? [] : optional,
      );
    }
  });

  test("model material slots are checked against the imported scene before preview", async () => {
    const plate = Bun.file(
      new URL("../../../backends/render-pixi/pixels/fixtures/vfx/fx/plate.glb", import.meta.url),
    );
    const composition = (slot: string) =>
      encode({
        formatVersion: 2,
        space: "spatial",
        layers: [layer("armor", { model: "plate.glb", slot })],
      });
    const ctx = await newProject(
      "vfx-slot",
      [{ use: "@takten/media/models" }],
      {
        "plate.glb": await plate.bytes(),
        "land.vfx.json": composition("Missing"),
      },
      {},
      { "src/main.ts": game, "src/authoring.ts": authoring, "src/recipes.ts": recipes },
    );
    await expect(ctx.build.generate()).rejects.toThrow(
      /land.vfx.json.*layers\/0\/source\/slot.*armor.*Missing/,
    );
    await Bun.write(join(ctx.project.current.assetsDir, "land.vfx.json"), composition("Shell"));
    expect((await ctx.build.generate()).models.assets.has("plate.glb")).toBeTrue();
  });
});

test("prediction inspects portable roles before publication and preserves the previous build on incompatible target overrides", async () => {
  const shared = `import {createApp} from '@takten/core';
import {u8} from '@takten/ecs';
import {fixedLayout,definePredictedWorld} from '@takten/net';
import {surface} from './surface';
export const remotePlayers=63;
export const world=definePredictedWorld({version:'rules',simulation:[surface],command:fixedLayout([['axis',u8()]]),self:fixedLayout([['counter',u8()]]),stepRate:60,snapshotRate:30,components:[],events:[],model(){throw new Error('audit accessed client model');}});
export const host=()=>createApp({stepRate:60,rollback:false,deterministic:false}).use(world.plugin);
export const client=host;`;
  const ctx = await newProject(
    "prediction-check",
    [],
    {},
    { server: { prediction: "src/online.ts" } },
    {
      "src/online.ts": shared,
      "src/surface.ts": "export const surface='fixed-a';",
      "src/main.ts": GAME + "export {client} from './online';",
      "src/server/main.ts": "export {host} from '../online';",
    },
  );
  const project = ctx.project.current;
  const build = await ctx.build.run("web");
  expect(build.featurePlan?.prediction?.client).toMatchObject({
    remotePlayers: 63,
    commandBytes: 1,
    selfBytes: 1,
    maxInputBytes: 74,
  });
  expect(build.featurePlan?.prediction?.host.fingerprint).toBe(
    build.featurePlan?.prediction?.client.fingerprint,
  );
  const before = await Bun.file(join(build.outDir, "index.html")).text();
  await Bun.write(join(project.root, "src/surface.web.ts"), "export const surface='fixed-b';");
  await expect(ctx.build.run("web")).rejects.toThrow("expected host");
  expect(await Bun.file(join(build.outDir, "index.html")).text()).toBe(before);
  await rm(join(project.root, "src/surface.web.ts"));
  const audit = await Effect.runPromise(ctx.host.service(AuditServiceKey));
  for (const [source, problem] of [
    [shared.replace("export const client=host;", ""), "prediction.client"],
    [shared.replace("remotePlayers=63", "remotePlayers=64"), "1..63"],
    [shared.replace("rollback:false", "rollback:true"), "rollback=false"],
  ] as const) {
    await Bun.write(join(project.root, "src/online.ts"), source);
    const report = await Effect.runPromise(
      audit.runReport({ targets: ["web"], revision: "checked" }),
    );
    expect(report.problems.find((p) => p.code === "prediction")).toMatchObject({
      severity: "error",
      file: "src/online.ts",
      target: "web",
      currentRevision: "checked",
      message: expect.stringContaining(problem),
    });
  }
  await Bun.write(join(project.root, "src/online.ts"), shared);
  for (const target of ["wechat", "douyin"] as const)
    await Bun.write(
      join(project.root, "src/surface." + target + ".ts"),
      "import {createRoomManager} from '@takten/server';export const surface=String(createRoomManager);",
    );
  const broken = await Effect.runPromise(
    audit.runReport({ targets: ["wechat", "douyin"], revision: "checked" }),
  );
  for (const target of ["wechat", "douyin"])
    expect(
      broken.problems.find((p) => p.target === target && p.severity === "error")?.message,
    ).toContain("surface." + target + ".ts");
});

test("a project can import an unseen preparation set before any view exists", async () => {
  const ctx = await newProject(
    "unseen-preparation",
    [],
    { "chime.mp3": new Uint8Array([1, 2, 3]) },
    {},
    {
      "src/authoring.ts":
        AUTHORING + 'export const preparationSets = {arrival:{sounds:["chime.mp3"]}};',
      "src/main.ts": GAME + 'export {prepareVariants} from "@project/presentation";',
    },
  );
  const project = ctx.project.current;
  const file = join(project.root, ".takten/presentation.ts");
  await ctx.build.generate();
  const source = await Bun.file(file).text();
  expect(source).toContain('"arrival"');
  const bundle = await bundleCode(
    project,
    "headless",
    'export {prepareVariants} from "../src/main";',
    { externalEngine: true, keepRead: true },
  );
  expect(bundle.read.has(file)).toBe(true);
  await Bun.write(join(project.root, "assets/chime.mp3"), new Uint8Array([4]));
  await ctx.build.generate();
  const next = await Bun.file(file).text();
  expect(next).not.toBe(source);
  await Bun.write(
    join(project.root, "src/authoring.ts"),
    AUTHORING + 'export const preparationSets = {arrival:{sounds:["missing.mp3"]}};',
  );
  await expect(ctx.build.generate()).rejects.toThrow(/arrival.*missing.mp3/);
  expect(await Bun.file(file).text()).toBe(next);
});

test("a preparation set selects a private material, registered outputs and every alternate clip", async () => {
  const plate = await Bun.file(
    new URL("../../../backends/render-pixi/pixels/fixtures/vfx/fx/plate.glb", import.meta.url),
  ).bytes();
  const shader = "src/shaders/screen.shader.wgsl";
  const code = `// @spatial opaque
// @uniform level: f32
fn effect(uv: vec2f) -> vec4f { return map(uv) * level; }`;
  const column = {
    space: "spatial",
    seed: 11,
    maximum: 4,
    spawn: { kind: "burst", count: 4 },
    shape: { kind: "point" },
    lifetime: [1, 1],
    speed: [1, 2],
    gravity: { x: 0, y: 0, z: 0 },
    drag: 0,
    ground: { kind: "none" },
    size: [[0, 1]],
    opacity: [[0, 1]],
    tint: 0xffffff,
    priority: "impact",
    outputs: [
      { kind: "mesh", model: "plate.glb", slot: "Shell", lit: false },
      { kind: "ribbon", texture: "ribbon.png", edgeAttribute: "origin", length: 4, width: 0.1 },
    ],
  };
  const sounds = { "chime.mp3": { others: [{ path: "other.mp3", weight: 2 }] } };
  const selection = {
    materials: [
      {
        id: "mesh",
        path: "plate.glb",
        slot: "Shell",
        texture: "ribbon.png",
        alphaMode: "mask",
        shader,
        uniforms: { level: 1 },
        passes: ["color", "pick"],
        projection: "orthographic",
      },
    ],
    particles: [{ id: "column", path: "column", recipe: column, passes: ["color"] }],
    sounds: [{ path: "chime.mp3", ...sounds["chime.mp3"] }],
    alternatives: {
      wechat: {
        reason: "Use the static single-sample mesh",
        models: [{ id: "mesh", path: "plate.glb", passes: ["color"], samples: 1 }],
      },
    },
  };
  const authoring = (set: object) =>
    AUTHORING +
    "export const preparationSets = " +
    JSON.stringify({
      arrival: set,
      closeup: {
        models: [
          {
            id: "mesh",
            path: "plate.glb",
            projection: "perspective",
            passes: ["color"],
            samples: 1,
          },
        ],
      },
      chime: { sounds: [{ path: "chime.mp3", ...sounds["chime.mp3"] }] },
    }) +
    ";";
  const ctx = await newProject(
    "preparation-dependencies",
    [{ use: "@takten/media/models" }],
    {
      "plate.glb": plate,
      "ribbon.png": await image(8, 8, RED).png().toBuffer(),
      "chime.mp3": new Uint8Array([1]),
      "other.mp3": new Uint8Array([2]),
    },
    { subpackages: { detail: ["plate.glb"] } },
    {
      "src/authoring.ts": authoring(selection),
      [shader]: code,
      "src/main.ts": GAME.replace("(options)", "(options: Parameters<typeof createApp>[0])"),
      "src/prepare.ts": `import type { App } from "@takten/core";
      import { prepareVariants, preparationSets } from "@project/presentation";
      const prepare = (app: App) => prepareVariants(app, "arrival");
      const bytes: number = preparationSets.arrival.resources["plate.glb"].bytes;
      export { prepare, bytes };`,
    },
  );
  const { root } = ctx.project.current;
  const file = join(root, ".takten/presentation.ts");
  const saved = await ctx.build.generate();
  const latest = () => Bun.file(file).text();
  const original = await latest();
  expect(original).toContain("screen.shader.wgsl");
  expect(original).toContain("other.mp3");
  expect(original).toContain("programRevision");
  expect(original).toContain('"subpackage":"detail"');
  const types = Bun.spawnSync(
    [
      join(dirname(ENGINE_ROOT), "node_modules/.bin/tsc"),
      "--noEmit",
      "-p",
      join(root, ".takten/tsconfig.game.json"),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect([types.exitCode, types.stdout.toString(), types.stderr.toString()]).toEqual([0, "", ""]);
  expect((await ctx.build.generate()).modules!.get("presentation")).toBe(
    saved.modules!.get("presentation"),
  );
  const sound = "assets/other.mp3";
  await Bun.write(join(root, sound), new Uint8Array([3]));
  await ctx.build.ensureTypes(undefined, new Set(["documents"]));
  expect(await latest()).not.toBe(original);
  const prior = await latest();
  const edit = code.replace("level;", "(level * 0.5);");
  const session = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const snapshot = yield* captureBuildInputs(
          root,
          Effect.succeed({
            source: "session" as const,
            revision: "shader-edit",
            diskRevision: savedBuildInputs(ctx.project.current).receipt.revision,
            files: { [shader]: edit },
            deleted: [],
          }),
        );
        const build = yield* snapshot.host.service(BuildServiceKey);
        return (yield* build.generate()).modules!.get("presentation")!;
      }),
    ),
  );
  expect(session).not.toBe(prior);
  expect(await latest()).toBe(prior);
  await Bun.write(join(root, shader), edit);
  const change = ctx.build.typeTargetsFor({
    fileChanges: [{ file: shader, kind: "changed" }],
    paths: new Set([shader]),
    assetsFolder: "assets/",
    isDocument: () => false,
  });
  expect(change.has("documents")).toBe(true);
  await ctx.build.ensureTypes(undefined, change);
  const revised = await latest();
  expect(revised).not.toBe(prior);
  expect(revised).toBe(session);
  const amend = (set: object) => Bun.write(join(root, "src/authoring.ts"), authoring(set));
  await amend({ ...selection, materials: [{ ...selection.materials[0], texture: undefined }] });
  await expect(ctx.build.generate()).rejects.toThrow(/arrival.*mesh.*missing map/);
  await amend({ ...selection, materials: [{ ...selection.materials[0], samples: 3 }] });
  await expect(ctx.build.generate()).rejects.toThrow(/arrival.*mesh.*samples.*1, 2 or 4/);
  await amend({ ...selection, materials: [{ ...selection.materials[0], layers: "ribbon.png" }] });
  await expect(ctx.build.generate()).rejects.toThrow(/arrival.*mesh.*layers.*layers[.]png/);
  await amend({ ...selection, materials: [{ ...selection.materials[0], alphaMode: "cut" }] });
  await expect(ctx.build.generate()).rejects.toThrow(/arrival.*mesh.*alphaMode/);
  await amend({
    ...selection,
    sounds: [{ path: "chime.mp3", others: [{ path: "other.mp3", weight: 0 }] }],
  });
  await expect(ctx.build.generate()).rejects.toThrow(/chime.mp3.*other.mp3.*weight 0/);
  await amend({
    ...selection,
    particles: [
      {
        ...selection.particles[0],
        recipe: {
          ...column,
          outputs: [{ ...column.outputs[1], edgeAttribute: "absent" }],
        },
      },
    ],
  });
  await expect(ctx.build.generate()).rejects.toThrow(/arrival.*column.*edgeAttribute/);
  await amend({ ...selection, sounds: [{ path: "chime.mp3", others: ["missing.mp3"] }] });
  await expect(ctx.build.generate()).rejects.toThrow(/arrival.*chime.mp3.*missing.mp3/);
  expect(await latest()).toBe(revised);
  await amend(selection);
  const planar = await ctx.build.stage("web", join(temp, "unused-set"));
  expect(planar.problems).toEqual([]);
  expect(
    planar.files.filter(
      (f) => f.asset && ["plate.glb", "ribbon.png", "other.mp3"].includes(f.asset),
    ),
  ).toHaveLength(0);
  expect(planar.modules.some((f) => f.includes("/three/"))).toBe(false);
  const main =
    SPATIAL_GAME +
    `
    import { pixiRender } from "@takten/render-pixi";
    import { particlesPlugin } from "@takten/particles";
    import { spatialParticles } from "@takten/particles/spatial";
    import { audioPlugin } from "@takten/audio";
    import { webAudio } from "@takten/audio-webaudio";
    import { Scope } from "effect";
    import { prepareVariants } from "@project/presentation";
    export const configure = options => Effect.succeed(base(options).use(graphics3D())
      .use(pixiRender({backend:"webgl2"}))
      .use(particlesPlugin({ spatial: spatialParticles({column: ${JSON.stringify(column)}}) }))
      .use(audioPlugin({backend:webAudio(), sounds:${JSON.stringify(sounds)}}))
      .startup(app => app.forkEngine(prepareVariants(app, "arrival").pipe(Scope.provide(app.scope)))));`;
  await Bun.write(ctx.project.current.entry, main);
  const web = await ctx.build.stage("web", join(temp, "selected-set"));
  expect(web.problems).toEqual([]);
  expect(web.generatedModules!.get("presentation")).toContain("other.mp3");
  expect(web.files.some((f) => f.asset === "ribbon.png")).toBe(true);
  expect(web.files.filter((f) => f.asset === "plate.glb").length).toBeGreaterThan(1);
  await Bun.write(
    ctx.project.current.entry,
    main.replace('backend:"webgl2"', 'backend:"webgl2",spatialPicking:false'),
  );
  await expect(ctx.build.stage("web", join(temp, "missing-picking"))).rejects.toThrow(
    /web.*arrival.*mesh.*spatialPicking/,
  );
  await Bun.write(ctx.project.current.entry, main.replace('backend:"webgl2"', 'backend:"webgpu"'));
  await amend({ ...selection, materials: [{ ...selection.materials[0], samples: 2 }] });
  await expect(ctx.build.stage("web", join(temp, "missing-samples"))).rejects.toThrow(
    /web.*arrival.*mesh.*2 samples/,
  );
  await amend(selection);
  await Bun.write(
    ctx.project.current.entry,
    main
      .replace("@takten/audio-webaudio", "@takten/audio-silent")
      .replaceAll("webAudio", "silentAudio"),
  );
  await expect(ctx.build.stage("web", join(temp, "missing-mixer"))).rejects.toThrow(
    /web.*arrival.*chime.mp3.*silent/,
  );
  await Bun.write(ctx.project.current.entry, main.replace('"maximum":4', '"maximum":8'));
  await expect(ctx.build.stage("web", join(temp, "mismatched-set"))).rejects.toThrow(
    /web.*arrival.*column.*spatialParticles/,
  );
  await Bun.write(ctx.project.current.entry, main.replace('"other.mp3"', '"chime.mp3"'));
  await expect(ctx.build.stage("web", join(temp, "mismatched-pool"))).rejects.toThrow(
    /web.*arrival.*chime.mp3.*other.mp3/,
  );
  await Bun.write(ctx.project.current.entry, main);
  const mini = await ctx.build.generate(undefined, "wechat");
  expect(mini.modules!.get("presentation")).toContain("Use the static single-sample mesh");
  expect(mini.modules!.get("presentation")).not.toContain("programRevision");
  expect(await latest()).toBe(revised);
});

test.each(["none", "meshopt"] as const)(
  "reusing spatial checks accounts for scene, tolerance, descriptor and private buffers (%s)",
  async (compression) => {
    const { verifyLevels } = await import("./spatialLevels");
    const { affine3D } = await import("@takten/math");
    const ctx = await newProject(
      "spatial-verification-" + compression,
      [{ use: "@takten/media/models", config: { compression } }],
      {},
    );
    const project = ctx.project.current;
    const plate = Bun.file(
      new URL("../../../backends/render-pixi/pixels/fixtures/vfx/fx/plate.glb", import.meta.url),
    );
    const base = await ctx.assets.convert("base.glb", plate, { project, target: "dev" });
    const exact = await ctx.assets.convert("fine.glb", plate, { project, target: "dev" });
    const files = new Map([
      ["base.glb", base],
      ["fine.glb", exact],
    ]);
    const check = (deviation: number, scene = "") =>
      verifyLevels(
        project,
        [
          {
            location: "plate",
            exact: "fine.glb",
            base: "base.glb",
            deviation,
            scene,
            placement: {
              file: "main.scene",
              part: "plate",
              chunk: "plate",
              zone: undefined,
              transform: affine3D.identity(),
              near: 0,
              far: 0,
              minimumDistance: 0,
              tolerance: 1,
              shadowTolerance: 0,
              slot: "",
              alphaMode: undefined,
              layer: 0,
            },
          },
        ],
        files,
        "dev",
      );
    await check(0.1);
    await check(0.1);
    await expect(check(0.1, "Missing")).rejects.toThrow(/Missing/);
    const descriptor = (await base.file.content.json()) as {
      gltf: { nodes: { translation: number[] }[] };
    };
    descriptor.gltf.nodes[0]!.translation = [0.05, 0, 0];
    const shifted = new Blob([JSON.stringify(descriptor)]);
    files.set("base.glb", { ...base, file: { ...base.file, content: shifted } });
    await check(0.1);
    await expect(check(0.01)).rejects.toThrow(/plate.*deviation exceeds/);
    descriptor.gltf.nodes[0]!.translation = [1, 0, 0];
    files.set("base.glb", {
      ...base,
      file: { ...base.file, content: new Blob([JSON.stringify(descriptor)]) },
    });
    await expect(check(0.1)).rejects.toThrow(/plate.*deviation exceeds/);
    files.set("base.glb", base);
    files.set("fine.glb", {
      ...exact,
      file: {
        ...exact.file,
        siblings: exact.file.siblings!.map(({ path, bytes }) => ({
          path,
          bytes: new Uint8Array(bytes.length),
        })),
      },
    });
    await expect(check(0.1)).rejects.toThrow(
      compression === "meshopt"
        ? /plate.*fine\.glb.*Malformed buffer data/
        : /plate.*deviation exceeds/,
    );
  },
);

test("a spatial build validates the delivered base and defers only the exact presentation part", async () => {
  const plate = await Bun.file(
    new URL("../../../backends/render-pixi/pixels/fixtures/vfx/fx/plate.glb", import.meta.url),
  ).bytes();
  const ctx = await newProject(
    "spatial-base",
    [{ use: "@takten/media/models" }],
    { "base.glb": plate, "fine.glb": plate },
    { subpackages: { detail: ["fine.glb"] } },
    {
      "src/main.ts":
        SPATIAL_GAME +
        `
        import { Platform } from "@takten/platform";
        import { headlessRender } from "@takten/render";
        export const configure = options => Effect.gen(function* () {
          const platform = yield* Platform;
          return base(options).use(graphics3D({storage:"presentation"})).use(headlessRender({platform}));
        });`,
      "src/authoring.ts":
        'import {ComponentRegistry} from "@takten/scene"; import {authoring as camera} from "@takten/camera/authoring"; import {authoring as graphics} from "@takten/graphics3d/authoring"; import {authoring as transform} from "@takten/transform/authoring"; export const registry = new ComponentRegistry({names:{layer:["main"]}}).use(transform,camera,graphics); export const preparationSets={display:{models:[{id:"fine",path:"fine.glb",passes:["color","pick"]}]}};',
      "scenes/main.scene": JSON.stringify({
        entities: {
          plate: {
            domain: "presentation",
            Transform3D: {},
            Model3D: { source: "fine.glb" },
            VisibilityRange3D: { base: "base.glb", deviation: 0.1 },
          },
        },
      }),
    },
  );
  const generated = await ctx.build.generate();
  const part = generated.data["scenes/main.scene"]!.presentation!.entities[0]!;
  expect(part.components.Model3D?.source).toEqual({
    asset: "model3d",
    path: "fine.glb",
    deferred: true,
  });
  expect(part.components.VisibilityRange3D?.base).toEqual({ asset: "model3d", path: "base.glb" });
  expect(generated.models.spatialIndex!.resources["fine.glb"]!.subpackage).toBe("detail");
  expect(generated.models.spatialIndex!.resources["base.glb"]!.subpackage).toBeNull();
  expect(generated.modules?.get("presentation")).toContain('"fine.glb"');
  const bundle = await bundleCode(
    ctx.project.current,
    "headless",
    'export {prepareVariants} from "@project/presentation"; export {configure, inputs} from "../src/main";',
    { externalEngine: true, modules: generated.modules },
  );
  const mod = await importCode<
    GameModule & {
      prepareVariants(
        app: import("@takten/core").App,
        name: "display",
      ): import("@takten/assets").Preparation<unknown>;
    }
  >(bundle.entry);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* buildApp(createApp().use(assetsPlugin).use(headlessRender()));
        const result = yield* Effect.flip(mod.prepareVariants(app, "display"));
        expect(result).toMatchObject({
          reason: "capability",
          subject: "fine",
          detail: expect.stringContaining("display"),
        });
        const unknown = yield* Effect.flip(mod.prepareVariants(app, "toString" as "display"));
        expect(unknown).toMatchObject({
          _tag: "PreparationFailure",
          subject: "toString",
          reason: "capability",
        });
        const requested: string[] = [];
        let available = true;
        const host = headlessForTests(
          {
            readFile: async (path) => {
              requested.push(path);
              if (!available) throw new Error("missing base");
              return generated.models.assets.get(path)!.file.content.bytes();
            },
          },
          yield* Effect.scope,
        );
        const start = () =>
          createGameApp(mod, {
            app: { maxEntities: 16, presentationEntities: 16 },
            documents: generated.data,
            names: { layer: ["main"] },
            startScene: "scenes/main.scene",
          }).pipe(
            Effect.provideService(
              Platform,
              Object.assign(Object.create(host) as PlatformApi, { name: "web" }),
            ),
          );
        const session = yield* start();
        session.app.frame(0);
        expect(requested).toEqual(["base.glb"]);
        const files = session.app.get(Assets);
        expect(files.status(files.declare("model3d", "fine.glb")).state).toBe("released");
        available = false;
        const log = spyOn(console, "error").mockImplementation(() => {});
        try {
          expect(String(yield* Effect.flip(start()))).toContain("required base base.glb");
        } finally {
          log.mockRestore();
        }
      }),
    ),
  );
  await Bun.write(
    ctx.project.current.entry,
    SPATIAL_GAME +
      `
    import { pixiRender } from "@takten/render-pixi";
    import { prepareVariants } from "@project/presentation";
    export const configure = options => Effect.succeed(
      base({...options,presentationEntities:16}).use(graphics3D({storage:"presentation"})).use(pixiRender({backend:"webgl2"}))
    );
    export const prepare = app => prepareVariants(app,"display");`,
  );
  for (const target of ["web", "wechat", "douyin"] as const) {
    const result = await ctx.build.stage(target, join(temp, "spatial-base-" + target));
    expect(result.problems).toEqual([]);
    expect(result.modules.some((file) => file.endsWith("/three/visibility.ts"))).toBe(true);
    const detail = result.files.filter((file) => file.asset === "fine.glb");
    expect(detail.length).toBeGreaterThan(1);
    if (target !== "web") {
      for (const part of detail) expect(part.path).toStartWith("subpackages/detail/");
    }
  }
  const config = join(ctx.project.current.root, "takten.json");
  await Bun.write(
    config,
    JSON.stringify({
      ...(await Bun.file(config).json()),
      startScene: "scenes/main.scene",
      subpackages: { detail: ["fine.glb", "base.glb"] },
    }),
  );
  await ctx.project.refresh(new Set(["takten.json"]));
  const invalid = await ctx.build.stage("wechat", join(temp, "spatial-deferred-base"));
  expect(invalid.problems).toMatchObject([
    {
      target: "wechat",
      entity: "plate",
      file: "scenes/main.scene",
      message: expect.stringMatching(/chunk "plate".*required base.*base.glb.*detail/),
    },
  ]);
});

test("a managed lit entry reflects every reachable channel and rejects an indirect self-read", () => {
  const source = `// @spatial pbr
fn sampleBase(p:vec2<f32>)->vec4<f32>{return map(p);}
fn effect(uv:vec2<f32>)->vec4<f32>{return sampleBase(uv);}
fn materialFactors(uv:vec2<f32>)->vec2<f32>{return uv;}
fn tangentNormal(uv:vec2<f32>)->vec3<f32>{return vec3<f32>(uv,1.0);}
fn emission(uv:vec2<f32>)->vec3<f32>{return vec3<f32>(0.0);}`;
  const compile = (text: string) => compileSpatialShaderSource(text, "stone.shader.wgsl");
  const shader = compile(source);
  expect(() =>
    compile(source.replace("@spatial pbr", "@spatial pbr\n// @uniform roughness: f32")),
  ).toThrow(/stone.shader.wgsl:2.*roughness/);
  expect(shader).toMatchObject({
    lighting: "pbr",
    reads: ["map", "normal"],
    channels: ["tangentNormal", "materialFactors", "emission"],
  });
  expect(() => compile(source.replace("map(p)", "source(p)"))).toThrow(
    /stone.shader.wgsl.*opaqueColor/,
  );
  expect(() => compile(source.replace("return map(p);", "return vec4<f32>(depthGap);"))).toThrow(
    /stone.shader.wgsl.*depth/,
  );
});
