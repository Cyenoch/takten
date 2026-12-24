import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineComponent, u32 } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp, type App, type AppOptions } from "@takten/core";
import type { I18nDef } from "@takten/i18n";
import { headlessPlatform } from "@takten/platform/headless";
import { Saves, savesPlugin } from "@takten/save";
import { buildScene, ComponentRegistry, parseDocument } from "@takten/scene";
import { transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Tables, buildMainTableSnapshot, defineMainTable, tablesPlugin } from "@takten/tables";
import { createHostEffect } from "@takten/tools-host";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { BuildServiceKey, buildTools } from "./index";
import { createGameApp, type GameModule } from "./runtime/createGameApp";
import { createTestGame, type BuildTarget } from "./testing";

setDefaultTimeout(60_000);

const temp = await mkdtemp(join(tmpdir(), "engine-testing-target-"));
await symlink(resolve(import.meta.dir, "../node_modules"), join(temp, "node_modules"));
afterAll(() => rm(temp, { recursive: true, force: true }));

const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
import { authoring as text } from "@takten/text/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, text);
`;

const MESSAGES_MODULE = `import { defineI18n } from "@takten/i18n";
import {
  localePaths,
  localeSubpackages,
  sourceCatalog,
  type MessageParamsMap,
} from "@project/messages";

export const Texts = defineI18n<MessageParamsMap>()({
  source: "zh-CN",
  catalog: sourceCatalog,
  locales: localePaths,
  subpackages: localeSubpackages,
});
`;

const MAIN_TS = `import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { i18nPlugin } from "@takten/i18n";
import { Platform } from "@takten/platform";
import { Effect } from "effect";
import { Texts } from "./messages";

export { Texts };
export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp(options).use(assetsPlugin).use(i18nPlugin(Texts, { files: platform }));
  });
`;

async function createOverlayProject(
  name: string,
  extraI18n: Record<string, unknown> = {},
  extraFiles: Readonly<Record<string, string>> = {},
): Promise<string> {
  const root = join(temp, name);
  const files: Record<string, string> = {
    "takten.json": JSON.stringify({
      name,
      i18n: {
        dir: "locales",
        source: "zh-CN",
        locales: ["en"],
        module: "src/messages.ts",
        targetOverlays: {
          wechat: {
            "zh-CN": "locales/zh-CN.wechat.messages",
            en: "locales/en.wechat.messages",
          },
        },
        ...extraI18n,
      },
    }),
    "src/main.ts": MAIN_TS,
    "src/messages.ts": MESSAGES_MODULE,
    "src/authoring.ts": AUTHORING,
    "locales/zh-CN.messages": JSON.stringify({
      "currency.bone": "骨头",
      "settlement.reward": "获得 {count, number} 根骨头",
      "ui.keep": "保留基础文案",
    }),
    "locales/zh-CN.wechat.messages": JSON.stringify({
      "currency.bone": "蓝晶",
      "settlement.reward": "获得 {count, number} 枚蓝晶",
    }),
    "locales/en.messages": JSON.stringify({
      "currency.bone": "Bone",
      "settlement.reward": "Earned {count, number} bones",
      "ui.keep": "Keep base copy",
    }),
    "locales/en.wechat.messages": JSON.stringify({
      "currency.bone": "Crystal",
      "settlement.reward": "Earned {count, number} crystals",
    }),
    "scenes/main.scene": JSON.stringify({ entities: {} }),
    ...extraFiles,
  };
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(join(root, path), text);
  }
  const scope = Scope.makeUnsafe();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(root);
        const build = yield* host.service(BuildServiceKey);
        yield* build.generate();
      }).pipe(Scope.provide(scope)),
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
  await Bun.write(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: "./.takten/tsconfig.json" }),
  );
  return root;
}

test("createTestGame applies target i18n overlays in memory without modifying disk .takten/messages.ts", async () => {
  const root = await createOverlayProject("wechat-overlay");
  const messagesPath = join(root, ".takten/messages.ts");
  const diskBefore = await Bun.file(messagesPath).bytes();
  const rootEntriesBefore = readdirSync(root).sort();
  const engineEntriesBefore = readdirSync(join(root, ".takten")).sort();

  interface OverlayMessageParams {
    readonly "currency.bone": never;
    readonly "settlement.reward": { readonly count: number };
    readonly "ui.keep": never;
  }

  // 1. Default createTestGame(dir) returns base locales/zh-CN.messages and locales/en.messages copy.
  const baseGame = await createTestGame(root, { record: false });
  const { Texts } = (await import(join(root, "src/messages.ts"))) as {
    readonly Texts: I18nDef<OverlayMessageParams, "zh-CN", "en">;
  };
  try {
    const baseI18n = baseGame.app.get(Texts);
    expect(baseI18n.t("currency.bone")).toBe("骨头");
    expect(baseI18n.t("settlement.reward", { count: 3 })).toBe("获得 3 根骨头");
    expect(baseI18n.t("ui.keep")).toBe("保留基础文案");

    await baseI18n.setLocale("en");
    expect(baseI18n.t("currency.bone")).toBe("Bone");
    expect(baseI18n.t("ui.keep")).toBe("Keep base copy");
  } finally {
    await baseGame.close();
  }

  // 2. createTestGame(dir, { target: "wechat" }) applies zh-CN.wechat.messages & en.wechat.messages while keeping uncovered keys.
  const wechatGame = await createTestGame(root, { target: "wechat", record: false });
  try {
    const wechatI18n = wechatGame.app.get(Texts);
    expect(wechatI18n.t("currency.bone")).toBe("蓝晶");
    expect(wechatI18n.t("settlement.reward", { count: 5 })).toBe("获得 5 枚蓝晶");
    expect(wechatI18n.t("ui.keep")).toBe("保留基础文案");

    await wechatI18n.setLocale("en");
    expect(wechatI18n.t("currency.bone")).toBe("Crystal");
    expect(wechatI18n.t("settlement.reward", { count: 5 })).toBe("Earned 5 crystals");
    expect(wechatI18n.t("ui.keep")).toBe("Keep base copy");
  } finally {
    await wechatGame.close();
  }

  // 3. Disk .takten/messages.ts bytes are untouched and no temp artifacts remain; subsequent default run still sees base copy.
  const diskAfter = await Bun.file(messagesPath).bytes();
  expect(diskAfter).toEqual(diskBefore);
  expect(new TextDecoder().decode(diskAfter)).not.toContain("蓝晶");
  expect(readdirSync(root).sort()).toEqual(rootEntriesBefore);
  expect(readdirSync(join(root, ".takten")).sort()).toEqual(engineEntriesBefore);

  const followUpBase = await createTestGame(root, { record: false });
  try {
    expect(followUpBase.app.get(Texts).t("currency.bone")).toBe("骨头");
  } finally {
    await followUpBase.close();
  }

  // Valid target without targetOverlays.web falls back cleanly to base copy.
  const webGame = await createTestGame(root, { target: "web", record: false });
  try {
    expect(webGame.app.get(Texts).t("currency.bone")).toBe("骨头");
  } finally {
    await webGame.close();
  }
});

test("createTestGame rejects invalid target and missing target overlay explicitly at boundary", async () => {
  const root = join(temp, "missing-dir-not-opened");
  for (const invalid of ["invalid", "dev", "server", "../wechat", ""] as const) {
    await expect(
      createTestGame(root, { target: invalid as unknown as BuildTarget }),
    ).rejects.toThrow(/invalid target/i);
  }

  const brokenOverlayRoot = await createOverlayProject("broken-overlay", {
    targetOverlays: {
      wechat: {
        "zh-CN": "locales/missing.wechat.messages",
      },
    },
  });
  await expect(createTestGame(brokenOverlayRoot, { target: "wechat" })).rejects.toThrow(
    /missing\.wechat\.messages/,
  );
});

test("createTestGame isolates concurrent calls with different targets on the same project without touching disk", async () => {
  const root = await createOverlayProject("concurrent-overlay");
  const messagesPath = join(root, ".takten/messages.ts");
  const diskBefore = await Bun.file(messagesPath).bytes();

  interface OverlayMessageParams {
    readonly "currency.bone": never;
    readonly "settlement.reward": { readonly count: number };
    readonly "ui.keep": never;
  }

  const [wechatGame, baseGame] = await Promise.all([
    createTestGame(root, { target: "wechat", record: false }),
    createTestGame(root, { record: false }),
  ]);
  try {
    // Each project resolves its own generated imports once createTestGame opens it.
    const { Texts } = (await import(join(root, "src/messages.ts"))) as {
      readonly Texts: I18nDef<OverlayMessageParams, "zh-CN", "en">;
    };
    const wechatI18n = wechatGame.app.get(Texts);
    const baseI18n = baseGame.app.get(Texts);

    expect(wechatI18n.t("currency.bone")).toBe("蓝晶");
    expect(baseI18n.t("currency.bone")).toBe("骨头");

    await Promise.all([wechatI18n.setLocale("en"), baseI18n.setLocale("en")]);
    expect(wechatI18n.t("currency.bone")).toBe("Crystal");
    expect(baseI18n.t("currency.bone")).toBe("Bone");
  } finally {
    await wechatGame.close();
    await baseGame.close();
  }

  expect(await Bun.file(messagesPath).bytes()).toEqual(diskBefore);
});

test("createTestGame subprocess exits cleanly with code 0 after await game.close() without process.exit", async () => {
  const root = await createOverlayProject("clean-exit-subprocess");
  const brokenOverlayRoot = await createOverlayProject("clean-exit-failed-init", {
    targetOverlays: {
      wechat: {
        "zh-CN": "locales/missing.wechat.messages",
      },
    },
  });
  const testingModule = join(import.meta.dir, "testing.ts");
  // The script says when it has closed its games. From then on the process has to end on its own: how long the
  // games took to open, on a machine that may be busy, is not what is asked here.
  const CLOSED = "closed\n";
  const runSubprocess = async (script: string) => {
    const proc = Bun.spawn(
      [process.execPath, "-e", `${script}\nprocess.stdout.write(${JSON.stringify(CLOSED)});`],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hung = false;
    const readStdout = async () => {
      let text = "";
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) {
        text += decoder.decode(chunk, { stream: true });
        if (timer === undefined && text.endsWith(CLOSED)) {
          timer = setTimeout(() => {
            hung = true;
            proc.kill("SIGKILL");
          }, 5_000);
        }
      }
      return text;
    };
    try {
      const result = await Promise.all([
        readStdout(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (hung) throw new Error("subprocess hung after createTestGame");
      return result;
    } finally {
      clearTimeout(timer);
    }
  };

  const successScript = `
import { createTestGame } from ${JSON.stringify(testingModule)};
const game = await createTestGame(${JSON.stringify(root)}, { record: false });
game.step(1);
await game.close();
await game.close();
// Second open+close cycle verifies cached TestProject re-acquires and still exits cleanly.
const second = await createTestGame(${JSON.stringify(root)}, { record: false });
second.step(1);
await second.close();
`;
  const [stdout, stderr, exitCode] = await runSubprocess(successScript);
  expect(stderr).toBe("");
  expect(stdout).toBe(CLOSED);
  expect(exitCode).toBe(0);

  const failedInitScript = `
import { createTestGame } from ${JSON.stringify(testingModule)};
let failed = false;
try {
  await createTestGame(${JSON.stringify(brokenOverlayRoot)}, { target: "wechat" });
} catch (err) {
  failed = /missing\\.wechat\\.messages/.test(String(err));
}
if (!failed) throw new Error("expected mid-init failure");
`;
  const [failOut, failErr, failCode] = await runSubprocess(failedInitScript);
  expect(failErr).toBe("");
  expect(failOut).toBe(CLOSED);
  expect(failCode).toBe(0);
});

test("refreshes pre-imported documents in-place on first run by default, and fails only in frozen mode when stale", async () => {
  const root = await createOverlayProject("stale-documents");
  const testingModule = join(import.meta.dir, "testing.ts");
  const documentsModule = join(root, ".takten", "documents.ts");
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: { lamp: {} } }));

  // Like a test file that imports @project/documents before it starts the game
  const refreshScript = `
import { documents } from ${JSON.stringify(documentsModule)};
import { createTestGame } from ${JSON.stringify(testingModule)};
for (let i = 0; i < 2; i++) {
  const game = await createTestGame(${JSON.stringify(root)}, { record: false });
  const sceneDoc = documents["scenes/main.scene"] as { entities?: readonly { id: string }[] } | undefined;
  const hasLamp = sceneDoc?.entities?.some((e) => e.id === "lamp") ?? false;
  await game.close();
  console.log(hasLamp ? "played-fresh" : "played-stale");
}
`;
  const runScript = async (script: string, env?: Record<string, string>) => {
    const proc = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect([exitCode, stderr]).toEqual([0, ""]);
    return stdout.trim().split("\n");
  };

  // Default mode succeeds immediately on the first run and refreshes the pre-imported documents export in-place.
  expect(await runScript(refreshScript)).toEqual(["played-fresh", "played-fresh"]);

  // Fresh state passes cleanly in frozen mode.
  const frozenScript = `
import { documents } from ${JSON.stringify(documentsModule)};
import { createTestGame } from ${JSON.stringify(testingModule)};
try {
  const game = await createTestGame(${JSON.stringify(root)}, { record: false, frozen: true });
  await game.close();
  console.log("played");
} catch (error) {
  console.log(String(error));
}
`;
  expect(await runScript(frozenScript)).toEqual(["played"]);

  // Stale state after another scene edit fails in frozen mode with explicit rerun message, then passes on rerun.
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: { torch: {} } }));
  const staleMsg =
    "StaleDocumentsError: [test] .takten/documents.ts was regenerated after a scene or prefab change — rerun";
  expect(await runScript(frozenScript)).toEqual([staleMsg]);
  expect(await runScript(frozenScript)).toEqual(["played"]);

  // TAKTEN_FROZEN=1 enables the same strict check via environment variable.
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: { lantern: {} } }));
  const envFrozenScript = `
import { createTestGame } from ${JSON.stringify(testingModule)};
try {
  const game = await createTestGame(${JSON.stringify(root)}, { record: false });
  await game.close();
  console.log("played");
} catch (error) {
  console.log(String(error));
}
`;
  expect(await runScript(envFrozenScript, { TAKTEN_FROZEN: "1" })).toEqual([staleMsg]);
  expect(await runScript(envFrozenScript, { TAKTEN_FROZEN: "1" })).toEqual(["played"]);
});

test("plugins with requires: ['tables'] mount and resolve Tables in createGameApp, createTestGame, and configureGame/build", async () => {
  // 1. Direct createGameApp() with host tablesData, custom override, missing tablesData, and duplicate mounts.
  const Weapons = defineMainTable<"fork", { readonly id: "fork"; readonly damage: number }>({
    name: "weapons",
    schemaHash: "weapons-v1",
    ids: ["fork"],
  });
  const hostTablesData = buildMainTableSnapshot(
    { weapons: Weapons },
    { weapons: [{ id: "fork", damage: 10 }] },
  );
  const customTablesData = buildMainTableSnapshot(
    { weapons: Weapons },
    { weapons: [{ id: "fork", damage: 99 }] },
  );
  const emptyRegistry = new ComponentRegistry();
  const emptyScene = buildScene("scenes/main.scene", {
    documents: new Map([["scenes/main.scene", { entities: {} }]]),
    registry: emptyRegistry,
  });

  const makeGame = (
    overrideCustom = false,
  ): { readonly game: GameModule; readonly damages: number[] } => {
    const damages: number[] = [];
    const consumerPlugin = {
      name: "requires-tables-consumer",
      requires: ["tables"] as const,
      build(b: ReturnType<typeof createApp>) {
        b.layer(
          Layer.effectDiscard(
            Effect.gen(function* () {
              const tables = yield* Tables;
              damages.push(tables.get(Weapons, "fork").damage);
            }),
          ),
        );
        b.startup((app) => {
          damages.push(app.get(Tables).get(Weapons, "fork").damage);
        });
      },
    };
    return {
      damages,
      game: {
        inputs: [],
        configure: (options) =>
          Effect.sync(() => {
            const builder = createApp({ ...options }).use(consumerPlugin);
            if (overrideCustom) {
              builder.use(tablesPlugin({ mainData: customTablesData }));
            }
            return builder;
          }),
      },
    };
  };

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const defaultRun = makeGame(false);
        const { app: defaultApp } = yield* createGameApp(defaultRun.game, {
          app: {},
          documents: { "scenes/main.scene": emptyScene },
          startScene: "scenes/main.scene",
          names: emptyRegistry.nameLists,
          tablesData: hostTablesData,
        });
        expect(defaultRun.damages).toEqual([10, 10]);
        expect(defaultApp.get(Tables).get(Weapons, "fork").damage).toBe(10);

        const overrideRun = makeGame(true);
        const { app: overrideApp } = yield* createGameApp(overrideRun.game, {
          app: {},
          documents: { "scenes/main.scene": emptyScene },
          startScene: "scenes/main.scene",
          names: emptyRegistry.nameLists,
          tablesData: hostTablesData,
        });
        expect(overrideRun.damages).toEqual([99, 99]);
        expect(overrideApp.get(Tables).get(Weapons, "fork").damage).toBe(99);

        // Without tablesData, requires: ["tables"] fails explicitly unless the game mounts tablesPlugin itself.
        const missingRun = makeGame(false);
        const missingExit = yield* Effect.exit(
          createGameApp(missingRun.game, {
            app: {},
            documents: { "scenes/main.scene": emptyScene },
            startScene: "scenes/main.scene",
            names: emptyRegistry.nameLists,
          }),
        );
        expect(missingExit._tag).toBe("Failure");

        // Duplicate explicit tablesPlugin mounts still fail explicitly.
        const dupGame: GameModule = {
          inputs: [],
          configure: (options) =>
            Effect.sync(() =>
              createApp(options)
                .use(assetsPlugin)
                .use(tablesPlugin({ mainData: customTablesData }))
                .use(tablesPlugin({ mainData: customTablesData })),
            ),
        };
        const dupExit = yield* Effect.exit(
          createGameApp(dupGame, {
            app: {},
            documents: { "scenes/main.scene": emptyScene },
            startScene: "scenes/main.scene",
            names: emptyRegistry.nameLists,
            tablesData: hostTablesData,
          }),
        );
        expect(dupExit._tag).toBe("Failure");
      }),
    ).pipe(Effect.provide(headlessPlatform())),
  );

  // 2. End-to-end project with takten.json tables + configure() plugin declaring requires: ["tables"]
  //    works in BOTH configureGame/build (without runtime tablesData) AND createTestGame().
  const tablesProjectRoot = join(temp, "requires-tables-e2e");
  const projectFiles: Record<string, string> = {
    "takten.json": JSON.stringify({
      name: "requires-tables-e2e",
      tables: "src/tables.ts",
    }),
    "src/authoring.ts": AUTHORING,
    "src/tables.ts": `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const weapons = defineTable("weapons", {
  columns: {
    id: col.id(),
    damage: col.int({ min: 1 }),
  },
});
export default defineDatabase({ tables: { weapons } });
`,
    "tables/weapons.csv": "id,damage\nfork,17\n",
    "scenes/main.scene": JSON.stringify({ entities: {} }),
    "src/main.ts": `import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
import { Effect } from "effect";

export let observedDamage = 0;

const weaponsReaderPlugin: Plugin = {
  name: "weapons-reader",
  requires: ["tables"],
  build(b) {
    b.startup((app) => {
      observedDamage = app.get(Tables).get(weapons, "fork").damage;
    });
  },
};

export const inputs = [];
export const configure = (options: AppOptions) =>
  Effect.succeed(createApp({ maxEntities: 32, ...options }).use(weaponsReaderPlugin));
`,
  };
  for (const [path, text] of Object.entries(projectFiles)) {
    await Bun.write(join(tablesProjectRoot, path), text);
  }

  const hostScope = Scope.makeUnsafe();
  try {
    const staged = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(tablesProjectRoot);
        const build = yield* host.service(BuildServiceKey);
        yield* build.generate();
        return yield* build.stage("web", join(temp, "requires-tables-out"));
      }).pipe(Scope.provide(hostScope)),
    );
    expect(staged.problems).toEqual([]);
  } finally {
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
  }
  await Bun.write(
    join(tablesProjectRoot, "tsconfig.json"),
    JSON.stringify({ extends: "./.takten/tsconfig.json" }),
  );

  const testGame = await createTestGame(tablesProjectRoot, { record: false });
  const mainMod = (await import(join(tablesProjectRoot, "src/main.ts"))) as {
    readonly observedDamage: number;
  };
  try {
    expect(mainMod.observedDamage).toBe(17);
    expect(testGame.app.plugins).toContain("tables");
    expect(testGame.app.plugins).toContain("weapons-reader");
  } finally {
    await testGame.close();
  }
});

test("createGameApp resolves Text2D string assets via @takten/text/Text service instead of Assets.byPath", async () => {
  const StringLabel = defineComponent("StringLabel", { text: u32(0) });
  const registry = new ComponentRegistry({ names: { layer: ["world"] } })
    .use(transformAuthoring)
    .register(StringLabel, { fields: { text: { asset: "string" } } });
  const file = "scenes/launch.scene";
  const raw = JSON.stringify({
    entities: {
      brand: {
        Transform2D: {},
        StringLabel: { text: "xiaoshuiguai.cn" },
      },
    },
  });
  const documents = new Map([[file, parseDocument(raw, file, registry)]]);
  const builtScene = buildScene(file, { documents, registry });
  const TextKey = Context.Service<{ readonly pin: (text: string) => number }>("@takten/text/Text");

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const pinned: string[] = [];
        const gameWithText: GameModule = {
          inputs: [],
          configure: (options) =>
            Effect.sync(() =>
              createApp(options)
                .use(assetsPlugin)
                .use(transformPlugin)
                .component(StringLabel)
                .use({
                  name: "text",
                  build: (b) =>
                    void b.provide(TextKey, {
                      backend: "test",
                      capabilities: {
                        deterministic: false,
                        rollback: false,
                        presentationOnly: true,
                      },
                      layer: Layer.succeed(TextKey, { pin: (text) => 9000 + pinned.push(text) }),
                    }),
                }),
            ),
        };
        const { app, scene } = yield* createGameApp(gameWithText, {
          app: {},
          documents: { [file]: builtScene },
          startScene: file,
          names: registry.nameLists,
        });
        const brand = scene.entities.get("brand");
        expect(brand).toBeDefined();
        expect(pinned).toEqual(["xiaoshuiguai.cn"]);
        expect(app.world.getField(brand!, StringLabel, "text")).toBe(9001);

        const gameWithoutText: GameModule = {
          inputs: [],
          configure: (options) =>
            Effect.sync(() =>
              createApp(options).use(assetsPlugin).use(transformPlugin).component(StringLabel),
            ),
        };
        const missing = yield* Effect.flip(
          createGameApp(gameWithoutText, {
            app: {},
            documents: { [file]: builtScene },
            startScene: file,
            names: registry.nameLists,
          }),
        );
        expect(String(missing)).toContain('Text2D "string" asset requires textPlugin()');
      }),
    ).pipe(Effect.provide(headlessPlatform())),
  );
});

test("a game is given Saves without adding it, and whoever runs the game may give another one", async () => {
  const registry = new ComponentRegistry();
  const names = registry.nameLists;
  const scene = buildScene("scenes/main.scene", {
    documents: new Map([["scenes/main.scene", { entities: {} }]]),
    registry,
  });
  const run = (game: GameModule, defaultPlugins?: AppOptions["defaultPlugins"]) =>
    createGameApp(game, {
      app: defaultPlugins ? { defaultPlugins } : {},
      documents: { "scenes/main.scene": scene },
      startScene: "scenes/main.scene",
      names,
    });
  const forwards: GameModule = { inputs: [], configure: (o) => Effect.succeed(createApp(o)) };
  const forgets: GameModule = { inputs: [], configure: () => Effect.succeed(createApp()) };
  const sandboxed = (app: App) =>
    (app.sandbox.inspectAll()["@takten/save/Saves"] as { sandbox: boolean }).sandbox;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        for (const game of [forwards, forgets]) {
          const { app } = yield* run(game);
          expect(app.get(Saves).device.profile).toBe("device");
          expect(sandboxed(app)).toBe(false);
          expect(sandboxed((yield* run(game, [savesPlugin({ sandbox: true })])).app)).toBe(true);
        }
      }),
    ).pipe(Effect.provide(headlessPlatform())),
  );
});

test("two test games resolve the same generated import against their own layouts", async () => {
  const open = async (name: string) => {
    const root = join(temp, name);
    await Bun.write(join(root, "takten.json"), JSON.stringify({ name }));
    await Bun.write(join(root, "src/authoring.ts"), AUTHORING);
    await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: { [name]: {} } }));
    const entry = join(root, "src/main.ts");
    await Bun.write(
      entry,
      `
import { createApp } from "@takten/core";
import { documents } from "@project/documents";
import { Effect } from "effect";
export const spawn = documents["scenes/main.scene"].entities[0].id;
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));`,
    );
    const game = await createTestGame(root, { record: false });
    try {
      return (await import(entry)).spawn;
    } finally {
      await game.close();
    }
  };
  expect(await Promise.all([open("north"), open("south")])).toEqual(["north", "south"]);
});
