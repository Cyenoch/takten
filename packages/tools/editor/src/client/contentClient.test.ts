import { describe, expect, test } from "bun:test";
import { bool, defineComponent, f64 } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { runContentHash } from "@takten/build/content";
import { createGameApp, type GameModule } from "@takten/build/runtime";
import type { DataKind, DataRoot } from "@takten/commands";
import { buildApp, createApp } from "@takten/core";
import { defineI18n, i18nLayer, i18nPlugin } from "@takten/i18n";
import { compileCatalog } from "@takten/i18n/compiler";
import { PathFollow, pathPlugin, Paths } from "@takten/path";
import { Platform, type PlatformApi } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { ComponentRegistry, buildScene, type SourceDocument } from "@takten/scene";
import {
  Tables,
  defineMainTable,
  defineSubpackageTable,
  readString,
  tablesPlugin,
  type MainTableSnapshot,
} from "@takten/tables";
import { Tilemaps, tilemapPlugin, spawnTilemap } from "@takten/tilemap";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect, Layer } from "effect";

import { withPatchedGlobals } from "../testing";
import { curveForEntity } from "../plugins/paths/model";
import { tileLayerBounds } from "../plugins/tilemap/bounds";
import { ShownMaps } from "../plugins/tilemap/shown";
import { numberArrowSign } from "../ui/formValidation";
import { reduceUsagesState, type UsagesState } from "./usagesModel";
import { cellFocusFromPointer, computeCrossFileDiagnostics } from "./contentDiagnostics";
import {
  buildLiveMainTables,
  buildLiveMainTableState,
  compileLiveLocaleCatalog,
  freezeRunDataSnapshot,
  unsavedContentFiles,
  type EditorContentSnapshot,
  type LiveMainTableState,
} from "./contentSnapshot";
import {
  computeContentReferencesState,
  deriveContentDataKinds,
  unknownReasonsForTarget,
  type ContentMeta,
} from "./contentState";
import { ContentStateSync, followCode, ReloadGate } from "./codeChannel";
import type { EditorService } from "./editor";
import { missingInData } from "./missingAssets";
import { withEditorDataFiles } from "./platform";
import { runHashes } from "./play/hashes";
import { Store } from "./store";
import { AppDataFiles } from "./viewport/dataFiles";

const Weapons = defineMainTable<
  "pepper-mill" | "fork",
  { readonly id: "pepper-mill" | "fork"; readonly damage: number }
>({
  name: "weapons",
  schemaHash: "h1",
  ids: ["pepper-mill", "fork"] as const,
});
const Loot = defineSubpackageTable({
  name: "loot",
  path: "@table/loot.json",
  subpackage: "ch2-data",
  schemaHash: "h2",
  expectedIds: ["drop_a"] as const,
  readRow: (row) => ({
    id: readString(row.at("id")),
    weapon: readString(row.at("weapon")),
  }),
});

const Texts = defineI18n({
  source: "zh-CN",
  catalog: compileCatalog({
    "weapon.fork.name": "餐叉",
    "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
  }),
  locales: { en: "@locale/en.json" },
  subpackages: { en: "ch2-data" },
});

/** A platform that is whole, as a game is given one, whose loads from the network fail: the files come from the editor. */
function stubPlatform(): PlatformApi {
  const loaded: string[] = [];
  return {
    ...headlessForTests(),
    fetchText: (path: string) =>
      Effect.fail(new Error(`unexpected network fetch for ${path}`) as never),
    fetchBytes: (path: string) =>
      Effect.fail(new Error(`unexpected bytes fetch for ${path}`) as never),
    loadImage: (path: string) =>
      Effect.fail(new Error(`unexpected image load for ${path}`) as never),
    loadFont: (path: string) => Effect.fail(new Error(`unexpected font load for ${path}`) as never),
    loadWasm: (path: string) => Effect.fail(new Error(`unexpected wasm load for ${path}`) as never),
    loadSubpackage: (name: string) =>
      Effect.sync(() => {
        loaded.push(name);
      }),
    languages: ["zh-CN"],
  };
}

describe("EditView vs PlayRun per-App Tables/I18n isolation and runHashes alignment", () => {
  test("live EditView edits never mutate a running PlayRun frozen RunDataSnapshot, and runHashes matches frozen tables/messages", async () => {
    const savedSnapshot: EditorContentSnapshot = {
      bridgeContractHash: "hash-v1",
      mainTables: {
        weapons: {
          "pepper-mill": { id: "pepper-mill", damage: 24 },
          fork: { id: "fork", damage: 38 },
        },
      },
      subpackageTables: {
        "@table/loot.json": JSON.stringify({
          v: 1,
          table: "loot",
          schemaHash: "h2",
          rows: [{ id: "drop_a", weapon: "fork" }],
        }),
      },
      runtimeTables: {
        weapons: [
          { id: "pepper-mill", damage: 24 },
          { id: "fork", damage: 38 },
        ],
        loot: [{ id: "drop_a", weapon: "fork" }],
      },
      sourceLocale: "zh-CN",
      sourceCatalog: compileCatalog({
        "weapon.fork.name": "餐叉",
        "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
      }),
      localeCatalogs: {
        en: compileCatalog({ "weapon.fork.name": "Fork" }),
      },
      localePayloads: {
        "@locale/en.json": JSON.stringify(compileCatalog({ "weapon.fork.name": "Fork" })),
      },
      runtimeMessages: {
        "zh-CN": {
          "weapon.fork.name": "餐叉",
          "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
        },
        en: { "weapon.fork.name": "Fork" },
      },
      subpackages: {
        "@table/loot.json": "ch2-data",
        "@locale/en.json": "ch2-data",
      },
    };

    const meta: ContentMeta = {
      tables: [
        {
          name: "weapons",
          file: "tables/weapons.csv",
          subpackage: null,
          boundToNameList: false,
          columns: [
            { name: "id", kind: "id", optional: false },
            { name: "damage", kind: "int", optional: false },
            { name: "note", kind: "devNote", optional: true, isDevNote: true },
          ],
        },
      ],
      i18n: {
        dir: "locales",
        source: "zh-CN",
        sourceFile: "locales/zh-CN.messages",
        locales: ["en"],
        files: {
          "zh-CN": "locales/zh-CN.messages",
          en: "locales/en.messages",
        },
        targetOverlays: {},
      },
    };

    // Freeze PlayRun snapshot BEFORE EditView edits happen, with a distinct frozen source message
    // (`"冻结餐叉"`) vs the bundled `Texts.options.catalog` (`"餐叉"`) to prove `PlayRun` reads the
    // frozen snapshot DURING `createGameApp` startup (before `enterScene`/`loadFiles`/`render.prepare`).
    const savedSnapshotForRun: EditorContentSnapshot = {
      ...savedSnapshot,
      sourceCatalog: compileCatalog({
        "weapon.fork.name": "冻结餐叉",
        "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
      }),
      runtimeMessages: {
        "zh-CN": {
          "weapon.fork.name": "冻结餐叉",
          "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
        },
        en: { "weapon.fork.name": "Fork" },
      },
    };
    const frozen = freezeRunDataSnapshot(savedSnapshotForRun);

    let liveTables: MainTableSnapshot = savedSnapshot.mainTables;
    let editSubpackages: Readonly<Record<string, string>> = savedSnapshot.subpackages;
    let editSubpackageTables: Readonly<Record<string, string>> = savedSnapshot.subpackageTables;
    let editLocalePayloads: Readonly<Record<string, string>> = savedSnapshot.localePayloads;

    const loadedPlaySubpackages: string[] = [];
    const basePlayPlatform = stubPlatform();
    const trackedPlayBase: PlatformApi = {
      ...basePlayPlatform,
      loadSubpackage: (name: string) =>
        Effect.sync(() => {
          loadedPlaySubpackages.push(name);
        }),
    };
    const playPlatform = withEditorDataFiles(trackedPlayBase, [], [], {
      subpackages: frozen.subpackages,
      dataFiles: frozen.dataFiles,
    });
    const editPlatform = withEditorDataFiles(stubPlatform(), [], [], {
      subpackages: () => editSubpackages,
      dataFiles: () => ({ ...editSubpackageTables, ...editLocalePayloads }),
    });

    const userLayerCached: string[] = [];
    const startupObserved: { text: string; damage: number }[] = [];
    const gameModule: GameModule = {
      inputs: [],
      configure: (options) =>
        Effect.gen(function* () {
          const platform = yield* Platform;
          return createApp(options)
            .use(assetsPlugin)
            .use(i18nPlugin(Texts, { files: platform }))
            .layer(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const i18n = yield* Texts;
                  // User custom Layer caching text DURING Layer construction MUST see the frozen source catalog!
                  userLayerCached.push(i18n.t("weapon.fork.name"));
                }),
              ),
            )
            .startup((app) => {
              startupObserved.push({
                text: app.get(Texts).t("weapon.fork.name"),
                damage: app.get(Tables).get(Weapons, "pepper-mill").damage,
              });
            });
        }),
    };
    const emptyRegistry = new ComponentRegistry();
    const emptySceneDoc = buildScene("scenes/main.scene", {
      documents: new Map<string, SourceDocument>([["scenes/main.scene", { entities: {} }]]),
      registry: emptyRegistry,
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let liveTableState: LiveMainTableState = {
            mainTables: liveTables,
            mainOrder: {},
          };
          const editApp = yield* buildApp(
            createApp()
              .use(assetsPlugin)
              .use(
                tablesPlugin({
                  mainData: () => liveTableState.mainTables,
                  mainOrder: () => liveTableState.mainOrder,
                  liveEdit: true,
                }),
              )
              .use(i18nPlugin(Texts, { files: editPlatform })),
          ).pipe(Effect.provideService(Platform, editPlatform));

          const { app: playApp } = yield* createGameApp(gameModule, {
            app: {},
            documents: { "scenes/main.scene": emptySceneDoc },
            startScene: "scenes/main.scene",
            names: emptyRegistry.nameLists,
            tablesData: frozen.mainTables,
            i18nSourceCatalog: {
              locale: frozen.sourceLocale!,
              catalog: frozen.sourceCatalog!,
            },
          }).pipe(Effect.provideService(Platform, playPlatform));

          // BOTH user custom Layer AND startup hook MUST have observed the frozen `sourceCatalog`!
          expect(userLayerCached).toEqual(["冻结餐叉"]);
          expect(startupObserved).toEqual([{ text: "冻结餐叉", damage: 24 }]);

          // Subpackage table in PlayRun requires `loadSubpackage` before `fetchText` succeeds,
          // then loads the exact frozen payload without touching network.
          const beforeLoad = yield* Effect.exit(playPlatform.fetchText("@table/loot.json"));
          expect(beforeLoad._tag).toBe("Failure");
          const loadedLoot = yield* playApp.get(Tables).load(Loot);
          expect(loadedLoot.get("drop_a")).toEqual({ id: "drop_a", weapon: "fork" });

          // Switching PlayRun to subpackage locale `"en"` MUST enforce `loadSubpackage("ch2-data")`
          // (no `overrides` bypass) and load the frozen `"@locale/en.json"`.
          yield* Effect.promise(() => playApp.get(Texts).setLocale("en"));
          expect(loadedPlaySubpackages).toContain("ch2-data");
          expect(playApp.get(Texts).t("weapon.fork.name")).toBe("Fork");
          yield* Effect.promise(() => playApp.get(Texts).setLocale("zh-CN"));

          // EditView reuses `Tables`'s own loader + `invalidateSubpackage` via `AppDataFiles.sync()`!
          yield* editApp.get(Tables).load(Loot);
          expect(editApp.get(Tables).get(Loot, "drop_a")).toEqual({
            id: "drop_a",
            weapon: "fork",
          });
          editSubpackageTables = {
            "@table/loot.json": JSON.stringify({
              v: 1,
              table: "loot",
              schemaHash: "h2",
              rows: [{ id: "drop_a", weapon: "pepper-mill" }],
            }),
          };
          editApp
            .get(Tables)
            .invalidateSubpackage("@table/loot.json", editSubpackageTables["@table/loot.json"]);
          expect(editApp.get(Tables).get(Loot, "drop_a")).toEqual({
            id: "drop_a",
            weapon: "pepper-mill",
          });
          // Evicting removed subpackage table flips `isLoaded(Loot)` back to `false`.
          editSubpackageTables = {};
          editApp.get(Tables).invalidateSubpackage("@table/loot.json");
          expect(editApp.get(Tables).isLoaded(Loot)).toBe(false);

          // Live edit in EditView updates `liveTables` (stripping `$row` & `devNote`) and `editApp`'s I18n only.
          const liveData = new Map<string, DataRoot>([
            [
              "tables/weapons.csv",
              {
                "pepper-mill": { $row: 1, damage: 99, note: "dev-only" },
                fork: { $row: 2, damage: 45, note: "dev-only" },
              },
            ],
            [
              "locales/zh-CN.messages",
              {
                "weapon.fork.name": "实时预览餐叉",
                "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
              },
            ],
          ]);
          liveTableState = buildLiveMainTableState(savedSnapshot.mainTables, meta, liveData);
          liveTables = liveTableState.mainTables;
          const liveCatalog = compileLiveLocaleCatalog(
            liveData.get("locales/zh-CN.messages")!,
            true,
          )!;
          editApp.get(Texts).replaceCatalog("zh-CN", liveCatalog);

          // EditView sees live preview values (without `$row` / `devNote`)...
          expect(editApp.get(Tables).get(Weapons, "pepper-mill")).toEqual({
            id: "pepper-mill",
            damage: 99,
          });
          expect(editApp.get(Texts).message("weapon.fork.name")).toBe("实时预览餐叉");

          // Deleting row A (`pepper-mill`), adding row C (`spoon`), and reordering `$row` MUST let
          // `Tables.get(B)` keep working and immediately reflect `$row`-sorted `ids()` / `all()`!
          liveTableState = buildLiveMainTableState(
            savedSnapshot.mainTables,
            meta,
            new Map<string, DataRoot>([
              [
                "tables/weapons.csv",
                {
                  fork: { $row: 2, damage: 45, note: "dev-only" },
                  spoon: { $row: 1, damage: 12, note: "dev-only" },
                },
              ],
            ]),
          );
          expect(editApp.get(Tables).get(Weapons, "fork")).toEqual({ id: "fork", damage: 45 });
          expect(editApp.get(Tables).ids(Weapons)).toEqual(["spoon", "fork"] as never);
          expect(editApp.get(Tables).all(Weapons)).toEqual([
            { id: "spoon", damage: 12 },
            { id: "fork", damage: 45 },
          ] as never);

          // Numeric primary keys ("10" at $row 1, "2" at $row 2) MUST preserve exact `$row` order via `mainOrder`,
          // never falling back to JS integer-index `Object.keys` ordering (`["2", "10"]`)!
          liveTableState = buildLiveMainTableState(
            savedSnapshot.mainTables,
            meta,
            new Map<string, DataRoot>([
              [
                "tables/weapons.csv",
                {
                  "2": { $row: 2, damage: 20, note: "second" },
                  "10": { $row: 1, damage: 100, note: "first" },
                },
              ],
            ]),
          );
          expect(liveTableState.mainOrder["weapons"]).toEqual(["10", "2"]);
          expect(editApp.get(Tables).ids(Weapons)).toEqual(["10", "2"] as never);
          expect(editApp.get(Tables).all(Weapons)).toEqual([
            { id: "10", damage: 100 },
            { id: "2", damage: 20 },
          ] as never);
          // Fallback to saved `runtimeTables` row order when session `data` does not yet carry the file.
          const savedOrdered = buildLiveMainTableState(
            { weapons: { "2": { id: "2", damage: 20 }, "10": { id: "10", damage: 100 } } },
            meta,
            new Map(),
            {
              weapons: [
                { id: "10", damage: 100 },
                { id: "2", damage: 20 },
              ],
            },
          );
          expect(savedOrdered.mainOrder["weapons"]).toEqual(["10", "2"]);
          expect(buildLiveMainTables(savedSnapshot.mainTables, meta, liveData)).toEqual(liveTables);

          // ...while PlayRun remains 100% isolated on its frozen snapshot!
          expect(playApp.get(Tables).get(Weapons, "pepper-mill")).toEqual({
            id: "pepper-mill",
            damage: 24,
          });
          expect(playApp.get(Texts).message("weapon.fork.name")).toBe("冻结餐叉");

          // Direct `builder.layer(i18nLayer(...))` (without `i18nPlugin`) + dependent custom Layer
          // MUST ALSO consume `I18nSourceOverride` during initial construction!
          const directLayerCached: string[] = [];
          const directLayerGame: GameModule = {
            inputs: [],
            configure: (options) =>
              Effect.gen(function* () {
                const platform = yield* Platform;
                return createApp(options)
                  .use(assetsPlugin)
                  .layer(i18nLayer(Texts, { files: platform }))
                  .layer(
                    Layer.effectDiscard(
                      Effect.gen(function* () {
                        const i18n = yield* Texts;
                        directLayerCached.push(i18n.t("weapon.fork.name"));
                      }),
                    ),
                  );
              }),
          };
          yield* createGameApp(directLayerGame, {
            app: {},
            documents: { "scenes/main.scene": emptySceneDoc },
            startScene: "scenes/main.scene",
            names: emptyRegistry.nameLists,
            i18nSourceCatalog: {
              locale: frozen.sourceLocale!,
              catalog: frozen.sourceCatalog!,
            },
          }).pipe(Effect.provideService(Platform, playPlatform));
          expect(directLayerCached).toEqual(["冻结餐叉"]);

          // Broken frozen `i18nSourceCatalog` MUST fail `createGameApp` explicitly (no silent swallow!).
          const badRun = yield* Effect.exit(
            createGameApp(gameModule, {
              app: {},
              documents: { "scenes/main.scene": emptySceneDoc },
              startScene: "scenes/main.scene",
              names: emptyRegistry.nameLists,
              tablesData: frozen.mainTables,
              i18nSourceCatalog: {
                locale: "zh-CN",
                catalog: compileCatalog({ "weapon.fork.name": "missing-hud-eggs" }),
              },
            }).pipe(Effect.provideService(Platform, playPlatform)),
          );
          expect(badRun._tag).toBe("Failure");
        }),
      ),
    );

    // `runHashes` strictly aligns with `runContentHash` over the exact same frozen `RunDataSnapshot`.
    const registry = new ComponentRegistry();
    const documents = new Map<string, SourceDocument>([["scenes/main.scene", { entities: {} }]]);
    const fakeEditor = {
      registry,
      assetFileOf: (path: string) => `assets/${path}`,
      project: { startScene: "scenes/main.scene", codeHash: "code-123", animationEvents: [] },
      connection: { state: { documents, data: new Map<string, DataRoot>(), assets: [] } },
    };
    const hashes = await runHashes(fakeEditor, undefined, frozen);
    expect(hashes.contentHash).toBe(
      runContentHash({
        documents,
        registry,
        animations: {},
        tables: frozen.runtimeTables,
        messages: frozen.runtimeMessages,
        startScene: "scenes/main.scene",
      }),
    );

    // `unsavedContentFiles` flags unsaved managed tables & i18n catalogs for Play prompt.
    expect(
      unsavedContentFiles(["scenes/main.scene", "tables/weapons.csv", "locales/en.messages"], meta),
    ).toEqual(["tables/weapons.csv", "locales/en.messages"]);
  });

  test("AppDataFiles.sync invokes remove on deleted data files, clears deleted translation catalogs to {}, and reports invalid i18n preview drafts", async () => {
    const removed: string[] = [];
    const reported: string[] = [];
    const platform = withEditorDataFiles(stubPlatform(), [], [], {
      subpackages: { "@locale/en.json": "ch2-data" },
      dataFiles: {
        "@locale/en.json": JSON.stringify(compileCatalog({ "weapon.fork.name": "Saved Fork" })),
      },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const editApp = yield* buildApp(
            createApp()
              .use(assetsPlugin)
              .use(i18nPlugin(Texts, { files: platform })),
          ).pipe(Effect.provideService(Platform, platform));
          yield* Effect.promise(() => editApp.get(Texts).setLocale("en"));

          const connState = {
            data: new Map<string, DataRoot>([
              ["assets/level.map.json", { v: 1 }],
              [
                "locales/zh-CN.messages",
                {
                  "weapon.fork.name": "餐叉",
                  "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
                },
              ],
              ["locales/en.messages", { "weapon.fork.name": "Live Fork" }],
            ]),
            status: { unsaved: ["assets/level.map.json"], conflicts: [] },
          };
          const snapshot: EditorContentSnapshot = {
            bridgeContractHash: "h",
            mainTables: {},
            subpackageTables: {},
            runtimeTables: {},
            sourceLocale: "zh-CN",
            sourceCatalog: compileCatalog({
              "weapon.fork.name": "餐叉",
              "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
            }),
            localeCatalogs: {
              en: compileCatalog({ "weapon.fork.name": "Saved Fork" }),
            },
            localePayloads: {},
            runtimeMessages: {},
            subpackages: {},
          };
          const editor = {
            connection: { state: connState },
            contentSnapshot: { state: snapshot },
            contentMeta: {
              state: {
                tables: [],
                i18n: {
                  dir: "locales",
                  source: "zh-CN",
                  sourceFile: "locales/zh-CN.messages",
                  locales: ["en"],
                  files: {
                    "zh-CN": "locales/zh-CN.messages",
                    en: "locales/en.messages",
                  },
                  targetOverlays: {},
                },
              },
            },
            extensions: {
              state: {
                dataFiles: [
                  {
                    suffix: ".map.json",
                    apply: () => {},
                    remove: (_app: unknown, path: string) => removed.push(path),
                  },
                ],
              },
            },
            assetPathOf: (file: string) => (file.startsWith("assets/") ? file.slice(7) : null),
            report: (error: unknown) =>
              reported.push(error instanceof Error ? error.message : String(error)),
          };

          const syncer = new AppDataFiles(editor as unknown as EditorService, editApp, true);
          syncer.sync();
          expect(editApp.get(Texts).t("weapon.fork.name")).toBe("Live Fork");

          // Adding a brand-new source key in the edit session previews live in EditView with ZERO errors,
          // and translation locales immediately validate against the updated live source contract.
          const withNewKey = new Map(connState.data);
          withNewKey.set("locales/zh-CN.messages", {
            "weapon.fork.name": "餐叉",
            "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
            "shop.weapons.sword": "铁剑",
          });
          withNewKey.set("locales/en.messages", {
            "weapon.fork.name": "Live Fork",
            "shop.weapons.sword": "Iron Sword",
          });
          connState.data = withNewKey;
          syncer.sync();
          expect(syncer.i18nPreviewErrors.size).toBe(0);
          expect(reported).toEqual([]);
          expect(editApp.get(Texts).message("shop.weapons.sword")).toBe("Iron Sword");

          // Delete both custom data file and translation catalog from session `data`:
          // custom file invokes `remove`, and translation catalog clears to `{}` (falls back to source, NOT "Saved Fork"!).
          const nextData = new Map(connState.data);
          nextData.delete("assets/level.map.json");
          nextData.delete("locales/en.messages");
          connState.data = nextData;
          syncer.sync();
          expect(removed).toEqual(["level.map.json"]);
          expect(editApp.get(Texts).t("weapon.fork.name")).toBe("餐叉");

          // A subsequent `contentSnapshot` update MUST NOT pour the deleted translation back in!
          editor.contentSnapshot = {
            state: {
              ...snapshot,
              bridgeContractHash: "h2",
            },
          };
          syncer.sync();
          expect(editApp.get(Texts).t("weapon.fork.name")).toBe("餐叉");

          // Broken ICU draft MUST surface explicit preview error via `report` & `i18nPreviewErrors`.
          const brokenData = new Map(connState.data);
          brokenData.set("locales/en.messages", {
            "weapon.fork.name": "{unclosed",
          });
          connState.data = brokenData;
          syncer.sync();
          expect(syncer.i18nPreviewErrors.has("locales/en.messages")).toBe(true);
          expect(reported.some((m) => m.includes("locales/en.messages"))).toBe(true);
        }),
      ),
    );
  });
});

describe("CodeUsagesDialog discriminated union state machine", () => {
  test("ignores stale async resolutions/errors from superseded or closed requests", () => {
    let state: UsagesState = { status: "closed" };
    state = reduceUsagesState(state, {
      type: "open-component",
      requestId: 1,
      revision: 10,
      label: "Sprite",
    });
    expect(state).toEqual({
      status: "loading",
      kind: "component",
      requestId: 1,
      revision: 10,
      label: "Sprite",
    });

    // User opens another component before request #1 resolves.
    state = reduceUsagesState(state, {
      type: "open-component",
      requestId: 2,
      revision: 11,
      label: "Transform",
    });

    // Stale completion & stale rejection for request #1 MUST be ignored.
    const afterStaleResolve = reduceUsagesState(state, {
      type: "resolve-component",
      requestId: 1,
      revision: 10,
      locations: [{ file: "src/old.ts", line: 1, column: 1 }],
    });
    expect(afterStaleResolve).toBe(state);

    const afterStaleReject = reduceUsagesState(state, {
      type: "reject",
      requestId: 1,
      revision: 10,
      message: "old failure",
    });
    expect(afterStaleReject).toBe(state);

    // Matching request #2 resolves cleanly.
    state = reduceUsagesState(state, {
      type: "resolve-component",
      requestId: 2,
      revision: 11,
      locations: [{ file: "src/move.ts", line: 8, column: 3 }],
    });
    expect(state.status).toBe("ready");
    if (state.status === "ready" && state.kind === "component") {
      expect(state.locations).toHaveLength(1);
    }

    // Closing drops late completions for any in-flight request.
    state = reduceUsagesState(state, {
      type: "open-component",
      requestId: 3,
      revision: 12,
      label: "Health",
    });
    state = reduceUsagesState(state, { type: "close" });
    expect(
      reduceUsagesState(state, {
        type: "resolve-component",
        requestId: 3,
        revision: 12,
        locations: [{ file: "src/hp.ts", line: 2, column: 1 }],
      }),
    ).toEqual({ status: "closed" });

    // Opening a table/message target moves straight into `ready` (`kind: "target"`).
    state = reduceUsagesState(state, {
      type: "open-target",
      requestId: 4,
      revision: 12,
      label: "weapons / fork",
      target: { kind: "table", table: "weapons", key: "fork" },
    });
    expect(state).toEqual({
      status: "ready",
      kind: "target",
      requestId: 4,
      revision: 12,
      label: "weapons / fork",
      target: { kind: "table", table: "weapons", key: "fork" },
    });

    // Opening a table column moves straight into `ready` (`kind: "column"`).
    state = reduceUsagesState(state, {
      type: "open-column",
      requestId: 5,
      revision: 12,
      label: "weapons.damage",
      table: "weapons",
      column: "damage",
    });
    expect(state).toEqual({
      status: "ready",
      kind: "column",
      requestId: 5,
      revision: 12,
      label: "weapons.damage",
      table: "weapons",
      column: "damage",
    });
  });
});

describe("cross-file diagnostics, cell focus, findDataKind, and NumberField IME guard", () => {
  test("reports broken col.ref, col.message, Text2D missing params/out-of-range dates, and unknown translation keys", () => {
    const Text2D = defineComponent("Text2D", {
      text: f64(0),
      message: bool(false),
      params: f64(0),
    });
    const registry = new ComponentRegistry().register(Text2D, {
      fields: {
        text: { asset: "string" },
        params: { asset: "string" },
      },
    });

    const meta: ContentMeta = {
      tables: [
        {
          name: "weapons",
          file: "tables/weapons.csv",
          subpackage: null,
          boundToNameList: false,
          columns: [
            { name: "id", kind: "id", optional: false },
            { name: "name_key", kind: "message", optional: false },
            { name: "upgrade_to", kind: "ref", optional: true, refTable: "weapons" },
          ],
        },
      ],
      i18n: {
        dir: "locales",
        source: "zh-CN",
        sourceFile: "locales/zh-CN.messages",
        locales: ["en"],
        files: {
          "zh-CN": "locales/zh-CN.messages",
          en: "locales/en.messages",
        },
        targetOverlays: {},
      },
    };

    const data = new Map<string, DataRoot>([
      [
        "locales/zh-CN.messages",
        {
          "weapon.fork.name": "餐叉",
          "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
          "event.date": "日期：{at, date, short}",
        },
      ],
      [
        "locales/en.messages",
        {
          "ghost.key": "Unknown key",
        },
      ],
      [
        "tables/weapons.csv",
        {
          fork: {
            $row: 1,
            name_key: "hud.eggs", // param mismatch: col expects no params, message needs count
            upgrade_to: "missing-weapon", // broken col.ref
          },
        },
      ],
    ]);

    const documents = new Map<string, SourceDocument>([
      [
        "scenes/main.scene",
        {
          entities: {
            a: { Text2D: { message: true, text: "hud.eggs", params: "" } }, // missing count
            b: { Text2D: { message: true, text: "event.date", params: '{"at":9e15}' } }, // out-of-range Date (> 8.64e15)
            c: { Text2D: { message: true, text: "missing.msg", params: "" } }, // unknown key
          },
        },
      ],
    ]);

    const problems = computeCrossFileDiagnostics({ documents, data, registry, meta });
    expect(problems.some((p) => p.file === "locales/en.messages" && p.path === "/ghost.key")).toBe(
      true,
    );
    expect(
      problems.some(
        (p) =>
          p.file === "tables/weapons.csv" &&
          p.path === "/fork/upgrade_to" &&
          p.message.includes("missing-weapon"),
      ),
    ).toBe(true);
    expect(
      problems.some(
        (p) =>
          p.file === "tables/weapons.csv" &&
          p.path === "/fork/name_key" &&
          p.message.includes("hud.eggs"),
      ),
    ).toBe(true);
    expect(
      problems.some(
        (p) =>
          p.file === "scenes/main.scene" &&
          p.path === "/entities/a/Text2D/params" &&
          p.message.includes("count"),
      ),
    ).toBe(true);
    expect(
      problems.some(
        (p) =>
          p.file === "scenes/main.scene" &&
          p.path === "/entities/b/Text2D/params" &&
          p.message.toLowerCase().includes("date"),
      ),
    ).toBe(true);
    expect(
      problems.some(
        (p) =>
          p.file === "scenes/main.scene" &&
          p.path === "/entities/c/Text2D/text" &&
          p.message.includes("missing.msg"),
      ),
    ).toBe(true);

    expect(cellFocusFromPointer("/fork/upgrade_to")).toEqual({
      rowId: "fork",
      column: "upgrade_to",
    });
    expect(cellFocusFromPointer("/ghost.key")).toEqual({ rowId: "ghost.key" });

    // `missingInData` uses `findDataKind` (respects `matches(file)` filter).
    const restrictedKind: DataKind = {
      suffix: ".csv",
      matches: (file) => file.startsWith("tables/"),
      normalize: (raw) => raw as DataRoot,
      serialize: (d) => JSON.stringify(d),
      assets: () => [{ path: ["r1", "icon"], asset: "icons/missing.png" }],
    };
    expect(missingInData([restrictedKind], "tables/weapons.csv", {}, new Set())).toHaveLength(1);
    expect(missingInData([restrictedKind], "other/notes.csv", {}, new Set())).toHaveLength(0);
  });

  test("reports missing/unloaded col.ref target table and validates prefab-inherited Text2D message: true overrides", () => {
    const Text2D = defineComponent("Text2D", {
      text: f64(0),
      message: bool(false),
      params: f64(0),
    });
    const registry = new ComponentRegistry().register(Text2D, {
      fields: {
        text: { asset: "string" },
        params: { asset: "string" },
      },
    });
    const meta: ContentMeta = {
      tables: [
        {
          name: "enemies",
          file: "tables/enemies.csv",
          subpackage: null,
          boundToNameList: false,
          columns: [
            { name: "id", kind: "id", optional: false },
            { name: "weaponId", kind: "ref", optional: false, refTable: "weapons" },
          ],
        },
        {
          name: "weapons",
          file: "tables/weapons.csv",
          subpackage: null,
          boundToNameList: false,
          columns: [{ name: "id", kind: "id", optional: false }],
        },
      ],
      i18n: {
        dir: "locales",
        source: "zh-CN",
        sourceFile: "locales/zh-CN.messages",
        locales: [],
        files: { "zh-CN": "locales/zh-CN.messages" },
        targetOverlays: {},
      },
    };
    // `tables/weapons.csv` is intentionally missing/unloaded from `data`!
    const data = new Map<string, DataRoot>([
      ["tables/enemies.csv", { slime: { $row: 1, weaponId: "fork" } }],
      [
        "locales/zh-CN.messages",
        {
          "weapon.fork.name": "餐叉",
          "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
        },
      ],
    ]);
    // Prefab sets `message: true`; scene instance overrides ONLY `text` (to missing key) and `params` (to bad JSON).
    const documents = new Map<string, SourceDocument>([
      [
        "prefabs/label.prefab",
        {
          root: "title",
          entities: {
            title: {
              Text2D: { message: true, text: "weapon.fork.name", params: "" },
            },
            subtitle: {
              parent: "title",
              Text2D: { message: true, text: "hud.eggs", params: '{"count":1}' },
            },
          },
        },
      ],
      [
        "scenes/main.scene",
        {
          entities: {
            goodBanner: { prefab: "prefabs/label" },
            badBanner: {
              prefab: "prefabs/label",
              overrides: {
                title: { Text2D: { text: "missing.from.override" } },
              },
            },
            badParamsBanner: {
              prefab: "prefabs/label",
              overrides: {
                subtitle: { Text2D: { params: "{not-json" } },
              },
            },
          },
        },
      ],
    ]);

    const problems = computeCrossFileDiagnostics({ documents, data, registry, meta });
    // Missing/unloaded `col.ref` target table MUST emit an explicit error diagnostic.
    expect(
      problems.some(
        (p) =>
          p.file === "tables/enemies.csv" &&
          p.path === "/slime/weaponId" &&
          p.severity === "error" &&
          p.message.includes('target table "weapons" is missing or unloaded'),
      ),
    ).toBe(true);
    // Prefab-inherited `message: true` with scene root override `text: "missing.from.override"`.
    expect(
      problems.some(
        (p) =>
          p.file === "scenes/main.scene" &&
          p.path === "/entities/badBanner/overrides/title/Text2D/text" &&
          p.message.includes("missing.from.override"),
      ),
    ).toBe(true);
    // Prefab-inherited `message: true` with scene child override `params: "{not-json"`.
    expect(
      problems.some(
        (p) =>
          p.file === "scenes/main.scene" &&
          p.path === "/entities/badParamsBanner/overrides/subtitle/Text2D/params",
      ),
    ).toBe(true);
    // Unchanged `goodBanner` produces no spurious error.
    expect(problems.some((p) => p.path.includes("goodBanner"))).toBe(false);
  });

  test("NumberField arrow stepping is suppressed during IME composition", () => {
    expect(numberArrowSign({ key: "ArrowUp", isComposing: true }, false)).toBeNull();
    expect(
      numberArrowSign({ key: "ArrowDown", nativeEvent: { isComposing: true } }, false),
    ).toBeNull();
    expect(numberArrowSign({ key: "ArrowUp", keyCode: 229 }, false)).toBeNull();
    expect(numberArrowSign({ key: "ArrowUp", isComposing: false }, true)).toBeNull();
    expect(numberArrowSign({ key: "ArrowUp", isComposing: false }, false)).toBe(1);
    expect(numberArrowSign({ key: "ArrowDown", isComposing: false }, false)).toBe(-1);
  });

  test("client-derived DataKinds count table col.message/col.ref in dataRefs, detect table col.asset misses after late meta arrival, and deduplicate unknownReasons with line numbers", () => {
    const meta: ContentMeta = {
      tables: [
        {
          name: "lamps",
          file: "tables/lamps.csv",
          subpackage: null,
          boundToNameList: false,
          columns: [
            { name: "id", kind: "id", optional: false },
            { name: "nameKey", kind: "message", optional: false },
            { name: "tipKeys", kind: "list", optional: true, item: { kind: "message" } },
            { name: "icon", kind: "asset", optional: false, assetKind: "texture" },
            { name: "nextLamp", kind: "ref", optional: true, refTable: "lamps" },
          ],
        },
      ],
      i18n: {
        dir: "locales",
        source: "en",
        sourceFile: "locales/en.messages",
        locales: ["zh-CN"],
        files: {
          en: "locales/en.messages",
          "zh-CN": "locales/zh-CN.messages",
        },
        targetOverlays: {},
      },
    };

    const lampsData: DataRoot = {
      oil: {
        $row: 1,
        nameKey: "lamp.oil.name",
        tipKeys: ["lamp.oil.tip", "missing.list.msg"],
        icon: "icons/oil.png",
        nextLamp: "brazier",
      },
      brazier: {
        $row: 2,
        nameKey: "lamp.brazier.name",
        tipKeys: [],
        icon: "icons/missing.png",
        nextLamp: "",
      },
    };
    const data = new Map<string, DataRoot>([
      ["tables/lamps.csv", lampsData],
      [
        "locales/en.messages",
        {
          "lamp.oil.name": "Oil Lamp",
          "lamp.oil.tip": "Uses oil",
          "lamp.brazier.name": "Brazier",
          "unused.key": "Unused",
        },
      ],
      [
        "locales/zh-CN.messages",
        {
          "lamp.oil.name": "油灯",
          "lamp.brazier.name": "火盆",
          "unused.key": "未用文案",
        },
      ],
    ]);

    // First run `missingInData` with empty kinds (simulating boot before `/api/content/meta` loads),
    // then run again with derived kinds on the EXACT same `lampsData` reference: cache MUST NOT stay stale!
    expect(missingInData([], "tables/lamps.csv", lampsData, new Set(["icons/oil.png"]))).toEqual(
      [],
    );
    const derivedKinds = deriveContentDataKinds(meta);
    const assetProblems = missingInData(
      derivedKinds,
      "tables/lamps.csv",
      lampsData,
      new Set(["icons/oil.png"]),
    );
    expect(assetProblems).toHaveLength(1);
    expect(assetProblems[0]).toMatchObject({
      file: "tables/lamps.csv",
      path: "/brazier/icon",
    });

    const refs = computeContentReferencesState({
      documents: new Map(),
      data,
      registry: new ComponentRegistry(),
      dataKinds: derivedKinds,
      snapshot: {
        status: "unknown-code",
        revision: 2,
        epoch: 1,
        fileHashes: {},
        messagesCoverage: "unknown-code",
        tablesCoverage: {},
        sites: [],
        unknownReasons: [
          {
            scope: "messages",
            kind: "method-escape",
            file: "src/ui.ts",
            location: { file: "src/ui.ts", line: 14, column: 9 },
            message: 'Destructuring "t" unbinds i18n method',
          },
          {
            scope: "messages",
            kind: "method-escape",
            file: "src/ui.ts",
            location: { file: "src/ui.ts", line: 14, column: 9 },
            message: 'Destructuring "t" unbinds i18n method',
          },
          {
            scope: "messages",
            kind: "method-escape",
            file: "src/ui.ts",
            location: { file: "src/ui.ts", line: 27, column: 5 },
            message: 'Destructuring "t" unbinds i18n method',
          },
        ],
        missingMessageKeys: [],
      },
      extraTableNames: ["lamps"],
    });

    // `lamp.brazier.name` is referenced by `tables/lamps.csv` row `brazier.nameKey`
    const brazierMsg = refs.get({ kind: "message", key: "lamp.brazier.name" });
    expect(brazierMsg.totalCount).toBe(1);
    expect(brazierMsg.dataRefs).toEqual([
      {
        target: { kind: "message", key: "lamp.brazier.name" },
        file: "tables/lamps.csv",
        path: ["brazier", "nameKey"],
        label: "lamps#brazier.nameKey",
      },
    ]);

    // Cross-table / self-table `col.ref` counts `oil.nextLamp -> brazier`
    const brazierRow = refs.get({ kind: "table", table: "lamps", key: "brazier" });
    expect(brazierRow.totalCount).toBe(1);
    expect(brazierRow.dataRefs).toEqual([
      {
        target: { kind: "table", table: "lamps", key: "brazier" },
        file: "tables/lamps.csv",
        path: ["oil", "nextLamp"],
        label: "lamps#oil.nextLamp",
      },
    ]);

    // Translation entries in `zh-CN.messages` MUST NOT inflate business usage count of unused keys!
    const unusedMsg = refs.get({ kind: "message", key: "unused.key" });
    expect(unusedMsg.totalCount).toBe(0);
    expect(unusedMsg.dataRefs).toEqual([]);

    // `col.list(col.message())` (parameterless, `item.kind === "message"`) MUST be counted in `dataRefs`
    // AND checked by `computeCrossFileDiagnostics`!
    const oilTipMsg = refs.get({ kind: "message", key: "lamp.oil.tip" });
    expect(oilTipMsg.totalCount).toBe(1);
    expect(oilTipMsg.dataRefs[0]?.label).toBe("lamps#oil.tipKeys");
    const listMsgProblems = computeCrossFileDiagnostics({
      documents: new Map(),
      data,
      registry: new ComponentRegistry(),
      meta,
    });
    expect(
      listMsgProblems.some(
        (p) =>
          p.file === "tables/lamps.csv" &&
          p.path === "/oil/tipKeys" &&
          p.message.includes("missing.list.msg"),
      ),
    ).toBe(true);

    // `unknownReasons` includes `:line` and deduplicates identical locations.
    expect(
      unknownReasonsForTarget(refs.snapshot, { kind: "message", key: "lamp.brazier.name" }),
    ).toEqual([
      'src/ui.ts:14: Destructuring "t" unbinds i18n method',
      'src/ui.ts:27: Destructuring "t" unbinds i18n method',
    ]);
  });

  test("local draft guards defer server reload until cleared, initial contentState failure blocks PlayRun snapshot, buildId mismatch triggers ReloadGate, and built-in dataFile remove clears runtime state", async () => {
    // 1. `ContentStateSync` owns a single atomic store, blocks `requireContent()` on pending/error,
    //    recovers on retry, and routes `buildId` mismatches to `onBuildMismatch` without mutating state.
    let failNext = true;
    let servedBuildId = "build-1";
    let buildMismatches = 0;
    const errors: unknown[] = [];
    const sync = new ContentStateSync(
      async () => {
        if (failNext) throw new Error("network offline");
        return {
          buildId: servedBuildId,
          version: servedBuildId === "build-1" ? 3 : 4,
          meta: { tables: [], i18n: null },
          snapshot: {
            bridgeContractHash: servedBuildId === "build-1" ? "h3" : "h4",
            mainTables: {},
            subpackageTables: {},
            runtimeTables: {},
            sourceLocale: null,
            sourceCatalog: null,
            localeCatalogs: {},
            localePayloads: {},
            runtimeMessages: {},
            subpackages: {},
          },
        };
      },
      (err) => errors.push(err),
      {
        buildId: "build-1",
        onBuildMismatch: () => {
          buildMismatches += 1;
        },
      },
    );

    expect(() => sync.requireContent()).toThrow();
    await sync.refresh();
    expect(sync.state.state.status).toBe("error");
    expect(errors).toHaveLength(1);
    expect(() => sync.requireSnapshot()).toThrow(/network offline/);

    failNext = false;
    await sync.refresh();
    expect(sync.state.state.status).toBe("ready");
    expect(sync.requireContent().snapshot.bridgeContractHash).toBe("h3");
    expect(sync.snapshot.state.bridgeContractHash).toBe("h3");

    // Server publishes `build-2`: `ContentStateSync` MUST trigger `onBuildMismatch` and REFUSE
    // to write the incompatible `h4` snapshot into the old page's atomic state!
    servedBuildId = "build-2";
    await sync.refresh();
    expect(buildMismatches).toBe(1);
    expect(sync.snapshot.state.bridgeContractHash).toBe("h3");

    // 1b. Strict Effect Schema validation in `ContentStateSync` rejects truncated/malformed payloads:
    //     initial bad payload NEVER enters `ready`; subsequent bad payload preserves `lastValid` and stays retryable.
    let nextPayload: unknown = {
      version: 2,
      buildId: "build-1",
      meta: { tables: [], i18n: null },
      snapshot: {},
    };
    const schemaErrors: unknown[] = [];
    const strictSync = new ContentStateSync(
      async () => nextPayload,
      (err) => schemaErrors.push(err),
      { buildId: "build-1" },
    );
    await strictSync.refresh();
    expect(strictSync.state.state.status).toBe("error");
    expect(schemaErrors).toHaveLength(1);
    expect(() => strictSync.requireContent()).toThrow(/invalid \/api\/content\/state payload/);

    // Valid response transitions to `ready`.
    const validResponse = {
      buildId: "build-1",
      version: 2,
      meta: { tables: [], i18n: null },
      snapshot: {
        bridgeContractHash: "h2",
        mainTables: { weapons: { fork: { id: "fork", damage: 38 } } },
        subpackageTables: {},
        runtimeTables: { weapons: [{ id: "fork", damage: 38 }] },
        sourceLocale: "zh-CN",
        sourceCatalog: compileCatalog({
          "weapon.fork.name": "餐叉",
          "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
        }),
        localeCatalogs: {},
        localePayloads: {},
        runtimeMessages: { "zh-CN": { "weapon.fork.name": "餐叉" } },
        subpackages: {},
      },
    };
    nextPayload = validResponse;
    await strictSync.refresh();
    expect(strictSync.state.state.status).toBe("ready");
    expect(strictSync.requireContent().snapshot.bridgeContractHash).toBe("h2");

    // Malformed payloads (empty buildId, negative version, bad snapshot field types) fail validation
    // while preserving `lastValid` and remaining retryable.
    for (const bad of [
      { ...validResponse, buildId: "" },
      { ...validResponse, version: -1 },
      { ...validResponse, snapshot: { ...validResponse.snapshot, mainTables: "corrupt" } },
      {
        ...validResponse,
        snapshot: { ...validResponse.snapshot, sourceCatalog: { bad: [99, "nope"] } },
      },
    ]) {
      nextPayload = bad;
      await strictSync.refresh();
      expect(strictSync.state.state.status).toBe("error");
      expect(strictSync.requireContent().snapshot.bridgeContractHash).toBe("h2");
    }

    // Retry with valid newer version recovers cleanly to `ready`.
    nextPayload = {
      ...validResponse,
      version: 3,
      snapshot: { ...validResponse.snapshot, bridgeContractHash: "h3" },
    };
    await strictSync.refresh();
    expect(strictSync.state.state.status).toBe("ready");
    expect(strictSync.requireContent().snapshot.bridgeContractHash).toBe("h3");

    // 2. `ReloadGate` defers `requestReload()` while a local draft guard is active, then flushes on clear.
    let reloads = 0;
    const gate = new ReloadGate();
    gate.setHandler(() => {
      reloads += 1;
    });
    let hasDraft = true;
    const releaseGuard = gate.registerGuard(() => hasDraft);
    gate.requestReload();
    expect(reloads).toBe(0);
    expect(gate.pendingReload.state.pending).toBe(true);
    hasDraft = false;
    gate.notifyChanged();
    expect(reloads).toBe(1);
    expect(gate.pendingReload.state.pending).toBe(false);
    releaseGuard();

    // 3. `followCode` reconnects after disconnect: same `buildId` triggers resync; newer `buildId` triggers reload without feeding incompatible data!
    const sockets: {
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: () => void;
      close: () => void;
    }[] = [];
    let contentRefreshes = 0;
    let reloadSignals = 0;
    const shell = new Store<{ code: { readonly error: string | null } | null }>({ code: null });
    await withPatchedGlobals({ location: { href: "http://localhost:4310/" } }, async () => {
      const stop = followCode(shell, {
        buildId: "build-1",
        onContentUpdated: () => {
          contentRefreshes += 1;
        },
        onReload: () => {
          reloadSignals += 1;
        },
        baseRetryMs: 15,
        maxRetryMs: 30,
        createSocket: () => {
          const sock = { close: () => {} };
          sockets.push(sock);
          return sock as unknown as WebSocket;
        },
      });
      expect(sockets).toHaveLength(1);
      sockets[0]!.onopen?.();
      sockets[0]!.onmessage?.({ data: JSON.stringify({ buildId: "build-1" }) });
      expect(contentRefreshes).toBe(0); // first open does not double-fetch

      // Reconnect with SAME `buildId` triggers content resync.
      sockets[0]!.onclose?.();
      await Bun.sleep(40);
      expect(sockets).toHaveLength(2);
      sockets[1]!.onopen?.();
      sockets[1]!.onmessage?.({ data: JSON.stringify({ buildId: "build-1" }) });
      expect(contentRefreshes).toBe(1);
      expect(reloadSignals).toBe(0);

      // Reconnect after a missed reload (`build-2`) triggers `onReload` and MUST NOT call `onContentUpdated`!
      sockets[1]!.onclose?.();
      await Bun.sleep(40);
      expect(sockets).toHaveLength(3);
      sockets[2]!.onopen?.();
      sockets[2]!.onmessage?.({ data: JSON.stringify({ buildId: "build-2" }) });
      expect(reloadSignals).toBe(1);
      expect(contentRefreshes).toBe(1);
      stop();
    });

    // 4. Built-in `remove` handlers clear real runtime `Tilemaps` & `Paths` state (no stale content read back).
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const platform = stubPlatform();
          const app = yield* buildApp(
            createApp()
              .use(assetsPlugin)
              .use(transformPlugin)
              .use(pathPlugin({ files: platform }))
              .use(tilemapPlugin({ files: platform })),
          ).pipe(Effect.provideService(Platform, platform));

          // Tilemap: load -> spawn TileLayer -> `removeMap` clears map & `tryLayer` & bounds without throwing `0 layers`,
          // then `applyMap` restores normal reads!
          const shownMaps = new ShownMaps({} as EditorService);
          const tilemaps = app.get(Tilemaps);
          tilemaps.replaceTileSet("maps/tiles.tileset.json", {
            grid: { shape: "square", width: 16, height: 16 },
            sources: { 1: { columns: 4, rows: 4 } },
          });
          const mapDoc = {
            layers: [
              {
                name: "floor",
                tileset: "maps/tiles.tileset.json",
                chunks: { "0,0": ["1:0,0"] },
              },
            ],
          } as unknown as DataRoot;
          shownMaps.applyMap(app, "maps/level.map.json", mapDoc);
          const mapHandle = tilemaps.file("maps/level.map.json");
          const [tileEntity] = spawnTilemap(app, { map: mapHandle }).layers;
          app.step();
          expect(tilemaps.map(mapHandle)?.layers).toHaveLength(1);
          expect(tilemaps.tryLayer(tileEntity!)).toBeDefined();
          expect(tileLayerBounds.rect?.({ app } as never, tileEntity!)).not.toBeNull();
          expect(tileLayerBounds.hit?.({ app } as never, tileEntity!, 8, 8)).toBe(true);

          shownMaps.removeMap(app, "maps/level.map.json");
          expect(tilemaps.map(mapHandle)).toBeUndefined();
          expect(tilemaps.tryLayer(tileEntity!)).toBeUndefined();
          expect(tileLayerBounds.rect?.({ app } as never, tileEntity!)).toBeNull();
          expect(tileLayerBounds.hit?.({ app } as never, tileEntity!, 8, 8)).toBe(false);
          app.step();
          expect(tilemaps.tryLayer(tileEntity!)).toBeUndefined();

          shownMaps.applyMap(app, "maps/level.map.json", mapDoc);
          expect(tilemaps.map(mapHandle)?.layers).toHaveLength(1);
          expect(tilemaps.tryLayer(tileEntity!)).toBeDefined();
          expect(tileLayerBounds.hit?.({ app } as never, tileEntity!, 8, 8)).toBe(true);

          // Paths: load path onto entity, confirm `curveForEntity` & stepping work, then `removePath` clears them
          // without throwing, and `replacePath` restores them!
          const paths = app.get(Paths);
          const pathHandle = paths.replacePath("paths/patrol.path.json", {
            points: [
              { x: 0, y: 0 },
              { x: 100, y: 0 },
            ],
          });
          const entity = app.world.spawn();
          addTransform(app.world, entity);
          app.world.add(entity, PathFollow, { path: pathHandle, speed: 60 });
          app.world.flush();
          const fakeShown = {
            app,
            editor: {
              document: { kind: "none" as const },
              connection: { state: { data: new Map() } },
              assetFileOf: (p: string) => `assets/${p}`,
            },
            pixel: 1,
            selection: [],
          };
          expect(curveForEntity(fakeShown as never, entity)).not.toBeNull();
          paths.removePath("paths/patrol.path.json");
          expect(paths.tryCurve(pathHandle)).toBeUndefined();
          expect(curveForEntity(fakeShown as never, entity)).toBeNull();
          app.step();
          paths.replacePath("paths/patrol.path.json", {
            points: [
              { x: 0, y: 0 },
              { x: 100, y: 0 },
            ],
          });
          expect(curveForEntity(fakeShown as never, entity)).not.toBeNull();
        }),
      ),
    );
  });
});
