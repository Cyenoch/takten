import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { createHostEffect } from "./index";
import { parseJsonc } from "./jsonc";
import { ProblemError } from "./problems";
import {
  DOUYIN_APPID_ENV,
  loadProject,
  miniGameConfig,
  REMOTE_URL_ENV,
  SERVER_TARGETS,
  WECHAT_APPID_ENV,
} from "./project";

const temp = await mkdtemp(join(tmpdir(), "engine-project-config-"));
afterAll(() => rm(temp, { recursive: true, force: true }));

async function makeProject(name: string, config: unknown) {
  const dir = join(temp, name);
  await Bun.write(join(dir, "src/main.ts"), "export const inputs = [];\n");
  await Bun.write(join(dir, "takten.json"), JSON.stringify(config, null, 2));
  return dir;
}

test("startScene accepts a layout or a definition with optional JSON parameters", async () => {
  const parse = async (name: string, startScene: unknown) =>
    (await loadProject(await makeProject(name, { name: "demo", startScene }))).config.startScene;
  expect(await parse("legacy", undefined)).toBe("scenes/main.scene");
  expect(await parse("layout", "./rooms/hall.scene")).toBe("rooms/hall.scene");
  expect(await parse("title", { id: "title" })).toEqual({ id: "title" });
  const mode = { id: "training", params: { difficulty: 2 } };
  expect(await parse("mode", mode)).toEqual(mode);
  await expect(parse("missing-mode", { id: " " })).rejects.toThrow(/startScene/);
  await expect(parse("misplaced-file", { id: "title", file: "a.scene" })).rejects.toThrow(
    /startScene/,
  );
});

describe("takten.json i18n, tables, and subpackages config", () => {
  test("parses i18n, tables string shorthand, and pure tables/locales subpackages", async () => {
    const dir = await makeProject("valid-shorthand", {
      name: "demo",
      remoteUrl: "https://cdn.example.com/demo/",
      i18n: {
        source: "zh-CN",
        locales: ["en", "ja"],
        targetOverlays: {
          wechat: { "zh-CN": "locales/zh-CN.wechat.messages" },
        },
        module: "src/messages.ts",
      },
      tables: "src/tables.ts",
      subpackages: {
        "i18n-en": { locales: ["en"], remote: true },
        chapter2: { tables: ["dialogues_ch2"] },
        art: ["ui/**"],
      },
    });

    const project = await loadProject(dir);
    expect(project.config.i18n?.dir).toBe("locales");
    expect(project.config.i18n?.source).toBe("zh-CN");
    expect(project.config.i18n?.locales).toEqual(["en", "ja"]);
    expect(project.config.tables).toEqual({ dir: "tables", schema: "src/tables.ts" });
    expect(project.config.subpackages["i18n-en"]).toEqual({
      assets: [],
      scenes: [],
      tables: [],
      locales: ["en"],
      remote: true,
    });
    expect(project.config.subpackages.chapter2?.tables).toEqual(["dialogues_ch2"]);
    expect(project.config.subpackages.art).toEqual({
      assets: ["ui/**"],
      scenes: [],
      tables: [],
      locales: [],
      remote: false,
    });
  });

  test("parses tables object form with custom dir and module", async () => {
    const dir = await makeProject("valid-object", {
      name: "demo",
      tables: { dir: "data/csv", schema: "src/tables.ts", module: "src/tablesRuntime.ts" },
    });
    const project = await loadProject(dir);
    expect(project.config.tables).toEqual({
      dir: "data/csv",
      schema: "src/tables.ts",
      module: "src/tablesRuntime.ts",
    });
  });

  test("rejects source locale in subpackage, duplicate tables/locales, remote without remoteUrl, and unknown overlay locale", async () => {
    const srcInSub = await makeProject("src-in-sub", {
      name: "demo",
      i18n: { source: "zh-CN", locales: ["en"] },
      subpackages: { pkg: { locales: ["zh-CN"] } },
    });
    await expect(loadProject(srcInSub)).rejects.toThrow(/source language/);

    const dupTables = await makeProject("dup-tables", {
      name: "demo",
      tables: "src/tables.ts",
      subpackages: {
        a: { tables: ["weapons"] },
        b: { tables: ["weapons"] },
      },
    });
    await expect(loadProject(dupTables)).rejects.toThrow(/already in the subpackage "a"/);

    const remoteNoUrl = await makeProject("remote-no-url", {
      name: "demo",
      i18n: { source: "zh-CN", locales: ["en"] },
      subpackages: { "i18n-en": { locales: ["en"], remote: true } },
    });
    await expect(loadProject(remoteNoUrl)).rejects.toThrow(/remoteUrl/);

    const badOverlay = await makeProject("bad-overlay", {
      name: "demo",
      i18n: {
        source: "zh-CN",
        locales: ["en"],
        targetOverlays: { wechat: { fr: "locales/fr.wechat.messages" } },
      },
    });
    await expect(loadProject(badOverlay)).rejects.toThrow(/"fr" is neither/);
  });

  test("rejects i18n/tables directories or overlays overlapping assets, path escapes, and unsafe locale tags", async () => {
    const i18nInAssets = await makeProject("i18n-in-assets", {
      name: "demo",
      i18n: { dir: "assets/locales", source: "en" },
    });
    await expect(loadProject(i18nInAssets)).rejects.toThrow(/cannot overlap the assets folder/);

    const tablesEqAssets = await makeProject("tables-eq-assets", {
      name: "demo",
      tables: { dir: "assets", schema: "src/tables.ts" },
    });
    await expect(loadProject(tablesEqAssets)).rejects.toThrow(/cannot overlap the assets folder/);

    const overlayInAssets = await makeProject("overlay-in-assets", {
      name: "demo",
      i18n: {
        source: "en",
        locales: ["zh-CN"],
        targetOverlays: { wechat: { "zh-CN": "assets/zh-CN.wechat.messages" } },
      },
    });
    await expect(loadProject(overlayInAssets)).rejects.toThrow(/cannot live inside the assets/);

    const escapeDir = await makeProject("escape-dir", {
      name: "demo",
      i18n: { dir: "../outside", source: "en" },
    });
    await expect(loadProject(escapeDir)).rejects.toThrow(/must stay inside the project folder/);

    const absSchema = await makeProject("abs-schema", {
      name: "demo",
      tables: "/etc/passwd",
    });
    await expect(loadProject(absSchema)).rejects.toThrow(/must be a path relative to the project/);

    const badLocale = await makeProject("bad-locale", {
      name: "demo",
      i18n: { source: "en", locales: ["../zh-CN"] },
    });
    await expect(loadProject(badLocale)).rejects.toThrow(/no path separators/);

    const nonMessagesOverlay = await makeProject("bad-overlay-ext", {
      name: "demo",
      i18n: {
        source: "en",
        locales: ["zh-CN"],
        targetOverlays: { wechat: { "zh-CN": "locales/wechat.json" } },
      },
    });
    await expect(loadProject(nonMessagesOverlay)).rejects.toThrow(/\.messages/);

    const outsideDirOverlay = await makeProject("overlay-outside-dir", {
      name: "demo",
      i18n: {
        dir: "locales",
        source: "en",
        locales: ["zh-CN"],
        targetOverlays: { wechat: { "zh-CN": "other/wechat.zh-CN.messages" } },
      },
    });
    await expect(loadProject(outsideDirOverlay)).rejects.toThrow(/must live inside i18n\.dir/);

    const hiddenI18nDir = await makeProject("hidden-i18n-dir", {
      name: "demo",
      i18n: { dir: ".locales", source: "en" },
    });
    await expect(loadProject(hiddenI18nDir)).rejects.toThrow(/hidden path segments/);

    const hiddenTablesDir = await makeProject("hidden-tables-dir", {
      name: "demo",
      tables: { dir: "tables/.sub", schema: "src/tables.ts" },
    });
    await expect(loadProject(hiddenTablesDir)).rejects.toThrow(/hidden path segments/);

    const distI18nDir = await makeProject("dist-i18n-dir", {
      name: "demo",
      i18n: { dir: "locales/dist", source: "en" },
    });
    await expect(loadProject(distI18nDir)).rejects.toThrow(/ignored folder "dist"/);

    const nodeModulesI18nDir = await makeProject("node-modules-i18n-dir", {
      name: "demo",
      i18n: { dir: "locales/node_modules", source: "en" },
    });
    await expect(loadProject(nodeModulesI18nDir)).rejects.toThrow(/ignored folder "node_modules"/);

    const symlinkAssets = await makeProject("symlink-assets-locales", {
      name: "demo",
      i18n: { dir: "locales", source: "en" },
    });
    await Bun.write(join(symlinkAssets, "locales/en.messages"), "{}");
    await symlink(join(symlinkAssets, "locales"), join(symlinkAssets, "assets"));
    await expect(loadProject(symlinkAssets)).rejects.toThrow(/resolves to the same path as assets/);
  });
});

describe("JSONC parsing and takten.json", () => {
  test("parseJsonc supports BOM, comments, trailing commas, and preserves comment tokens in strings", () => {
    const raw = [
      "\uFEFF// top comment",
      "{",
      "  /* block comment",
      "     across lines */",
      '  "url": "https://cdn.example.com/*keep*/demo//v1",',
      '  "escaped": "quote \\" // still string",',
      '  "list": [1, /* inline */ 2,],',
      "} // trailing eof comment",
    ].join("\n");
    expect(parseJsonc(raw)).toEqual({
      url: "https://cdn.example.com/*keep*/demo//v1",
      escaped: 'quote " // still string',
      list: [1, 2],
    });
  });

  test("parseJsonc rejects invalid JSONC syntax", () => {
    const invalidCases = [
      "",
      "   \n  ",
      "// comment only\n",
      '{"a": 1} /* unterminated',
      "/*/",
      "{\"a\": 'single'}",
      '{"a": 1} extra',
      '{"a": 1/*split*/2}',
      "[1,,]",
      "[,]",
      "{,}",
      '\uFEFF\uFEFF{"a": 1}',
    ];
    for (const bad of invalidCases) {
      expect(() => parseJsonc(bad)).toThrow(SyntaxError);
    }
  });

  test("loadProject reads takten.json with BOM, comments, trailing commas, and string URLs", async () => {
    const dir = join(temp, "jsonc-engine-valid");
    await Bun.write(join(dir, "src/main.ts"), "export const inputs = [];\n");
    await Bun.write(
      join(dir, "takten.json"),
      [
        "\uFEFF// Project config",
        "{",
        '  "name": "jsonc-demo",',
        "  /* Remote CDN URL contains // and /* inside string */",
        '  "remoteUrl": "https://cdn.example.com/*assets*/game/",',
        '  "i18n": {',
        '    "dir": "strings",',
        '    "source": "zh-CN",',
        '    "locales": ["en",],',
        "  },",
        "}",
      ].join("\n"),
    );

    const project = await loadProject(dir);
    expect(project.config.name).toBe("jsonc-demo");
    expect(project.config.remoteUrl).toBe("https://cdn.example.com/*assets*/game/");
    expect(project.config.i18n?.dir).toBe("strings");
    expect(project.config.i18n?.locales).toEqual(["en"]);
  });

  test("loadProject throws ProblemError on invalid JSONC syntax in takten.json", async () => {
    for (const [slug, content] of [
      ["unterminated-comment", '{\n  "name": "bad" /* oops\n}'],
      ["single-quotes", "{\n  'name': 'bad'\n}"],
      ["trailing-garbage", '{"name": "bad"} trailing'],
      ["double-bom", '\uFEFF\uFEFF{"name": "bad"}'],
      ["empty", ""],
    ] as const) {
      const dir = join(temp, `jsonc-invalid-${slug}`);
      await Bun.write(join(dir, "src/main.ts"), "export const inputs = [];\n");
      await Bun.write(join(dir, "takten.json"), content);

      let caught: unknown;
      try {
        await loadProject(dir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProblemError);
      const problemError = caught as ProblemError;
      expect(problemError.message).toContain("not valid JSONC");
      expect(problemError.problems).toHaveLength(1);
      expect(problemError.problems[0]?.file).toBe("takten.json");
      expect(problemError.problems[0]?.code).toBe("project");
      expect(problemError.problems[0]?.message).toContain("not valid JSONC");
    }
  });
});

describe("takten.json serverConfig and SERVER_TARGETS", () => {
  test("exports SERVER_TARGETS and applies defaults for server config", async () => {
    expect(SERVER_TARGETS).toEqual(["server", "api", "game-server"]);

    const dir = await makeProject("server-defaults", {
      name: "demo",
      server: {},
    });
    const project = await loadProject(dir);
    expect(project.config.server).toEqual({
      entry: "src/server/main.ts",
      migrationsDir: "db/migrations",
      apiPrefix: "/api",
      rpcPrefix: "/rpc",
      wsPrefix: "/rooms",
      watchDirs: ["src/server", "src/api", "src/shared"],
    });
  });

  test("parses explicit server entries, watchDirs, and non-overlapping prefixes", async () => {
    const dir = await makeProject("server-custom", {
      name: "demo",
      server: {
        entry: "src/backend/all.ts",
        apiEntry: "src/backend/api.ts",
        gameEntry: "src/backend/game.ts",
        migrationsDir: "migrations",
        apiPrefix: "/api-v2/",
        rpcPrefix: "/rpc-v2",
        wsPrefix: "/ws/rooms",
        watchDirs: ["src/backend", "src/common"],
      },
    });
    const project = await loadProject(dir);
    expect(project.config.server).toEqual({
      entry: "src/backend/all.ts",
      apiEntry: "src/backend/api.ts",
      gameEntry: "src/backend/game.ts",
      migrationsDir: "migrations",
      apiPrefix: "/api-v2",
      rpcPrefix: "/rpc-v2",
      wsPrefix: "/ws/rooms",
      watchDirs: ["src/backend", "src/common"],
    });
  });

  test("rejects excess keys, prefix collisions, reserved engine prefixes, and migrationsDir overlapping assets", async () => {
    const excessKey = await makeProject("server-excess", {
      name: "demo",
      server: { extraField: true },
    });
    await expect(loadProject(excessKey)).rejects.toThrow(/extraField/);

    const samePrefix = await makeProject("server-same-prefix", {
      name: "demo",
      server: { apiPrefix: "/api", rpcPrefix: "/api" },
    });
    await expect(loadProject(samePrefix)).rejects.toThrow(/apiPrefix|rpcPrefix/);

    const nestedPrefix = await makeProject("server-nested-prefix", {
      name: "demo",
      server: { apiPrefix: "/api", wsPrefix: "/api/rooms" },
    });
    await expect(loadProject(nestedPrefix)).rejects.toThrow(/wsPrefix|apiPrefix/);

    const rootPrefix = await makeProject("server-root-prefix", {
      name: "demo",
      server: { rpcPrefix: "/" },
    });
    await expect(loadProject(rootPrefix)).rejects.toThrow(/rpcPrefix/);

    for (const reserved of [
      "/_engine",
      "/_engine/custom",
      "/_editor",
      "/code",
      "/assets",
      "/assets/api",
    ]) {
      const reservedProj = await makeProject(`server-reserved-${reserved.replace(/\W+/g, "_")}`, {
        name: "demo",
        server: { apiPrefix: reserved },
      });
      await expect(loadProject(reservedProj)).rejects.toThrow(/reserved|apiPrefix/);
    }

    const migInAssets = await makeProject("server-mig-in-assets", {
      name: "demo",
      server: { migrationsDir: "assets/migrations" },
    });
    await expect(loadProject(migInAssets)).rejects.toThrow(/cannot overlap the assets folder/);

    const migSymlinkAssets = await makeProject("server-mig-symlink-assets", {
      name: "demo",
      server: { migrationsDir: "db/migrations" },
    });
    await Bun.write(
      join(migSymlinkAssets, "db/migrations/0001_init.sql"),
      "CREATE TABLE t (id INT);",
    );
    await symlink(join(migSymlinkAssets, "db/migrations"), join(migSymlinkAssets, "assets"));
    await expect(loadProject(migSymlinkAssets)).rejects.toThrow(
      /resolves to the same path as assets/,
    );

    const escapeWatchDir = await makeProject("server-escape-watch", {
      name: "demo",
      server: { watchDirs: ["../outside"] },
    });
    await expect(loadProject(escapeWatchDir)).rejects.toThrow(
      /must stay inside the project folder/,
    );
  });

  test("applies CLI > env > takten.json overrides for appid and remoteUrl before validating remote subpackages", async () => {
    const dir = await makeProject("overrides-precedence", {
      name: "demo",
      remoteUrl: "https://from-config.example.com/v1",
      targets: {
        wechat: { appid: "wx-from-config" },
        douyin: { appid: "tt-from-config" },
      },
      subpackages: {
        extra: { assets: ["extra/**"], remote: true },
      },
    });

    // 1. Base config when no env or CLI override is supplied.
    const fromConfig = await loadProject(dir, { env: {} });
    expect(fromConfig.config.remoteUrl).toBe("https://from-config.example.com/v1/");
    expect(miniGameConfig(fromConfig, "wechat").appid).toBe("wx-from-config");
    expect(miniGameConfig(fromConfig, "douyin").appid).toBe("tt-from-config");

    // 2. Env overrides takten.json.
    const fromEnv = await loadProject(dir, {
      env: {
        [WECHAT_APPID_ENV]: " wx-from-env ",
        [DOUYIN_APPID_ENV]: "tt-from-env",
        [REMOTE_URL_ENV]: "https://from-env.example.com/v2",
      },
    });
    expect(fromEnv.config.remoteUrl).toBe("https://from-env.example.com/v2/");
    expect(miniGameConfig(fromEnv, "wechat").appid).toBe("wx-from-env");
    expect(miniGameConfig(fromEnv, "douyin").appid).toBe("tt-from-env");

    // 3. CLI overrides both env and takten.json (even if env holds an invalid value).
    const fromCli = await loadProject(dir, {
      appid: { wechat: "wx-from-cli", douyin: "tt-from-cli" },
      remoteUrl: "https://from-cli.example.com/v3",
      env: {
        [WECHAT_APPID_ENV]: "touristappid",
        [REMOTE_URL_ENV]: "ftp://ignored.invalid",
      },
    });
    expect(fromCli.config.remoteUrl).toBe("https://from-cli.example.com/v3/");
    expect(miniGameConfig(fromCli, "wechat").appid).toBe("wx-from-cli");
    expect(miniGameConfig(fromCli, "douyin").appid).toBe("tt-from-cli");

    // 4. Project with `remote: true` and NO `remoteUrl` in takten.json succeeds via env or CLI override.
    const noRemoteUrl = await makeProject("remote-no-config-url", {
      name: "demo",
      subpackages: {
        extra: { assets: ["extra/**"], remote: true },
      },
    });
    await expect(loadProject(noRemoteUrl, { env: {} })).rejects.toThrow(
      /TAKTEN_REMOTE_URL.*--remote-url/,
    );
    const resolvedViaEnv = await loadProject(noRemoteUrl, {
      env: { [REMOTE_URL_ENV]: "https://cdn.env.example.com/game" },
    });
    expect(resolvedViaEnv.config.remoteUrl).toBe("https://cdn.env.example.com/game/");
    const resolvedViaCli = await loadProject(noRemoteUrl, {
      remoteUrl: "https://cdn.cli.example.com/game",
      env: {},
    });
    expect(resolvedViaCli.config.remoteUrl).toBe("https://cdn.cli.example.com/game/");

    // 5. Local `remote: false` without `remoteUrl` succeeds cleanly.
    const localSubpkg = await makeProject("local-subpkg-no-url", {
      name: "demo",
      subpackages: {
        extra: { assets: ["extra/**"], remote: false },
      },
    });
    const localLoaded = await loadProject(localSubpkg, { env: {} });
    expect(localLoaded.config.remoteUrl).toBeUndefined();

    // 6. Rejects invalid appid (blank, touristappid variants) and invalid remoteUrl via env or CLI.
    for (const bad of ["", "   ", "touristappid", " TOURISTAPPID "]) {
      await expect(loadProject(dir, { appid: { wechat: bad }, env: {} })).rejects.toThrow(
        /--appid/,
      );
      await expect(loadProject(dir, { env: { [WECHAT_APPID_ENV]: bad } })).rejects.toThrow(
        /TAKTEN_WECHAT_APPID/,
      );
    }
    for (const badUrl of ["", "   ", "ftp://bad.example.com", "https://cdn.example.com/a?x=1"]) {
      await expect(loadProject(dir, { remoteUrl: badUrl, env: {} })).rejects.toThrow(
        /--remote-url/,
      );
      await expect(loadProject(dir, { env: { [REMOTE_URL_ENV]: badUrl } })).rejects.toThrow(
        /TAKTEN_REMOTE_URL/,
      );
    }

    // 7. ProjectServiceKey.open reloads when overrides change on the same project root.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          const first = yield* host.project.open(dir, {
            overrides: { appid: { wechat: "wx-first" }, env: {} },
          });
          expect(miniGameConfig(first, "wechat").appid).toBe("wx-first");
          const second = yield* host.project.open(dir, {
            overrides: { appid: { wechat: "wx-second" }, env: {} },
          });
          expect(miniGameConfig(second, "wechat").appid).toBe("wx-second");
        }),
      ),
    );
  });

  test("validates startScreen.use containment (preserving ./ prefix), licenses paths, and project name against traversal", async () => {
    const validStart = await makeProject("valid-start-screen", {
      name: "demo",
      startScreen: { use: "./src/boot.ts" },
      licenses: {
        packages: { foo: "licenses/foo.txt" },
        assets: [{ include: ["hero/**"], file: "licenses/hero.txt" }],
      },
    });
    const loaded = await loadProject(validStart);
    expect(loaded.config.startScreen?.use).toBe("./src/boot.ts");
    expect(loaded.config.licenses?.packages?.foo).toBe("licenses/foo.txt");
    expect(loaded.config.licenses?.assets?.[0]?.file).toBe("licenses/hero.txt");

    const escapingStart = await makeProject("escaping-start-screen", {
      name: "demo",
      startScreen: { use: "./../../outside.ts" },
    });
    await expect(loadProject(escapingStart)).rejects.toBeInstanceOf(ProblemError);

    const escapingLicensePkg = await makeProject("escaping-license-pkg", {
      name: "demo",
      licenses: { packages: { foo: "../outside.txt" } },
    });
    await expect(loadProject(escapingLicensePkg)).rejects.toBeInstanceOf(ProblemError);

    const escapingLicenseAsset = await makeProject("escaping-license-asset", {
      name: "demo",
      licenses: { assets: [{ include: ["hero/**"], file: "../../outside.txt" }] },
    });
    await expect(loadProject(escapingLicenseAsset)).rejects.toBeInstanceOf(ProblemError);

    for (const badName of [".", "..", "a/b", "a\\b"]) {
      const badDir = await makeProject(`bad-name-${encodeURIComponent(badName)}`, {
        name: badName,
      });
      await expect(loadProject(badDir)).rejects.toBeInstanceOf(ProblemError);
    }
  });
});
