import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EditSession, findDataKind, parseData } from "@takten/commands";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import { createHostEffect, ProblemError, problemSchema } from "@takten/tools-host";
import { Effect, Exit, Schema, Scope } from "effect";

import { AssetsServiceKey, looseAssets } from "./assets";
import { loadAuthoring } from "./authoring";
import { BuildServiceKey, formatOwnedReasonEn } from "./build";
import { bundleCode } from "./bundle";
import { hashCode } from "./codeHash";
import { buildDevPage } from "./devPage";
import { runHeadless } from "./headless";
import { compileProjectI18n, createMessagesDataKind } from "./i18n";
import { buildTools } from "./index";
import { compileProjectTables, createTableDataKinds, loadTablesDatabase } from "./tables";
import { createTestGame } from "./testing";

setDefaultTimeout(60_000);

const temp = await mkdtemp(join(tmpdir(), "engine-i18n-tables-test-"));
const scopes: Scope.Closeable[] = [];
// The tools of a project watch it: they end with its test.
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
import { authoring as text } from "@takten/text/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, text);
`;

const TABLES_SCHEMA = `import { col, defineDatabase, defineTable } from "@takten/tables/schema";

const weapons = defineTable("weapons", {
  columns: {
    id: col.id(),
    nameKey: col.message(),
    damage: col.int({ min: 1 }),
    note: col.devNote(),
  },
});

const enemies = defineTable("enemies", {
  columns: {
    id: col.id(),
    weaponId: col.ref(() => weapons),
    hp: col.int({ min: 1 }),
  },
});

export default defineDatabase({ tables: { weapons, enemies } });
`;

const BASE_MAIN = `import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { i18nPlugin } from "@takten/i18n";
import { Platform } from "@takten/platform";
import { Effect } from "effect";
import { Texts } from "./messages";
import { weapons } from "@project/tables";

export { Texts, weapons };
export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp(options).use(assetsPlugin).use(i18nPlugin(Texts, { files: platform }));
  });
`;

const MESSAGES_MODULE = `import { defineI18n } from "@takten/i18n";
import {
  localePaths,
  localeSubpackages,
  sourceCatalog,
  type MessageParamsMap,
} from "@project/messages";

export const Texts = defineI18n<MessageParamsMap>()({
  source: "en",
  catalog: sourceCatalog,
  locales: localePaths,
  subpackages: localeSubpackages,
});
`;

async function makeProject(
  name: string,
  extraEngine: Record<string, unknown> = {},
  extraFiles: Readonly<Record<string, string>> = {},
) {
  const root = join(temp, name);
  const files: Record<string, string> = {
    "takten.json": JSON.stringify({
      name,
      i18n: {
        dir: "locales",
        source: "en",
        locales: ["zh-CN"],
        module: "src/messages.ts",
      },
      tables: "src/tables.ts",
      ...extraEngine,
    }),
    "tsconfig.json": JSON.stringify({ extends: "./.takten/tsconfig.json" }),
    "src/main.ts": BASE_MAIN,
    "src/messages.ts": MESSAGES_MODULE,
    "src/tables.ts": TABLES_SCHEMA,
    "src/authoring.ts": AUTHORING,
    "locales/en.messages": JSON.stringify({
      "weapon.fork.name": "Fork",
      "weapon.spoon.name": "Spoon",
    }),
    "locales/zh-CN.messages": JSON.stringify({
      "weapon.fork.name": "餐叉",
      "weapon.spoon.name": "汤勺",
    }),
    "tables/weapons.csv":
      "id,nameKey,damage,note\nfork,weapon.fork.name,10,Starter fork\nspoon,weapon.spoon.name,8,Starter spoon\n",
    "tables/enemies.csv": "id,weaponId,hp\nslime,fork,25\n",
    "scenes/main.scene": JSON.stringify({ entities: {} }),
    ...extraFiles,
  };
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(join(root, path), text);
  }
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const { host, project, assets, build } = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const opened = yield* created.project.open(root);
      const assetsService = yield* created.service(AssetsServiceKey);
      const buildService = yield* created.service(BuildServiceKey);
      return { host: created, project: opened, assets: assetsService, build: buildService };
    }).pipe(Scope.provide(scope)),
  );
  return { host, project, assets, build, scope, root };
}

describe("i18n & tables build pipeline", () => {
  test("cold-start two-batch generation creates .takten modules, locks managed files, and runs Batch-2 modules after Batch-1", async () => {
    const { build, scope, root } = await makeProject("cold-start");
    const observedBatch1OnDisk: boolean[] = [];
    await Effect.runPromise(
      build
        .module("derived", {
          inputs: ["locales", "tables"],
          async source(project) {
            observedBatch1OnDisk.push(
              existsSync(join(project.root, ".takten/messages.ts")) &&
                existsSync(join(project.root, ".takten/tables.ts")) &&
                existsSync(join(project.root, ".takten/tables.data.ts")),
            );
            return `export const ok = true;\n`;
          },
        })
        .pipe(Scope.provide(scope)),
    );

    await Effect.runPromise(build.generate());

    expect(observedBatch1OnDisk).toEqual([true]);
    expect(existsSync(join(root, ".takten/messages.ts"))).toBe(true);
    expect(existsSync(join(root, ".takten/tables.ts"))).toBe(true);
    expect(existsSync(join(root, ".takten/tables.data.ts"))).toBe(true);
    expect(existsSync(join(root, ".takten/derived.ts"))).toBe(true);

    // Managed files are owned by BuildService (cannot be renamed arbitrarily).
    expect(build.ownerInfo("locales/en.messages")).toEqual({
      kind: "i18n",
      configFile: "takten.json",
    });
    expect(build.ownerInfo("tables/weapons.csv")).toEqual({
      kind: "tables",
      schemaFile: "src/tables.ts",
    });
    expect(build.ownerInfo("scenes/main.scene")).toBeUndefined();
    expect(build.ownerOf("locales/en.messages")).toBe(
      formatOwnedReasonEn({ kind: "i18n", configFile: "takten.json" }),
    );
    expect(build.ownerOf("locales/zh-CN.messages")).toBeDefined();
    expect(build.ownerOf("tables/weapons.csv")).toBe(
      formatOwnedReasonEn({ kind: "tables", schemaFile: "src/tables.ts" }),
    );
    expect(build.ownerOf("tables/enemies.csv")).toBeDefined();
    expect(build.ownerOf("scenes/main.scene")).toBeUndefined();
  });

  test("ownerInfo uses configured tables.schema path instead of hardcoding src/tables.ts and normalizes custom strings", async () => {
    const customSchema = "src/schema/balance.ts";
    const { build, project, scope } = await makeProject(
      "custom-schema-owner",
      { tables: { dir: "balance/csv", schema: customSchema } },
      {
        [customSchema]: TABLES_SCHEMA,
        "balance/csv/weapons.csv": "id,nameKey,damage,note\nfork,weapon.fork.name,10,ok\n",
      },
    );
    await Effect.runPromise(
      build
        .owned("custom-rule", (file) =>
          file === "assets/locked.png" ? "locked by test" : undefined,
        )
        .pipe(Scope.provide(scope)),
    );

    expect(await Effect.runPromise(build.ownerInfoEffect("balance/csv/weapons.csv"))).toEqual({
      kind: "tables",
      schemaFile: customSchema,
    });
    expect(build.ownerInfo("balance/csv/weapons.csv", project)).toEqual({
      kind: "tables",
      schemaFile: customSchema,
    });
    expect(build.ownerOf("balance/csv/weapons.csv")).toBe(
      `managed by tables in takten.json; edit ${customSchema} to rename`,
    );
    expect(build.ownerInfo("assets/locked.png")).toEqual({
      kind: "custom",
      message: "locked by test",
    });
    expect(build.ownerOf("assets/locked.png")).toBe("locked by test");
  });

  test("subpackage tables and locales publish with forced content hash and zero raw CSV/messages leakage", async () => {
    const { project, assets, build, root } = await makeProject("subpkg-publish", {
      subpackages: {
        data: { tables: ["enemies"] },
        "i18n-zh": { locales: ["zh-CN"] },
      },
    });

    const report = await Effect.runPromise(build.run("web"));
    const tableFile = report.files.find((f) => f.asset === "@table/enemies.json");
    const localeFile = report.files.find((f) => f.asset === "@locale/zh-CN.json");
    expect(tableFile).toBeDefined();
    expect(localeFile).toBeDefined();
    expect(tableFile!.path.startsWith("subpackages/data/")).toBe(true);
    expect(localeFile!.path.startsWith("subpackages/i18n-zh/")).toBe(true);
    // Forced hash: filename contains a content hash segment before .json.
    expect(tableFile!.path).toMatch(/enemies\.[0-9a-f]{8}\.json$/);
    expect(localeFile!.path).toMatch(/zh-CN\.[0-9a-f]{8}\.json$/);

    // Main-package table `weapons` is NOT published as a loose asset.
    expect(report.files.find((f) => f.asset === "@table/weapons.json")).toBeUndefined();
    // No raw CSV or raw .messages files leak into dist/.
    expect(report.files.some((f) => f.path.endsWith(".csv"))).toBe(false);
    expect(report.files.some((f) => f.path.includes(".messages"))).toBe(false);

    // Loose assets & AssetsService.read expose virtual @table/* and @locale/* paths consistently.
    const loose = looseAssets(project, (p) => p);
    expect(Object.hasOwn(loose.files, "@table/enemies.json")).toBe(true);
    expect(Object.hasOwn(loose.files, "@locale/zh-CN.json")).toBe(true);
    expect(Object.hasOwn(loose.files, "@table/weapons.json")).toBe(false);
    expect(loose.subpackages?.["@table/enemies.json"]).toBe("data");
    expect(loose.subpackages?.["@locale/zh-CN.json"]).toBe("i18n-zh");
    // Release build never pollutes dev AssetsService; dev generate() populates it for AssetsService.read.
    expect(await assets.read(project, "@table/enemies.json")).toBeUndefined();
    await Effect.runPromise(build.generate());
    const readTable = await assets.read(project, "@table/enemies.json");
    const parsedTable = JSON.parse(await readTable!.text());
    expect(parsedTable).toMatchObject({
      v: 1,
      table: "enemies",
      rows: [{ id: "slime", weaponId: "fork", hp: 25 }],
    });
    const readLocale = await assets.read(project, "@locale/zh-CN.json");
    expect(JSON.parse(await readLocale!.text())).toEqual({
      "weapon.fork.name": "餐叉",
      "weapon.spoon.name": "汤勺",
    });

    // Verify published file bytes match.
    const distTable = await Bun.file(join(report.outDir, tableFile!.path)).json();
    expect(distTable).toEqual(parsedTable);
    // Ensure root exists cleanly.
    expect(existsSync(root)).toBe(true);
  });

  test("editing table cell or message text keeps codeHash stable while changing runContentHash; devNote changes neither", async () => {
    const { project, build, root } = await makeProject("hash-separation");
    const doc1 = await Effect.runPromise(build.generate());
    const code1 = (await hashCode(project)).hash;
    const content1 = doc1.contentHashFrom("scenes/main.scene");

    // 1. Editing devNote changes neither codeHash nor contentHash.
    await Bun.write(
      join(root, "tables/weapons.csv"),
      "id,nameKey,damage,note\nfork,weapon.fork.name,10,Updated designer comment\nspoon,weapon.spoon.name,8,Starter spoon\n",
    );
    const docNote = await Effect.runPromise(build.generate());
    const codeNote = (await hashCode(project)).hash;
    const contentNote = docNote.contentHashFrom("scenes/main.scene");
    expect(codeNote).toBe(code1);
    expect(contentNote).toBe(content1);

    // 2. Editing a numeric gameplay cell changes contentHash while keeping codeHash identical.
    await Bun.write(
      join(root, "tables/weapons.csv"),
      "id,nameKey,damage,note\nfork,weapon.fork.name,99,Updated designer comment\nspoon,weapon.spoon.name,8,Starter spoon\n",
    );
    const docCell = await Effect.runPromise(build.generate());
    const codeCell = (await hashCode(project)).hash;
    const contentCell = docCell.contentHashFrom("scenes/main.scene");
    expect(codeCell).toBe(code1);
    expect(contentCell).not.toBe(content1);

    // 3. Editing a message string changes contentHash while keeping codeHash identical.
    await Bun.write(
      join(root, "locales/en.messages"),
      JSON.stringify({
        "weapon.fork.name": "Silver Fork",
        "weapon.spoon.name": "Spoon",
      }),
    );
    const docMsg = await Effect.runPromise(build.generate());
    const codeMsg = (await hashCode(project)).hash;
    const contentMsg = docMsg.contentHashFrom("scenes/main.scene");
    expect(codeMsg).toBe(code1);
    expect(contentMsg).not.toBe(contentCell);
  });

  test("device bundle rejects importing @takten/tables/schema, @takten/i18n/compiler, src/tables.ts, or .takten/tables.data.ts", async () => {
    const cases: readonly [string, string][] = [
      [
        "import-schema",
        `import { col } from "@takten/tables/schema";\nexport const leak = col;\n` + BASE_MAIN,
      ],
      [
        "import-compiler",
        `import { parseMessage } from "@takten/i18n/compiler";\nexport const leak = parseMessage;\n` +
          BASE_MAIN,
      ],
      ["import-tables-ts", `import db from "./tables";\nexport const leak = db;\n` + BASE_MAIN],
      [
        "import-tables-data",
        `import { mainTableData } from "@project/tables.data";\nexport const leak = mainTableData;\n` +
          BASE_MAIN,
      ],
    ];

    for (const [name, mainSource] of cases) {
      const { build } = await makeProject(`gate-${name}`, {}, { "src/main.ts": mainSource });
      const { problems } = await Effect.runPromise(
        build.stage("web", await mkdtemp(join(temp, `out-${name}-`))),
      );
      const toolProblems = problems.filter((p) => p.code === "tools-code");
      expect(toolProblems.length).toBeGreaterThan(0);
    }
  });

  test("host automatically injects main-package tables into Tables service in bundled headless runs", async () => {
    const verifyMain = `import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { i18nPlugin } from "@takten/i18n";
import { Platform } from "@takten/platform";
import { Tables } from "@takten/tables";
import { Effect } from "effect";
import { Texts } from "./messages";
import { weapons } from "@project/tables";

export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp(options)
      .use(assetsPlugin)
      .use(i18nPlugin(Texts, { files: platform }))
      .use({
        name: "verify-tables",
        build(b) {
          b.startup((app) => {
            const fork = app.get(Tables).get(weapons, "fork");
            if (fork.damage !== 10 || fork.nameKey !== "weapon.fork.name") {
              throw new Error("unexpected fork row: " + JSON.stringify(fork));
            }
            if ("note" in fork) {
              throw new Error("devNote leaked into runtime row");
            }
            if (app.get(Texts).t(fork.nameKey) !== "Fork") {
              throw new Error("unexpected translated label");
            }
          });
        },
      });
  });
`;
    const { host } = await makeProject("runtime-tables", {}, { "src/main.ts": verifyMain });
    const run = await Effect.runPromise(runHeadless(host, { steps: 1 }));
    expect(run.steps).toBe(1);
  });

  test("DataKind adapters for tables and messages expose targets, references, rowOrdered, and devNote-free runtimeContent", async () => {
    const { project } = await makeProject("data-kinds");
    const db = (await loadTablesDatabase(project))!;
    const tableKinds = createTableDataKinds(db, project.config.tables!.dir);
    const weaponsKind = tableKinds.find((k) => k.matches!("tables/weapons.csv"))!;
    expect(weaponsKind.rowOrdered).toBe(true);

    const parsed = weaponsKind.parse!(
      "id,nameKey,damage,note\nfork,weapon.fork.name,10,My note\n",
      "tables/weapons.csv",
    );
    const normalized = weaponsKind.normalize(parsed, "tables/weapons.csv");
    expect(weaponsKind.definedTargets!(normalized, "tables/weapons.csv")).toEqual([
      { kind: "table", table: "weapons", key: "fork" },
    ]);
    expect(weaponsKind.references!(normalized, "tables/weapons.csv")).toEqual([
      {
        target: { kind: "message", key: "weapon.fork.name" },
        file: "tables/weapons.csv",
        path: ["fork", "nameKey"],
      },
    ]);
    expect(weaponsKind.runtimeContent!(normalized)).toEqual([
      { id: "fork", nameKey: "weapon.fork.name", damage: 10 },
    ]);
    expect(weaponsKind.serialize!(normalized)).toContain("fork,weapon.fork.name,10,My note");

    const messagesKind = createMessagesDataKind(project.config.i18n!);
    expect(messagesKind.matches!("locales/en.messages")).toBe(true);
    expect(messagesKind.matches!("locales/other.messages")).toBe(false);
    const srcNorm = messagesKind.normalize({ b: "B", a: "A" }, "locales/en.messages");
    expect(messagesKind.definedTargets!(srcNorm, "locales/en.messages")).toEqual([
      { kind: "message", key: "a" },
      { kind: "message", key: "b" },
    ]);
    // Empty translation entries are omitted (fallback to source), while empty source entries fail.
    expect(messagesKind.normalize({ a: "", b: "译" }, "locales/zh-CN.messages")).toEqual({
      b: "译",
    });
    expect(() => messagesKind.normalize({ a: "" }, "locales/en.messages")).toThrow();
    // Non-source catalogs declare references for every key; source catalog declares none.
    expect(messagesKind.references!(srcNorm, "locales/en.messages")).toEqual([]);
    expect(messagesKind.references!({ a: "甲", b: "乙" }, "locales/zh-CN.messages")).toEqual([
      { target: { kind: "message", key: "a" }, file: "locales/zh-CN.messages", path: ["a"] },
      { target: { kind: "message", key: "b" }, file: "locales/zh-CN.messages", path: ["b"] },
    ]);
  });

  test("loadAuthoring auto-merges derived table & message DataKinds and EditSession blocks deleting a referenced source key", async () => {
    const { project } = await makeProject("authoring-derived");
    const authoring = await loadAuthoring(project);

    const weaponsKind = findDataKind(authoring.dataKinds, "tables/weapons.csv");
    const messagesKind = findDataKind(authoring.dataKinds, "locales/en.messages");
    expect(weaponsKind).toBeDefined();
    expect(messagesKind).toBeDefined();

    // Open an EditSession directly from loadAuthoring (same path CLI/MCP uses) with CSV + messages loaded.
    const weaponsRaw = await Bun.file(join(project.root, "tables/weapons.csv")).text();
    const enRaw = await Bun.file(join(project.root, "locales/en.messages")).text();
    const zhRaw = await Bun.file(join(project.root, "locales/zh-CN.messages")).text();
    const session = new EditSession({
      registry: authoring.registry,
      kinds: authoring.dataKinds,
      documents: new Map(),
      data: new Map([
        [
          "tables/weapons.csv",
          weaponsKind!.normalize(
            weaponsKind!.parse!(weaponsRaw, "tables/weapons.csv"),
            "tables/weapons.csv",
          ),
        ],
        ["locales/en.messages", messagesKind!.normalize(JSON.parse(enRaw), "locales/en.messages")],
        [
          "locales/zh-CN.messages",
          messagesKind!.normalize(JSON.parse(zhRaw), "locales/zh-CN.messages"),
        ],
      ]),
      targetGuard: { checkRemovable: () => ({ ok: true }) },
    });
    // Deleting a source key still referenced by translation catalog must be rejected.
    expect(() =>
      session.run(
        "data.set",
        {
          file: "locales/en.messages",
          path: ["weapon.spoon.name"],
        },
        "user:test",
      ),
    ).toThrow(/weapon\.spoon\.name/);
  });

  test("concurrent web stage never overwrites disk .takten/messages.ts or pollutes devPage / headless builds", async () => {
    const { host, project, assets, build, root } = await makeProject(
      "concurrent-stage",
      {
        i18n: {
          dir: "locales",
          source: "en",
          locales: ["zh-CN"],
          module: "src/messages.ts",
          targetOverlays: {
            web: {
              en: "locales/web.en.messages",
              "zh-CN": "locales/web.zh-CN.messages",
            },
          },
        },
      },
      {
        "locales/web.en.messages": JSON.stringify({
          "weapon.fork.name": "Web Exclusive Fork",
        }),
        "locales/web.zh-CN.messages": JSON.stringify({
          "weapon.fork.name": "网页专属餐叉",
        }),
      },
    );

    const outDir = await mkdtemp(join(temp, "out-concurrent-"));
    // Prime dev `.takten/messages.ts` and compiled payloads on disk.
    const devBaseline = await Effect.runPromise(build.generate());
    const devMessagesOnDisk = await Bun.file(join(root, ".takten/messages.ts")).text();
    expect(devMessagesOnDisk).toContain("Fork");
    expect(devMessagesOnDisk).not.toContain("Web Exclusive Fork");
    const devBefore = JSON.parse(await (await assets.read(project, "@locale/zh-CN.json"))!.text());
    expect(devBefore["weapon.fork.name"]).toBe("餐叉");

    const [staged, devPage, headlessRun] = await Promise.all([
      Effect.runPromise(build.stage("web", outDir)),
      Effect.runPromise(buildDevPage(host, "")),
      Effect.runPromise(runHeadless(host, { steps: 1, record: true })),
    ]);
    expect(staged.problems).toEqual([]);
    const localeFile = staged.files.find((f) => f.asset === "@locale/zh-CN.json");
    expect(localeFile).toBeDefined();
    const published = await Bun.file(join(outDir, localeFile!.path)).json();
    expect(published["weapon.fork.name"]).toBe("网页专属餐叉");
    // Release bundle contains web source overlay while disk `.takten/messages.ts` remains untouched dev text.
    expect(staged.generatedModules?.get("messages")).toContain("Web Exclusive Fork");
    expect(await Bun.file(join(root, ".takten/messages.ts")).text()).toBe(devMessagesOnDisk);

    // Neither devPage scripts nor headless recording were polluted by the concurrent web overlay.
    const devScripts = await Promise.all(
      [...devPage.code.entries()]
        .filter(([name]) => name.endsWith(".js"))
        .map(([, blob]) => blob.text()),
    );
    expect(devScripts.join("\n")).not.toContain("Web Exclusive Fork");
    expect(headlessRun.steps).toBe(1);
    expect(devBaseline.contentHashFrom("scenes/main.scene")).toBe(
      (await Effect.runPromise(build.generate())).contentHashFrom("scenes/main.scene"),
    );

    // A standalone release stage("web") must never overwrite shared dev AssetsService payloads or disk `.takten/messages.ts`.
    await Effect.runPromise(build.stage("web", await mkdtemp(join(temp, "out-stage-isolated-"))));
    expect(await Bun.file(join(root, ".takten/messages.ts")).text()).toBe(devMessagesOnDisk);
    const devAfter = JSON.parse(await (await assets.read(project, "@locale/zh-CN.json"))!.text());
    expect(devAfter["weapon.fork.name"]).toBe("餐叉");
  });

  test("symlink inside assets pointing to managed locales directory is rejected before publishing", async () => {
    const { build, root } = await makeProject("assets-symlink-locales");
    await Bun.write(join(root, "assets/keep.txt"), "ok");
    await symlink(join(root, "locales"), join(root, "assets/alias"));
    await expect(
      Effect.runPromise(build.stage("web", await mkdtemp(join(temp, "out-assets-symlink-")))),
    ).rejects.toThrow(/managed raw i18n\/table files/);
  });

  test("tools-code blocks direct imports of raw locales/tables and checks mini-game openDataContext", async () => {
    const { build: rawLocaleBuild } = await makeProject(
      "gate-raw-locale",
      {},
      {
        "src/main.ts":
          `import raw from "../locales/en.messages" with { type: "json" };\nexport const leak = raw;\n` +
          BASE_MAIN,
      },
    );
    const rawLocaleStage = await Effect.runPromise(
      rawLocaleBuild.stage("web", await mkdtemp(join(temp, "out-raw-locale-"))),
    );
    expect(rawLocaleStage.problems.some((p) => p.code === "tools-code")).toBe(true);

    const { build: openDataBuild } = await makeProject(
      "gate-open-data",
      { openDataContext: "./src/openData.ts" },
      {
        "src/openData.ts": `import { col } from "@takten/tables/schema";\nconsole.log(col);\n`,
      },
    );
    const openDataStage = await Effect.runPromise(
      openDataBuild.stage("wechat", await mkdtemp(join(temp, "out-open-data-"))),
    );
    expect(openDataStage.problems.some((p) => p.code === "tools-code")).toBe(true);
  });

  test("symlinks inside locales/ or tables/ (both outside and inside the project) are rejected", async () => {
    const outside = await mkdtemp(join(tmpdir(), "engine-outside-secret-"));
    try {
      const secretJson = join(outside, "secret.json");
      const secretCsv = join(outside, "secret.csv");
      await Bun.write(secretJson, JSON.stringify({ "weapon.fork.name": "Leak" }));
      await Bun.write(secretCsv, "id,nameKey,damage,note\nfork,weapon.fork.name,10,Leak\n");

      const { project: projI18n, root: rootI18n } = await makeProject("symlink-i18n");
      await rm(join(rootI18n, "locales/zh-CN.messages"));
      await symlink(secretJson, join(rootI18n, "locales/zh-CN.messages"));
      await expect(compileProjectI18n(projI18n, "dev")).rejects.toThrow(/symlink/);

      const { project: projTable, root: rootTable } = await makeProject("symlink-table");
      await rm(join(rootTable, "tables/weapons.csv"));
      await symlink(secretCsv, join(rootTable, "tables/weapons.csv"));
      await expect(compileProjectTables(projTable)).rejects.toThrow(/symlink/);

      // Even an in-project symlink (e.g. pointing into assets/) must be rejected to match session discovery.
      const { project: projInProject, root: rootInProject } =
        await makeProject("symlink-in-project");
      await Bun.write(
        join(rootInProject, "assets/raw-weapons.csv"),
        "id,nameKey,damage,note\nfork,weapon.fork.name,10,Leak\n",
      );
      await rm(join(rootInProject, "tables/weapons.csv"));
      await symlink(
        join(rootInProject, "assets/raw-weapons.csv"),
        join(rootInProject, "tables/weapons.csv"),
      );
      await expect(compileProjectTables(projInProject)).rejects.toThrow(/symlink/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("build and generate report unreadable document directories before validating table paths", async () => {
    const { build, root } = await makeProject(
      "locked-prefabs",
      {},
      {
        "src/tables.ts": `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const props = defineTable("props", { columns: { id: col.id(), prefab: col.asset("prefab") } });
export default defineDatabase({ tables: { props } });`,
        "tables/props.csv": "id,prefab\nstand,prefabs/locked/stand.prefab\n",
        "prefabs/locked/stand.prefab": JSON.stringify({ root: "stand", entities: { stand: {} } }),
      },
    );
    const locked = join(root, "prefabs/locked");
    await chmod(locked, 0);
    try {
      await expect(
        Effect.runPromise(build.ensureTypes(undefined, new Set(["assets"]))),
      ).rejects.toThrow(/prefabs\/locked: Cannot read directory/);
      const refused: string[] = [];
      await Effect.runPromise(
        build.ensureTypes(
          (problems) => {
            for (const problem of problems) if (problem.file) refused.push(problem.file);
          },
          new Set(["assets"]),
        ),
      );
      expect(refused).toEqual(["prefabs/locked"]);
      await expect(Effect.runPromise(build.generate())).rejects.toThrow(
        /prefabs\/locked: Cannot read directory/,
      );
      const out = await mkdtemp(join(temp, "out-locked-prefabs-"));
      await expect(Effect.runPromise(build.stage("web", out))).rejects.toThrow(
        /prefabs\/locked: Cannot read directory/,
      );
    } finally {
      await chmod(locked, 0o755);
    }
  });

  test("a prefab asset column resolves built prefab data and rejects missing prefab paths", async () => {
    const file = "prefabs/stand.prefab";
    const csv = "tables/props.csv";
    const authored = JSON.stringify({
      root: "stand",
      entities: {
        stand: { Transform2D: { x: 42 }, Sprite: { texture: "stand.png" } },
      },
    });
    const rows = `id,prefab\nstand,${file}\n`;
    const { build, project, root } = await makeProject(
      "table-prefabs",
      {},
      {
        "src/tables.ts": `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const props = defineTable("props", { columns: { id: col.id(), prefab: col.asset("prefab") } });
export default defineDatabase({ tables: { props } });`,
        [csv]: rows,
        [file]: authored,
        "src/authoring.ts": `${AUTHORING}
import { authoring as sprite } from "@takten/sprite/authoring";
registry.use(sprite);`,
        "src/main.ts": `import { Assets, resolveFileAsset } from "@takten/assets";
import { createApp, type App } from "@takten/core";
import { Platform } from "@takten/platform";
import { loadPrefab, prepareSceneAssets, spawnPrefab } from "@takten/scene/runtime";
import { Sprite } from "@takten/sprite";
import { Tables } from "@takten/tables";
import { Transform2D, transformPlugin } from "@takten/transform";
import { documents, names } from "@project/documents";
import { props } from "@project/tables";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.gen(function* () {
  const platform = yield* Platform;
  return createApp(options).use(transformPlugin).component(Sprite).startup(app => {
    app.get(Assets).setLoader("texture", { load: platform.fetchBytes, unload() {} });
  });
});
export const prepareStand = (app: App) => Effect.gen(function* () {
  const row = app.get(Tables).get(props, "stand");
  const data = documents[row.prefab];
  const assets = app.get(Assets);
  const resolveAsset = (kind, path) => resolveFileAsset(assets, kind, path);
  yield* prepareSceneAssets(app, [data], resolveAsset);
  const prefab = loadPrefab(data, { components: app.components, relations: app.relations, names, resolveAsset });
  const { root } = spawnPrefab(app, prefab);
  app.world.flush();
  const texture = app.world.getField(root, Sprite, "texture");
  return { x: app.world.getField(root, Transform2D, "x"), texture: assets.nameOf(texture), status: assets.status(texture).state };
});`,
      },
    );
    await Bun.write(
      join(root, "assets/stand.png"),
      Bun.file("packages/tools/cli/templates/action-2d/assets/gem.png"),
    );
    const staged = await Effect.runPromise(
      build.stage("web", await mkdtemp(join(temp, "out-table-prefab-"))),
    );
    expect(staged.problems).toEqual([]);
    const deps = join(root, "node_modules");
    await mkdir(join(deps, "@takten"), { recursive: true });
    for (const pkg of ["assets", "core", "platform", "scene", "tables", "transform"]) {
      await symlink(
        resolve(import.meta.dir, "../node_modules/@takten", pkg),
        join(deps, "@takten", pkg),
      );
    }
    await symlink(
      resolve(import.meta.dir, "../../../features/sprite"),
      join(deps, "@takten/sprite"),
    );
    await symlink(resolve(import.meta.dir, "../node_modules/effect"), join(deps, "effect"));
    const game = await createTestGame(root, { record: false });
    try {
      const { prepareStand } = await import(join(root, "src/main.ts"));
      expect(await Effect.runPromise(prepareStand(game.app))).toEqual({
        x: 42,
        texture: "stand.png",
        status: "loaded",
      });
    } finally {
      await game.close();
    }
    expect(await Bun.file(join(root, ".takten/assets.d.ts")).text()).toContain(
      '"prefabs/stand.prefab"',
    );

    const { dataKinds, registry } = await loadAuthoring(project);
    const session = new EditSession({
      registry,
      kinds: dataKinds,
      documents: new Map([[file, parseDocument(authored, file, registry)]]),
      data: new Map([[csv, parseData(findDataKind(dataKinds, csv)!, rows, csv)]]),
    });
    expect(() => session.run("document.write", { file, document: null }, "user:a")).toThrow(
      /props\.csv/,
    );
    session.run("asset.rename", { from: file, to: "prefabs/pedestal.prefab" }, "user:a");
    expect(session.data.get(csv)).toMatchObject({ stand: { prefab: "prefabs/pedestal.prefab" } });

    await Bun.write(join(root, csv), "id,prefab\nstand,prefabs/missing.prefab\n");
    await expect(Effect.runPromise(build.generate())).rejects.toThrow(
      /props\.csv[^\n]*missing\.prefab/,
    );
  });

  test("cold-start table referencing an asset generated by a plugin importer succeeds after runImports", async () => {
    const schemaWithAsset = `import { col, defineDatabase, defineTable } from "@takten/tables/schema";

const items = defineTable("items", {
  columns: {
    id: col.id(),
    icon: col.asset("texture"),
  },
});

export default defineDatabase({ tables: { items } });
`;
    const minimalMain = `import { createApp } from "@takten/core";
import { Effect } from "effect";
import { items } from "@project/tables";
export { items };
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`;
    const { build, scope, root } = await makeProject(
      "cold-import-asset",
      {
        subpackages: { itemData: { tables: ["items"] } },
      },
      {
        "src/tables.ts": schemaWithAsset,
        "src/main.ts": minimalMain,
        "tables/items.csv": "id,icon\nshield,imported.png\n",
      },
    );
    // Register a plugin import step that creates `assets/imported.png` on cold start.
    await Effect.runPromise(
      build
        .before("fake-importer", async (project) => {
          await Bun.write(
            join(project.assetsDir, "imported.png"),
            new Uint8Array([137, 80, 78, 71]),
          );
        })
        .pipe(Scope.provide(scope)),
    );

    await Effect.runPromise(build.generate());
    const tablesTs = await Bun.file(join(root, ".takten/tables.ts")).text();
    expect(tablesTs).toContain('"imported.png"');

    // A genuinely missing asset after runImports still fails validation.
    await Bun.write(join(root, "tables/items.csv"), "id,icon\nshield,missing.png\n");
    await expect(Effect.runPromise(build.generate())).rejects.toThrow(/missing\.png/);
  });

  test("cold-start stage without .takten/ resolves @project/tables in src/authoring.ts and @project/messages in custom startScreen.use", async () => {
    const authoringWithTableIds = `import { ComponentRegistry } from "@takten/scene";
import { authoring as text } from "@takten/text/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { WEAPONS_IDS } from "@project/tables";
export const registry = new ComponentRegistry({
  names: { layer: ["world"], weapon: [...WEAPONS_IDS] },
}).use(transform, text);
`;
    const customStartScreen = `import { sourceCatalog } from "@project/messages";
export function startScreen() {
  return {
    show() {},
    progress() {},
    problem() {},
    hide() { void sourceCatalog["weapon.fork.name"]; },
  };
}
`;
    const { build, root } = await makeProject(
      "cold-authoring-and-start-screen",
      {
        i18n: {
          dir: "locales",
          source: "en",
          locales: ["zh-CN"],
          module: "src/messages.ts",
          targetOverlays: {
            web: { en: "locales/web.en.messages" },
          },
        },
        startScreen: { use: "./src/startScreen.ts" },
      },
      {
        "src/authoring.ts": authoringWithTableIds,
        "src/startScreen.ts": customStartScreen,
        "locales/web.en.messages": JSON.stringify({
          "weapon.fork.name": "ColdStartWebFork",
        }),
      },
    );
    expect(existsSync(join(root, ".takten"))).toBe(false);
    const outDir = await mkdtemp(join(temp, "out-cold-start-screen-"));
    const staged = await Effect.runPromise(build.stage("web", outDir));
    expect(staged.problems).toEqual([]);
    // Release stage left disk `.takten/` untouched while custom startScreen.use received the web overlay module.
    expect(existsSync(join(root, ".takten/messages.ts"))).toBe(false);
    const html = await Bun.file(join(outDir, "index.html")).text();
    expect(html).toContain("ColdStartWebFork");
  });

  test("rejects mismatched on-disk filename casing in i18n.dir and targetOverlays", async () => {
    const { project: wrongDirProject } = await makeProject("case-mismatch-dir", {
      i18n: {
        dir: "Locales",
        source: "en",
        locales: ["zh-CN"],
        module: "src/messages.ts",
      },
    });
    await expect(compileProjectI18n(wrongDirProject, "dev")).rejects.toThrow(
      /exact on-disk casing|does not exist/,
    );

    const { project: wrongOverlayProject } = await makeProject(
      "case-mismatch-overlay",
      {
        i18n: {
          dir: "locales",
          source: "en",
          locales: ["zh-CN"],
          module: "src/messages.ts",
          targetOverlays: {
            web: { "zh-CN": "locales/Web.zh-CN.messages" },
          },
        },
      },
      {
        "locales/web.zh-CN.messages": JSON.stringify({ "weapon.fork.name": "网页餐叉" }),
      },
    );
    await expect(compileProjectI18n(wrongOverlayProject, "web")).rejects.toThrow(
      /exact on-disk casing|does not exist/,
    );
  });

  test("bundleCode with batch modules refuses falling back to stale .takten/*.ts files on disk", async () => {
    const { project, root } = await makeProject("strict-batch-modules");
    await Bun.write(join(root, ".takten/characters.ts"), 'export const characters = "stale";\n');
    await Bun.write(join(root, ".takten/messages.ts"), 'export const sourceCatalog = "stale";\n');
    const batch = new Map([["documents", "export const documents = {};"]]);

    // 1. `@project/*` alias
    await expect(
      bundleCode(
        project,
        "web",
        `import { characters } from "@project/characters";\nconsole.log(characters);\n`,
        { modules: batch },
      ),
    ).rejects.toThrow(/no plugin in takten\.json generates "@project\/characters"/);

    // 2. Sibling relative `.js` extension and non-canonical `././` inside `.takten/`
    await expect(
      bundleCode(
        project,
        "web",
        `import { sourceCatalog } from "./messages.js";\nconsole.log(sourceCatalog);\n`,
        { modules: batch },
      ),
    ).rejects.toThrow(/no plugin in takten\.json generates "@project\/messages"/);
    await expect(
      bundleCode(
        project,
        "web",
        `import { sourceCatalog } from "././messages.js";\nconsole.log(sourceCatalog);\n`,
        { modules: batch },
      ),
    ).rejects.toThrow(/no plugin in takten\.json generates "@project\/messages"/);

    // 3. Relative `../.takten/messages.ts` and case-variant `../.ENGINE/messages.ts` from project source directory
    await Bun.write(
      join(root, "src/staleImport.ts"),
      `import { sourceCatalog } from "../.takten/messages.ts";\nexport const leak = sourceCatalog;\n`,
    );
    await expect(
      bundleCode(
        project,
        "web",
        `import { leak } from ${JSON.stringify(join(root, "src/staleImport.ts"))};\nconsole.log(leak);\n`,
        { modules: batch },
      ),
    ).rejects.toThrow(/no plugin in takten\.json generates "@project\/messages"/);

    await Bun.write(
      join(root, "src/staleCaseImport.ts"),
      `import { sourceCatalog } from "../.ENGINE/messages.ts";\nexport const leak = sourceCatalog;\n`,
    );
    await expect(
      bundleCode(
        project,
        "web",
        `import { leak } from ${JSON.stringify(join(root, "src/staleCaseImport.ts"))};\nconsole.log(leak);\n`,
        { modules: batch },
      ),
    ).rejects.toThrow(/no plugin in takten\.json generates "@project\/messages"|Could not resolve/);
  });

  test("builds and runs composite-key, grouped, int-key, and constants tables end-to-end and surfaces database.check DAG/invariant errors with file/line/column", async () => {
    const p0Schema = `import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";

const bosses = defineTable("bosses", {
  columns: { id: col.id() },
});

const floors = defineTable("floors", {
  key: "depth",
  columns: {
    depth: col.int({ min: 1 }),
    boss: col.ref(() => bosses),
  },
});

const bossMoves = defineTable("boss_moves", {
  groupBy: ["boss", "phase"],
  columns: {
    boss: col.ref(() => bosses),
    phase: col.int({ min: 0 }),
    kind: col.enum(["chase", "slam", "burst"] as const),
  },
});

const metaNodes = defineTable("meta_nodes", {
  key: ["id", "rank"],
  columns: {
    id: col.id(),
    rank: col.int({ min: 1 }),
    requires: col.list(col.string()),
  },
});

const constants = defineConstantsTable("constants", {
  units: {
    ratio: col.num({ min: 0 }),
    count: col.int({ min: 1 }),
  },
  entries: {
    hero_foot_y_ratio: "ratio",
    max_waves: "count",
  },
});

export default defineDatabase({
  tables: { bosses, floors, bossMoves, metaNodes, constants },
  check(views, ctx) {
    for (const f of views.floors.rows) {
      if (views.bossMoves.byGroup(f.boss, 0).length === 0) {
        ctx.error(floors, f, "boss", "Boss is missing phase 0 moves");
      }
    }
    const state = new Map<string, "visiting" | "done">();
    const visit = (id: string, rank: number): void => {
      const k = id + "@" + rank;
      if (state.get(k) === "done") return;
      if (state.get(k) === "visiting") {
        ctx.error(metaNodes, views.metaNodes.get(id, rank), "requires", "Meta node cycle detected: " + k);
        return;
      }
      state.set(k, "visiting");
      const node = views.metaNodes.tryGet(id, rank);
      for (const req of node?.requires ?? []) {
        const [rId, rRank] = req.split("@");
        if (rId && rRank && views.metaNodes.has(rId, Number(rRank))) {
          visit(rId, Number(rRank));
        } else {
          ctx.error(metaNodes, node, "requires", "Unknown prerequisite node: " + req);
        }
      }
      state.set(k, "done");
    };
    for (const n of views.metaNodes.rows) visit(n.id, n.rank);
  },
});
`;

    const p0Main = `import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { Tables } from "@takten/tables";
import { Effect } from "effect";
import { floors, boss_moves, meta_nodes, constants } from "@project/tables";

export const inputs = [];
export const configure = (options) =>
  Effect.succeed(
    createApp(options)
      .use(assetsPlugin)
      .use({
        name: "verify-p0-tables",
        build(b) {
          b.startup((app) => {
            const tables = app.get(Tables);
            if (tables.constants(constants).hero_foot_y_ratio !== 0.45) {
              throw new Error("bad constant");
            }
            if (tables.get(floors, 2).boss !== "bone-crown") {
              throw new Error("bad int key lookup");
            }
            const moves = tables.byGroup(boss_moves, "bone-crown", 0).map((m) => m.kind);
            if (moves.join(",") !== "slam,chase") {
              throw new Error("unexpected grouped move order: " + moves.join(","));
            }
            if (tables.prefix(meta_nodes, "a").length !== 2) {
              throw new Error("bad composite prefix");
            }
          });
        },
      }),
  );
`;

    const { host, project, build, root } = await makeProject(
      "p0-modes-and-check",
      {},
      {
        "src/tables.ts": p0Schema,
        "src/main.ts": p0Main,
        "tables/bosses.csv": "id\nbone-crown\n",
        "tables/floors.csv": "depth,boss\n2,bone-crown\n",
        "tables/boss_moves.csv": "boss,phase,kind\nbone-crown,0,slam\nbone-crown,0,chase\n",
        "tables/meta_nodes.csv": "id,rank,requires\na,1,\na,2,a@1\nb,1,a@2\n",
        "tables/constants.csv": "id,value,unit\nhero_foot_y_ratio,0.45,ratio\nmax_waves,3,count\n",
      },
    );
    await rm(join(root, "tables/weapons.csv"), { force: true });
    await rm(join(root, "tables/enemies.csv"), { force: true });

    const run = await Effect.runPromise(runHeadless(host, { steps: 1 }));
    expect(run.steps).toBe(1);

    // DataKind for grouped table exposes empty definedTargets so deleting grouped rows never triggers orphan target checks.
    const db = (await loadTablesDatabase(project))!;
    const kinds = createTableDataKinds(db, "tables");
    const movesKind = kinds.find((k) => k.matches!("tables/boss_moves.csv"))!;
    const movesParsed = movesKind.normalize(
      movesKind.parse!("boss,phase,kind\nbone-crown,0,slam\n", "tables/boss_moves.csv"),
      "tables/boss_moves.csv",
    );
    expect(movesKind.definedTargets!(movesParsed, "tables/boss_moves.csv")).toEqual([]);

    // Inject a DAG cycle (`a@1 -> b@1 -> a@1`) on lines 2 & 3 of meta_nodes.csv and verify structured ProblemError!
    await Bun.write(join(root, "tables/meta_nodes.csv"), "id,rank,requires\na,1,b@1\nb,1,a@1\n");
    try {
      await Effect.runPromise(build.generate());
      throw new Error("expected ProblemError on DAG cycle");
    } catch (error) {
      expect(error).toBeInstanceOf(ProblemError);
      const problems = (error as ProblemError).problems;
      expect(problems).toContainEqual(
        expect.objectContaining({
          code: "tables",
          table: "meta_nodes",
          file: "tables/meta_nodes.csv",
          line: 2,
          column: 5,
          row: 0,
          rowId: "a|1",
          columnName: "requires",
          path: "a|1.requires",
          message: expect.stringContaining("(requires): Meta node cycle detected"),
        }),
      );
    }
  });

  test("R1 #3 & #4: override tables.dir propagates real file paths, preserves structured table/row/line/column in ProblemError & problemSchema JSON, keeps 10 -> 2 checkRow order, and never falls back missing numeric PK to row index", async () => {
    const overrideSchema = `
import { col, defineDatabase, defineTable } from "@takten/tables/schema";

const floors = defineTable("floors", {
  key: "depth",
  columns: {
    depth: col.int({ min: 1 }),
    note: col.string(),
    boss_hp: col.int({ min: 1 }),
  },
  checkRow(row, ctx) {
    // Must run in exact CSV order [10, 2] (rowIndex 0 -> 10, rowIndex 1 -> 2), never Object.entries [2, 10]!
    if (ctx.rowIndex === 0 && row.depth !== 10) {
      ctx.error("depth", \`expected depth 10 at rowIndex 0, got \${row.depth}\`);
    }
  },
});

export const db = defineDatabase({
  dir: "tables",
  tables: { floors },
  check(views, ctx) {
    if (!views.floors.has(1)) {
      ctx.error(floors, 1, "boss_hp", "missing floor key 1 must not blame row index 1");
    }
  },
});
`;

    const { build, project, root } = await makeProject(
      "p0-override-dir-diagnostics",
      {
        tables: { schema: "src/tables.ts", dir: "balance/csv" },
      },
      {
        "src/tables.ts": overrideSchema,
        "src/main.ts": "export {};\n",
        "balance/csv/floors.csv":
          'depth,note,boss_hp\r\n10,"line1 ""q""\r\nline2 ""q""",5000\r\n2,ok,900\r\n',
      },
    );
    await rm(join(root, "tables"), { recursive: true, force: true });

    // 1. `db.check` error on missing numeric key `1` reports override `balance/csv/floors.csv` (NOT `tables/floors.csv`!)
    // and NEVER falls back to row index 1 (`depth=2`, line 4)!
    try {
      await Effect.runPromise(build.generate());
      throw new Error("expected ProblemError from db.check");
    } catch (error) {
      expect(error).toBeInstanceOf(ProblemError);
      const problems = (error as ProblemError).problems;
      expect(problems).toEqual([
        expect.objectContaining({
          severity: "error",
          code: "tables",
          table: "floors",
          file: "balance/csv/floors.csv",
          rowId: "1",
          entity: "1",
          columnName: "boss_hp",
          path: "1.boss_hp",
          message: expect.stringContaining("missing floor key 1 must not blame row index 1"),
        }),
      ]);
      // Crucially, `row` and `line` must NOT be falsified from row index 1!
      expect("row" in problems[0]!).toBe(false);
      expect("line" in problems[0]!).toBe(false);
    }

    // 2. Inject a cell error on physical line 4 col 6 (`boss_hp` = "not_int") AFTER a CRLF multi-line quoted cell with `""`!
    await Bun.write(
      join(root, "balance/csv/floors.csv"),
      'depth,note,boss_hp\r\n10,"line1 ""q""\r\nline2 ""q""",5000\r\n2,ok,not_int\r\n',
    );
    try {
      await compileProjectTables(project);
      throw new Error("expected ProblemError on CRLF multiline CSV");
    } catch (error) {
      expect(error).toBeInstanceOf(ProblemError);
      const problems = (error as ProblemError).problems;
      expect(problems).toEqual([
        expect.objectContaining({
          severity: "error",
          code: "tables",
          table: "floors",
          file: "balance/csv/floors.csv",
          line: 4,
          column: 6,
          row: 1,
          rowId: "2",
          entity: "2",
          columnName: "boss_hp",
          path: "2.boss_hp",
        }),
      ]);
      // Round-trips cleanly as JSON (`takten check --json` wire contract) AND passes `problemSchema` validation with zero dropped table fields!
      const decodedProblems = Schema.decodeUnknownSync(Schema.Array(problemSchema))(problems);
      expect(decodedProblems).toEqual([
        expect.objectContaining({
          severity: "error",
          code: "tables",
          table: "floors",
          file: "balance/csv/floors.csv",
          line: 4,
          column: 6,
          row: 1,
          rowId: "2",
          entity: "2",
          columnName: "boss_hp",
          path: "2.boss_hp",
        }),
      ]);
      const jsonWire = JSON.parse(JSON.stringify({ ok: false, problems }));
      expect(jsonWire.problems[0]).toMatchObject({
        code: "tables",
        table: "floors",
        file: "balance/csv/floors.csv",
        line: 4,
        column: 6,
        row: 1,
        rowId: "2",
        columnName: "boss_hp",
        path: "2.boss_hp",
      });
    }

    // 3. Data-row width mismatch & multiline invalid header through `compileProjectTables` preserve `row` and physical `line`/`column` after `problemSchema` decoding!
    await Bun.write(
      join(root, "balance/csv/floors.csv"),
      "depth,note,boss_hp\r\n10,ok,5000\r\n2,ok,900,extra_cell\r\n",
    );
    try {
      await compileProjectTables(project);
      throw new Error("expected ProblemError on data-row width mismatch");
    } catch (error) {
      const decoded = Schema.decodeUnknownSync(Schema.Array(problemSchema))(
        (error as ProblemError).problems,
      );
      expect(decoded).toEqual([
        expect.objectContaining({
          code: "tables",
          table: "floors",
          file: "balance/csv/floors.csv",
          line: 3,
          column: 10,
          row: 1,
          path: "row[1]",
        }),
      ]);
    }
  });

  test("messages serializer preserves key order so 1-line edits produce a 1-line diff", async () => {
    const kind = createMessagesDataKind({
      dir: "locales",
      locales: ["en"],
      source: "en",
      module: "src/messages.ts",
    });
    const original = `${JSON.stringify(
      {
        "z.last": "Last value",
        "a.first": "First value",
        "m.middle": "Middle value",
        "b.second": "Second value",
      },
      null,
      2,
    )}\n`;
    const root = kind.normalize(JSON.parse(original), "locales/en.messages");
    const session = new EditSession({
      registry: new ComponentRegistry(),
      kinds: [kind],
      documents: new Map(),
      data: new Map([["locales/en.messages", root]]),
      targetGuard: { checkRemovable: () => ({ ok: true }) },
    });
    await session.run(
      "i18n.patch",
      { entries: [{ file: "locales/en.messages", key: "a.first", value: "First edited" }] },
      "user:test",
    );
    const updated = session.data.get("locales/en.messages")!;
    const serialized = kind.serialize(updated);
    const prevLines = original.split("\n");
    const nextLines = serialized.split("\n");
    expect(nextLines).toHaveLength(prevLines.length);
    const changed = prevLines
      .map((line, i) => (line === nextLines[i] ? null : i + 1))
      .filter((n): n is number => n !== null);
    expect(changed).toHaveLength(1);

    // Also supports in-place key rename without re-sorting other keys
    await session.run("i18n.key.rename", { from: "m.middle", to: "m.center" }, "user:test");
    const renamed = kind.serialize(session.data.get("locales/en.messages")!);
    expect(Object.keys(JSON.parse(renamed) as Record<string, unknown>)).toEqual([
      "z.last",
      "a.first",
      "m.center",
      "b.second",
    ]);
  });
});
