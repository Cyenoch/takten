import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHostEffect, type Project, type Target, type ToolHost } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";
import sharp from "sharp";

import {
  AssetsServiceKey,
  BuildServiceKey,
  buildTools,
  type AssetsServiceShape,
  type BuildServiceShape,
  type StagedBuild,
} from "./index";
import { createOpaqueBoundsClient, parseOpaqueBoundsManifest } from "./runtime";

setDefaultTimeout(60_000);

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const TSC_BIN = join(REPO_ROOT, "node_modules", ".bin", "tsc");

const temp = await mkdtemp(join(tmpdir(), "engine-atlas-ob-test-"));
const scopes: Scope.Closeable[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`;

const BASE_GAME = `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options: unknown) => Effect.succeed(createApp(options as never));
`;

async function makePng(
  width: number,
  height: number,
  paint: (x: number, y: number) => number,
): Promise<Uint8Array> {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4;
      buf[off] = 240;
      buf[off + 1] = 120;
      buf[off + 2] = 40;
      buf[off + 3] = paint(x, y);
    }
  }
  return new Uint8Array(
    await sharp(Buffer.from(buf), { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer(),
  );
}

interface FixtureHost {
  readonly root: string;
  readonly host: ToolHost;
  readonly project: Project;
  readonly refresh: (paths?: ReadonlySet<string>) => Promise<void>;
  readonly assets: AssetsServiceShape;
  readonly build: {
    readonly generate: () => Promise<Effect.Success<ReturnType<BuildServiceShape["generate"]>>>;
    readonly ensureTypes: (
      ...args: Parameters<BuildServiceShape["ensureTypes"]>
    ) => Promise<Effect.Success<ReturnType<BuildServiceShape["ensureTypes"]>>>;
    readonly stage: <T extends Target>(target: T, dir: string) => Promise<StagedBuild<T>>;
    readonly typeTargetsFor: BuildServiceShape["typeTargetsFor"];
  };
}

async function openAtlasProject(
  name: string,
  taktenConfig: Record<string, unknown>,
  assets: Record<string, Uint8Array>,
  sources: Record<string, string | Uint8Array> = {},
): Promise<FixtureHost> {
  const root = join(temp, name);
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name, ...taktenConfig }));
  await Bun.write(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: "./.takten/tsconfig.json" }),
  );
  await Bun.write(join(root, "src/main.ts"), BASE_GAME);
  await Bun.write(join(root, "src/authoring.ts"), AUTHORING);
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  for (const [rel, bytes] of Object.entries(assets)) {
    await Bun.write(join(root, "assets", rel), bytes);
  }
  for (const [rel, text] of Object.entries(sources)) {
    await Bun.write(join(root, rel), text);
  }
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const { host, opened, assetsService, buildService } = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const project = yield* created.project.open(root);
      return {
        host: created,
        opened: project,
        assetsService: yield* created.service(AssetsServiceKey),
        buildService: yield* created.service(BuildServiceKey),
      };
    }).pipe(Scope.provide(scope)),
  );
  let current = opened;
  return {
    root,
    host,
    get project() {
      return current;
    },
    async refresh(paths = new Set(["takten.json"])) {
      await Effect.runPromise(host.project.refresh(paths));
      current = await Effect.runPromise(host.project.current);
    },
    assets: assetsService,
    build: {
      generate: () => Effect.runPromise(buildService.generate()),
      ensureTypes: (...args) => Effect.runPromise(buildService.ensureTypes(...args)),
      stage: (target, dir) => Effect.runPromise(buildService.stage(target, dir)),
      typeTargetsFor: buildService.typeTargetsFor,
    },
  };
}

describe("atlas opaqueBounds integration", () => {
  test("computes untrimmed source-space bounds for opaque, padded, and fully transparent sprites while preserving trim: false", async () => {
    const ctx = await openAtlasProject(
      "basic-bounds",
      {
        plugins: [
          {
            use: "@takten/build/atlas",
            config: { opaqueBounds: true, trim: false, maxImageSize: 128 },
          },
        ],
      },
      {
        "solid.png": await makePng(16, 12, () => 255),
        "padded.png": await makePng(64, 48, (x, y) =>
          x >= 20 && x < 36 && y >= 14 && y < 42 ? 255 : 0,
        ),
        "empty.png": await makePng(24, 20, () => 0),
        "too-big.png": await makePng(160, 16, () => 255),
      },
    );

    const outDir = join(temp, "basic-bounds-out");
    const published = await ctx.assets.publish(ctx.project, "web", outDir, { hashNames: false });

    // `trim: false` is strictly preserved: packed atlas regions retain full untrimmed dimensions.
    expect(published.published.regions["padded.png"]?.width).toBe(64);
    expect(published.published.regions["padded.png"]?.height).toBe(48);
    expect(published.published.regions["empty.png"]?.width).toBe(24);
    expect(published.published.regions["empty.png"]?.height).toBe(20);

    expect(published.opaqueBounds).toEqual({
      order: ["empty.png", "padded.png", "solid.png"],
      entries: {
        "empty.png": {
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          sourceWidth: 24,
          sourceHeight: 20,
          empty: true,
        },
        "padded.png": {
          x: 20,
          y: 14,
          width: 16,
          height: 28,
          sourceWidth: 64,
          sourceHeight: 48,
          empty: false,
        },
        "solid.png": {
          x: 0,
          y: 0,
          width: 16,
          height: 12,
          sourceWidth: 16,
          sourceHeight: 12,
          empty: false,
        },
      },
    });

    // Generated `.takten/atlas.ts` carries the metadata; the package has no second copy of it beside the code.
    const stagedDir = join(temp, "basic-bounds-staged");
    const staged = await ctx.build.stage("web", stagedDir);
    expect(staged.problems).toEqual([]);
    expect(existsSync(join(stagedDir, "atlas/opaque-bounds.json"))).toBe(false);

    await ctx.build.ensureTypes();
    const atlasMod = (await import(join(ctx.root, ".takten/atlas.ts"))) as {
      readonly opaqueBoundsManifest: unknown;
      readonly findOpaqueBounds: (path: string) => unknown;
      readonly findOpaqueBoundsRect: (path: string) => unknown;
      readonly getOpaqueBounds: (path: string, context?: string) => unknown;
    };
    expect(atlasMod.opaqueBoundsManifest).toEqual(published.opaqueBounds);
    expect(atlasMod.findOpaqueBounds("padded.png")).toEqual({
      x: 20,
      y: 14,
      width: 16,
      height: 28,
      sourceWidth: 64,
      sourceHeight: 48,
      empty: false,
    });
    expect(atlasMod.findOpaqueBounds("empty.png")).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 24,
      sourceHeight: 20,
      empty: true,
    });
    expect(atlasMod.findOpaqueBoundsRect("empty.png")).toBeNull();
    expect(atlasMod.findOpaqueBoundsRect("missing.png")).toBeUndefined();
    expect(atlasMod.findOpaqueBounds("toString")).toBeUndefined();
    expect(() => atlasMod.getOpaqueBounds("missing.png", "hitbox")).toThrow(/hitbox.*missing\.png/);
  });

  test("invalidates disk caches and recomputes when opaqueBounds toggle or alphaThreshold changes", async () => {
    // Outer ring [2..14) x [2..14) has alpha 24; inner core [5..11) x [5..11) has alpha 200.
    const ringSprite = await makePng(16, 16, (x, y) => {
      if (x >= 5 && x < 11 && y >= 5 && y < 11) return 200;
      if (x >= 2 && x < 14 && y >= 2 && y < 14) return 24;
      return 0;
    });

    const ctx = await openAtlasProject(
      "cache-invalidation",
      { plugins: [{ use: "@takten/build/atlas", config: { opaqueBounds: false } }] },
      { "ring.png": ringSprite },
    );

    const setAtlasConfig = async (atlasConfig: Record<string, unknown>) => {
      await Bun.write(
        join(ctx.root, "takten.json"),
        JSON.stringify({
          name: "cache-invalidation",
          plugins: [{ use: "@takten/build/atlas", config: atlasConfig }],
        }),
      );
      await ctx.refresh();
    };

    // 1. Disabled: no opaqueBounds emitted on publish, empty .takten/atlas.ts.
    const offPublish = await ctx.assets.publish(ctx.project, "web", join(temp, "cache-off-pub"), {
      hashNames: false,
    });
    expect(offPublish.opaqueBounds).toBeUndefined();
    const offStage = await ctx.build.stage("web", join(temp, "cache-off-stage"));
    expect(offStage.problems).toEqual([]);
    await ctx.build.ensureTypes();
    const offModuleText = await Bun.file(join(ctx.root, ".takten/atlas.ts")).text();
    expect(offModuleText).toContain("export type AtlasOpaqueBoundsKey = never;");

    // 2. Toggle ON (default threshold 0): invalidates cache, includes alpha 24 ring [2..14) x [2..14).
    await setAtlasConfig({ opaqueBounds: true });
    const zeroPublish = await ctx.assets.publish(ctx.project, "web", join(temp, "cache-0-pub"), {
      hashNames: false,
    });
    expect(zeroPublish.opaqueBounds?.entries["ring.png"]).toEqual({
      x: 2,
      y: 2,
      width: 12,
      height: 12,
      sourceWidth: 16,
      sourceHeight: 16,
      empty: false,
    });

    await ctx.build.ensureTypes();
    expect(await Bun.file(join(ctx.root, ".takten/atlas.ts")).text()).toContain('"width": 12');

    // 3. Raise alphaThreshold to 50: invalidates both packAtlases cache & item bounds cache -> core [5..11).
    await setAtlasConfig({ opaqueBounds: { alphaThreshold: 50 } });
    const fiftyPublish = await ctx.assets.publish(ctx.project, "web", join(temp, "cache-50-pub"), {
      hashNames: false,
    });
    expect(fiftyPublish.opaqueBounds?.entries["ring.png"]).toEqual({
      x: 5,
      y: 5,
      width: 6,
      height: 6,
      sourceWidth: 16,
      sourceHeight: 16,
      empty: false,
    });
    await ctx.build.ensureTypes();
    expect(await Bun.file(join(ctx.root, ".takten/atlas.ts")).text()).toContain('"width": 6');

    // 4. Raise alphaThreshold to 220: invalidates cache again -> fully transparent (`empty: true`).
    await setAtlasConfig({ opaqueBounds: { alphaThreshold: 220 } });
    const highPublish = await ctx.assets.publish(ctx.project, "web", join(temp, "cache-220-pub"), {
      hashNames: false,
    });
    expect(highPublish.opaqueBounds?.entries["ring.png"]).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 16,
      sourceHeight: 16,
      empty: true,
    });

    await ctx.build.ensureTypes();
    expect(await Bun.file(join(ctx.root, ".takten/atlas.ts")).text()).toContain('"empty": true');

    // 5. Toggle back OFF: invalidates the module.
    await setAtlasConfig({ opaqueBounds: false });
    const reDisabledPublish = await ctx.assets.publish(
      ctx.project,
      "web",
      join(temp, "cache-off-again-pub"),
      { hashNames: false },
    );
    expect(reDisabledPublish.opaqueBounds).toBeUndefined();
    await ctx.build.ensureTypes();
    expect(await Bun.file(join(ctx.root, ".takten/atlas.ts")).text()).toContain(
      "export type AtlasOpaqueBoundsKey = never;",
    );
    // Repeated ensureTypes with no changes is a clean no-op.
    expect(await ctx.build.ensureTypes()).toEqual([]);

    // 6. Cache directory actually stored multiple distinct cache entries rather than overwriting or ignoring thresholds.
    const cacheEntries = await readdir(join(ctx.root, ".takten/cache/atlas"));
    expect(cacheEntries.filter((f) => f.startsWith("ob-item-")).length).toBeGreaterThanOrEqual(3);
  });

  test("emits strict ASCII-lexicographical, byte-identical outputs across runs and updates incrementally on asset edits", async () => {
    const assets = {
      "2.png": await makePng(8, 8, (x, y) => (x === 1 && y === 1 ? 255 : 0)),
      "10.png": await makePng(8, 8, (x, y) => (x === 2 && y === 3 ? 255 : 0)),
      "b/a.png": await makePng(8, 8, (x, y) => (x === 4 && y === 5 ? 255 : 0)),
      "b/Z.png": await makePng(8, 8, (x, y) => (x === 6 && y === 7 ? 255 : 0)),
    };

    const runA = await openAtlasProject(
      "det-a",
      { plugins: [{ use: "@takten/build/atlas", config: { opaqueBounds: true } }] },
      assets,
    );
    const runB = await openAtlasProject(
      "det-b",
      { plugins: [{ use: "@takten/build/atlas", config: { opaqueBounds: true } }] },
      Object.fromEntries(Object.entries(assets).reverse()),
    );

    await runA.build.ensureTypes();
    await runB.build.ensureTypes();
    const tsA = await Bun.file(join(runA.root, ".takten/atlas.ts")).text();
    const tsB = await Bun.file(join(runB.root, ".takten/atlas.ts")).text();
    expect(tsA).toBe(tsB);

    // Pure ASCII lexicographical order: "10.png" < "2.png" < "b/Z.png" < "b/a.png"
    const modA = (await import(join(runA.root, ".takten/atlas.ts"))) as {
      readonly opaqueBoundsManifest: { readonly order: readonly string[] };
    };
    expect(modA.opaqueBoundsManifest.order).toEqual(["10.png", "2.png", "b/Z.png", "b/a.png"]);
    expect(tsA.indexOf('"10.png"')).toBeLessThan(tsA.indexOf('"2.png"'));
    expect(tsA.indexOf('"b/Z.png"')).toBeLessThan(tsA.indexOf('"b/a.png"'));

    // Incremental asset content update refreshes `.takten/atlas.ts` without rewriting unrelated files.
    await Bun.write(
      join(runA.project.assetsDir, "2.png"),
      await makePng(8, 8, (x, y) => (x === 7 && y === 0 ? 255 : 0)),
    );
    const targets = runA.build.typeTargetsFor({
      paths: new Set(["assets/2.png"]),
      fileChanges: [{ file: "assets/2.png", kind: "changed" }],
      assetsFolder: "assets/",
      isDocument: (p) => p.endsWith(".scene") || p.endsWith(".prefab"),
    });
    expect(targets.has("modules")).toBe(true);
    const changes = await runA.build.ensureTypes(undefined, targets);
    expect(changes).toContainEqual({ file: ".takten/atlas.ts", kind: "changed" });
    const updatedTs = await Bun.file(join(runA.root, ".takten/atlas.ts")).text();
    expect(updatedTs).toContain('"2.png": {\n      "x": 7,\n      "y": 0');
  });

  test("generated .takten/atlas.ts passes strict game tsc (ES2022, types: []) and release bundles pass web & wechat checks without leaking @takten/atlas", async () => {
    const consumerSource = `import { createApp } from "@takten/core";
import {
  findOpaqueBounds,
  findOpaqueBoundsRect,
  getOpaqueBounds,
  opaqueBounds,
  type AtlasOpaqueBoundsKey,
  type OpaqueBounds,
} from "@project/atlas";
import { Effect } from "effect";

const validKey: AtlasOpaqueBoundsKey = "padded.png";
// @ts-expect-error unknown sprite key must be rejected by AtlasOpaqueBoundsKey
const invalidKey: AtlasOpaqueBoundsKey = "not-in-atlas.png";
void invalidKey;

export const inputs = [];
export const configure = (options: unknown) => {
  const rect: OpaqueBounds | null | undefined = findOpaqueBoundsRect(validKey);
  const emptyRect = findOpaqueBoundsRect("empty.png");
  const fullEmpty = getOpaqueBounds("empty.png", "player");
  const missing = findOpaqueBounds("not-in-atlas.png");
  if (
    !rect ||
    rect.x !== 12 ||
    rect.y !== 8 ||
    rect.width !== 10 ||
    rect.height !== 14 ||
    emptyRect !== null ||
    !fullEmpty.empty ||
    missing !== undefined ||
    opaqueBounds.keys().length !== 3 ||
    findOpaqueBoundsRect("extra/coin.png") !== null
  ) {
    throw new Error("opaqueBounds runtime contract mismatch");
  }
  return Effect.succeed(createApp(options as never));
};
`;

    const ctx = await openAtlasProject(
      "game-consumer",
      {
        subpackages: { extra: ["extra/*"] },
        targets: { wechat: { appid: "wx1122334455667788" } },
        plugins: [
          {
            use: "@takten/build/atlas",
            config: {
              opaqueBounds: { alphaThreshold: 10 },
              groups: {
                main: { include: ["*.png"] },
                extra: { include: ["extra/**"], opaqueBounds: { alphaThreshold: 40 } },
              },
            },
          },
          {
            use: "@takten/build/overrides",
            config: {
              wechat: { dir: "assets-wechat" },
            },
          },
        ],
      },
      {
        "padded.png": await makePng(32, 32, (x, y) =>
          x >= 12 && x < 22 && y >= 8 && y < 22 ? 255 : 0,
        ),
        "empty.png": await makePng(16, 16, () => 0),
        "extra/coin.png": await makePng(16, 16, (x, y) =>
          x >= 4 && x < 8 && y >= 4 && y < 8 ? 30 : 0,
        ),
      },
      {
        "src/main.ts": consumerSource,
        "assets-wechat/padded.png": await makePng(32, 32, (x, y) =>
          x >= 2 && x < 6 && y >= 2 && y < 6 ? 255 : 0,
        ),
      },
    );

    await ctx.build.ensureTypes();

    // Remove the `@ts-expect-error` expectation mismatch? No, tsc itself verifies `@ts-expect-error` fails if not an error!
    const tscProc = Bun.spawnSync(
      [TSC_BIN, "--noEmit", "-p", join(ctx.root, ".takten/tsconfig.game.json")],
      { cwd: ctx.root, stdout: "pipe", stderr: "pipe" },
    );
    const tscOutput = tscProc.stdout.toString("utf8") + tscProc.stderr.toString("utf8");
    expect(tscProc.exitCode, tscOutput).toBe(0);

    // Web build executes `configure()` (which validates `padded.png` and `empty.png` bounds at runtime!)
    // and passes all leak/bundle checks. Note: `extra/coin.png` has alpha 30 <= 40 so it is empty in `extra` group.
    const webStaged = await ctx.build.stage("web", join(temp, "consumer-web-out"));
    expect(webStaged.problems).toEqual([]);
    expect(webStaged.modules.some((m) => m.includes("/packages/atlas/"))).toBe(false);

    // WeChat build picks up `assets-wechat/padded.png` override bounds and passes mini-game compliance checks.
    const wechatMain = consumerSource.replace(
      "rect.x !== 12 ||\n    rect.y !== 8 ||\n    rect.width !== 10 ||\n    rect.height !== 14",
      "rect.x !== 2 ||\n    rect.y !== 2 ||\n    rect.width !== 4 ||\n    rect.height !== 4",
    );
    await Bun.write(join(ctx.root, "src/main.ts"), wechatMain);
    const wechatStaged = await ctx.build.stage("wechat", join(temp, "consumer-wechat-out"));
    expect(wechatStaged.problems).toEqual([]);

    // Douyin build also passes all mini-game compliance checks (`ES2018`, no `eval`/tools/atlas).
    await Bun.write(join(ctx.root, "src/main.ts"), consumerSource);
    const douyinStaged = await ctx.build.stage("douyin", join(temp, "consumer-douyin-out"));
    expect(douyinStaged.problems).toEqual([]);
  });

  test("parseOpaqueBoundsManifest and createOpaqueBoundsClient reject malformed manifests and round-trip the published manifest", async () => {
    const validEntry = {
      x: 1,
      y: 2,
      width: 3,
      height: 4,
      sourceWidth: 8,
      sourceHeight: 8,
      empty: false,
    };
    const validEmpty = {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 8,
      sourceHeight: 8,
      empty: true,
    };

    // Round-trip the real manifest produced by `atlasPlugin`.
    const ctx = await openAtlasProject(
      "roundtrip-parser",
      { plugins: [{ use: "@takten/build/atlas", config: { opaqueBounds: true } }] },
      {
        "b.png": await makePng(8, 8, (x, y) => (x === 3 && y === 4 ? 255 : 0)),
        "a.png": await makePng(8, 8, () => 0),
      },
    );
    const published = await ctx.assets.publish(ctx.project, "web", join(temp, "roundtrip-pub"), {
      hashNames: false,
    });
    const parsed = parseOpaqueBoundsManifest(JSON.stringify(published.opaqueBounds));
    expect(parsed.order).toEqual(["a.png", "b.png"]);
    const client = createOpaqueBoundsClient(parsed);
    expect(client.rect("a.png")).toBeNull();
    expect(client.rect("b.png")).toEqual({
      x: 3,
      y: 4,
      width: 1,
      height: 1,
      sourceWidth: 8,
      sourceHeight: 8,
      empty: false,
    });

    // `parseOpaqueBoundsManifest` rejects invalid syntax, shapes, ordering, prototype keys, and bad entries.
    const invalidJsons: readonly (readonly [unknown, RegExp])[] = [
      [123, /string/],
      ["{bad json", /invalid JSON/],
      ["null", /plain object/],
      ["[]", /plain object/],
      ["{}", /order/],
      [JSON.stringify({ order: "a.png", entries: {} }), /order/],
      [JSON.stringify({ order: [""], entries: { "": validEntry } }), /non-empty string/],
      [
        JSON.stringify({
          order: ["a.png", "a.png"],
          entries: { "a.png": validEntry },
        }),
        /ascending|duplicate/,
      ],
      [
        JSON.stringify({
          order: ["b.png", "a.png"],
          entries: { "a.png": validEntry, "b.png": validEntry },
        }),
        /ascending|order/,
      ],
      [JSON.stringify({ order: [], entries: null }), /entries/],
      [JSON.stringify({ order: [], entries: [] }), /entries/],
      [JSON.stringify({ order: ["toString"], entries: {} }), /missing entry "toString"/],
      [JSON.stringify({ order: ["constructor"], entries: {} }), /missing entry "constructor"/],
      [
        JSON.stringify({ order: [], entries: { "extra.png": validEntry } }),
        /extra.*extra\.png|does not match/,
      ],
      [JSON.stringify({ order: ["a.png"], entries: { "a.png": null } }), /a\.png/],
      [
        JSON.stringify({
          order: ["a.png"],
          entries: { "a.png": { ...validEntry, x: -1 } },
        }),
        /a\.png.*x/,
      ],
      [
        JSON.stringify({
          order: ["a.png"],
          entries: { "a.png": { ...validEntry, width: 1.5 } },
        }),
        /a\.png.*width/,
      ],
      [
        JSON.stringify({
          order: ["a.png"],
          entries: { "a.png": { ...validEntry, width: 8 } },
        }),
        /a\.png.*exceed/,
      ],
      [
        JSON.stringify({
          order: ["a.png"],
          entries: { "a.png": { ...validEmpty, x: 1 } },
        }),
        /a\.png.*empty/,
      ],
      [
        JSON.stringify({
          order: ["a.png"],
          entries: { "a.png": { ...validEmpty, width: 1 } },
        }),
        /a\.png.*empty/,
      ],
      [
        JSON.stringify({
          order: ["a.png"],
          entries: { "a.png": { ...validEmpty, sourceWidth: 0 } },
        }),
        /a\.png.*sourceWidth/,
      ],
    ];
    for (const [badInput, pattern] of invalidJsons) {
      expect(() => parseOpaqueBoundsManifest(badInput as string)).toThrow(pattern);
    }

    // `createOpaqueBoundsClient` validates eagerly at construction time too.
    expect(() => createOpaqueBoundsClient(null as never)).toThrow(/plain object/);
    expect(() => createOpaqueBoundsClient([] as never)).toThrow(/plain object/);
    expect(() => createOpaqueBoundsClient({} as never)).toThrow(/order/);
    expect(() =>
      createOpaqueBoundsClient({
        order: ["a.png"],
        entries: { "a.png": null as never },
      }),
    ).toThrow(/a\.png/);
    expect(() =>
      createOpaqueBoundsClient({
        order: ["a.png"],
        entries: { "a.png": { ...validEntry, y: Number.NaN } },
      }),
    ).toThrow(/a\.png.*y/);
    expect(() =>
      createOpaqueBoundsClient({
        order: ["a.png"],
        entries: { "a.png": { ...validEntry, y: 7, height: 2 } },
      }),
    ).toThrow(/a\.png.*exceed/);
  });

  test("rejects out-of-range or non-integer alphaThreshold values in takten.json plugin config", async () => {
    for (const badThreshold of [-1, 256, 1.5]) {
      await expect(
        openAtlasProject(
          `bad-threshold-top-${String(badThreshold)}`,
          {
            plugins: [
              {
                use: "@takten/build/atlas",
                config: { opaqueBounds: { alphaThreshold: badThreshold } },
              },
            ],
          },
          {},
        ),
      ).rejects.toThrow(/alphaThreshold|PluginConfigError/);

      await expect(
        openAtlasProject(
          `bad-threshold-group-${String(badThreshold)}`,
          {
            plugins: [
              {
                use: "@takten/build/atlas",
                config: {
                  groups: {
                    main: {
                      include: ["**/*"],
                      opaqueBounds: { alphaThreshold: badThreshold },
                    },
                  },
                },
              },
            ],
          },
          {},
        ),
      ).rejects.toThrow(/alphaThreshold|PluginConfigError/);
    }
  });
});
