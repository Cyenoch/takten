import { DataReader, assetsPlugin, type DataFiles } from "@takten/assets";
import { AppBuilder, buildApp } from "@takten/core";
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber } from "effect";

import {
  Tables,
  buildMainTableEntrySnapshot,
  buildMainTableSnapshot,
  extractTableRowIds,
  readInt,
  readList,
  readNonEmpty,
  readNumber,
  readOneOf,
  readString,
  restoreMainTableRows,
  tablesPlugin,
  type MainConstantsTableRef,
  type MainTableSnapshot,
  type SubpackageTableRef,
  type TablesApi,
  defineMainCompositeTable,
  defineMainConstantsTable,
  defineMainGroupedTable,
  defineMainTable,
  defineSubpackageCompositeTable,
  defineSubpackageConstantsTable,
  defineSubpackageGroupedTable,
  defineSubpackageTable,
} from "./index";

type WeaponId = "pepper-mill" | "fork";
interface WeaponRow {
  readonly id: WeaponId;
  readonly damage: number;
  readonly cooldown: number;
}

const WEAPON_IDS = ["pepper-mill", "fork"] as const satisfies readonly WeaponId[];
const weapons = defineMainTable<WeaponId, WeaponRow>({
  name: "weapons",
  schemaHash: "4a18f2b0",
  ids: WEAPON_IDS,
});

type DialogueId = "intro-1" | "intro-2";
const DIALOGUE_IDS = ["intro-1", "intro-2"] as const satisfies readonly DialogueId[];
const VALID_MSG_KEYS = ["dlg.intro.1", "dlg.intro.2"] as const;
const VALID_TAGS = ["story", "boss"] as const;

interface DialogueRow {
  readonly id: DialogueId;
  readonly speaker: string;
  readonly line_key: (typeof VALID_MSG_KEYS)[number];
  readonly weight: number;
  readonly tags: readonly (typeof VALID_TAGS)[number][];
}

const dialogues: SubpackageTableRef<DialogueId, DialogueRow> = defineSubpackageTable({
  name: "dialogues_ch2",
  path: "@table/dialogues_ch2.json",
  subpackage: "chapter2",
  schemaHash: "9c41e0a7",
  expectedIds: DIALOGUE_IDS,
  readRow: (r) => {
    r.only("id", "speaker", "line_key", "weight", "tags");
    return {
      id: r.at("id").oneOf(DIALOGUE_IDS),
      speaker: readNonEmpty(r.at("speaker")),
      line_key: r.at("line_key").oneOf(VALID_MSG_KEYS),
      weight: readNumber(r.at("weight"), { exclusiveMin: 0, max: 100 }),
      tags: readList(r.at("tags"), (item) => item.oneOf(VALID_TAGS), { unique: true }),
    };
  },
});

const defaultMainData: MainTableSnapshot = {
  weapons: {
    "pepper-mill": { id: "pepper-mill", damage: 24, cooldown: 0.45 },
    fork: { id: "fork", damage: 38, cooldown: 0.8 },
  },
};

describe("MainTableRef contract and multi-App isolation", () => {
  test("MainTableRef exposes no defaultRows at compile time or runtime", () => {
    // @ts-expect-error MainTableRef must not expose defaultRows
    const forbidden = weapons.defaultRows;
    expect(forbidden).toBeUndefined();
    expect("defaultRows" in weapons).toBe(false);
    expect(Object.isFrozen(weapons)).toBe(true);
    expect(Object.isFrozen(weapons.ids)).toBe(true);
  });

  test("simultaneous EditView and PlayRun Apps maintain completely isolated Tables snapshots", async () => {
    let editSnapshot: MainTableSnapshot = {
      weapons: {
        "pepper-mill": { id: "pepper-mill", damage: 24, cooldown: 0.45 },
        fork: { id: "fork", damage: 38, cooldown: 0.8 },
      },
    };
    const frozenPlaySnapshot: MainTableSnapshot = {
      weapons: {
        "pepper-mill": { id: "pepper-mill", damage: 24, cooldown: 0.45 },
        fork: { id: "fork", damage: 38, cooldown: 0.8 },
      },
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const editApp = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(tablesPlugin({ mainData: () => editSnapshot })),
          );
          const playApp = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(tablesPlugin({ mainData: frozenPlaySnapshot })),
          );

          const editTables = editApp.get(Tables);
          const playTables = playApp.get(Tables);

          expect(editTables.get(weapons, "fork").damage).toBe(38);
          // @ts-expect-error NoInfer<Id> must reject unknown row IDs at compile time
          expect(() => editTables.get(weapons, "missing")).toThrow();
          expect(playTables.get(weapons, "fork").damage).toBe(38);
          expect(editTables.ids(weapons)).toEqual(["pepper-mill", "fork"]);
          expect(editTables.all(weapons).map((r) => r.id)).toEqual(["pepper-mill", "fork"]);

          // Swap EditView preview snapshot without touching PlayRun.
          editSnapshot = {
            weapons: {
              "pepper-mill": { id: "pepper-mill", damage: 99, cooldown: 0.2 },
              fork: { id: "fork", damage: 77, cooldown: 0.5 },
            },
          };

          expect(editTables.get(weapons, "fork").damage).toBe(77);
          expect(editTables.get(weapons, "pepper-mill").damage).toBe(99);
          // PlayRun snapshot stays completely frozen and isolated.
          expect(playTables.get(weapons, "fork").damage).toBe(38);
          expect(playTables.get(weapons, "pepper-mill").damage).toBe(24);
          expect(Object.isFrozen(playTables.get(weapons, "fork"))).toBe(true);
        }),
      ),
    );
  });
});

describe("Subpackage table loading via AssetsApi.setLoader", () => {
  test("calls loadSubpackage before fetchText, reorders wire rows to expectedIds order, freezes rows, and supports sync reads", async () => {
    const events: string[] = [];
    // Deliberately deliver rows in reverse order vs DIALOGUE_IDS ["intro-1", "intro-2"].
    const validPayload = JSON.stringify({
      v: 1,
      table: "dialogues_ch2",
      schemaHash: "9c41e0a7",
      rows: [
        { id: "intro-2", speaker: "Egg", line_key: "dlg.intro.2", weight: 20, tags: ["boss"] },
        { id: "intro-1", speaker: "Chef", line_key: "dlg.intro.1", weight: 10, tags: ["story"] },
      ],
    });

    const files: DataFiles = {
      fetchText: (path) =>
        Effect.sync(() => {
          events.push(`fetch:${path}`);
          return validPayload;
        }),
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                files,
                loadSubpackage: (name) =>
                  Effect.sync(() => {
                    events.push(`subpkg:${name}`);
                  }),
              }),
            ),
          );
          const tables = app.get(Tables);

          expect(tables.isLoaded(dialogues)).toBe(false);
          expect(() => tables.get(dialogues, "intro-1")).toThrow(/tables\.load/);

          const loaded = yield* tables.load(dialogues);
          expect(events).toEqual(["subpkg:chapter2", "fetch:@table/dialogues_ch2.json"]);
          expect(tables.isLoaded(dialogues)).toBe(true);
          expect(loaded.get("intro-1").speaker).toBe("Chef");
          expect(tables.get(dialogues, "intro-2").line_key).toBe("dlg.intro.2");
          expect(tables.byId(dialogues)["intro-1"].weight).toBe(10);
          expect(tables.all(dialogues).length).toBe(2);
          // LoadedTable ids and all strictly follow generated expectedIds order even when wire rows were reversed.
          expect(loaded.ids).toEqual(["intro-1", "intro-2"]);
          expect(loaded.all.map((r) => r.id)).toEqual(["intro-1", "intro-2"]);
          expect(tables.ids(dialogues)).toEqual(["intro-1", "intro-2"]);
          expect(Object.isFrozen(loaded)).toBe(true);
          expect(Object.isFrozen(loaded.all)).toBe(true);
          expect(Object.isFrozen(loaded.get("intro-1"))).toBe(true);
          expect(Object.isFrozen(loaded.get("intro-1").tags)).toBe(true);
        }),
      ),
    );
  });

  test("rejects cross-package spoofed payload without polluting Assets cache, allowing retry to succeed", async () => {
    let serveSpoofed = true;
    const spoofedPayload = JSON.stringify({
      v: 1,
      table: "other_table",
      schemaHash: "9c41e0a7",
      rows: [
        { id: "intro-1", speaker: "Chef", line_key: "dlg.intro.1", weight: 10, tags: ["story"] },
        { id: "intro-2", speaker: "Egg", line_key: "dlg.intro.2", weight: 20, tags: ["boss"] },
      ],
    });
    const realPayload = JSON.stringify({
      v: 1,
      table: "dialogues_ch2",
      schemaHash: "9c41e0a7",
      rows: [
        { id: "intro-1", speaker: "Chef", line_key: "dlg.intro.1", weight: 10, tags: ["story"] },
        { id: "intro-2", speaker: "Egg", line_key: "dlg.intro.2", weight: 20, tags: ["boss"] },
      ],
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                loadSubpackage: () => Effect.void,
                files: {
                  fetchText: () => Effect.sync(() => (serveSpoofed ? spoofedPayload : realPayload)),
                },
              }),
            ),
          );
          const tables = app.get(Tables);

          const firstExit = yield* Effect.exit(tables.load(dialogues));
          expect(Exit.isFailure(firstExit)).toBe(true);
          // Cache must remain clean (not polluted with spoofed payload).
          expect(tables.isLoaded(dialogues)).toBe(false);
          expect(() => tables.get(dialogues, "intro-1")).toThrow();

          // Once the server returns the genuine payload, retry succeeds cleanly.
          serveSpoofed = false;
          const loaded = yield* tables.load(dialogues);
          expect(loaded.get("intro-1").speaker).toBe("Chef");
          expect(tables.isLoaded(dialogues)).toBe(true);
        }),
      ),
    );
  });

  test("rejects invalid message key, schemaHash mismatch, duplicate id, missing expected id, and cell bounds", async () => {
    const cases: { readonly name: string; readonly payload: unknown; readonly match: RegExp }[] = [
      {
        name: "bad version",
        payload: { v: 2, table: "dialogues_ch2", schemaHash: "9c41e0a7", rows: [] },
        match: /from 1 to 1/,
      },
      {
        name: "schemaHash mismatch",
        payload: { v: 1, table: "dialogues_ch2", schemaHash: "deadbeef", rows: [] },
        match: /schemaHash mismatch/,
      },
      {
        name: "invalid message key",
        payload: {
          v: 1,
          table: "dialogues_ch2",
          schemaHash: "9c41e0a7",
          rows: [
            { id: "intro-1", speaker: "Chef", line_key: "dlg.unknown", weight: 10, tags: [] },
            { id: "intro-2", speaker: "Egg", line_key: "dlg.intro.2", weight: 10, tags: [] },
          ],
        },
        match: /line_key.*expected one of/,
      },
      {
        name: "exclusiveMin bound violation",
        payload: {
          v: 1,
          table: "dialogues_ch2",
          schemaHash: "9c41e0a7",
          rows: [
            { id: "intro-1", speaker: "Chef", line_key: "dlg.intro.1", weight: 0, tags: [] },
            { id: "intro-2", speaker: "Egg", line_key: "dlg.intro.2", weight: 10, tags: [] },
          ],
        },
        match: /weight.*expected a number > 0/,
      },
      {
        name: "duplicate row id",
        payload: {
          v: 1,
          table: "dialogues_ch2",
          schemaHash: "9c41e0a7",
          rows: [
            { id: "intro-1", speaker: "Chef", line_key: "dlg.intro.1", weight: 10, tags: [] },
            { id: "intro-1", speaker: "Egg", line_key: "dlg.intro.2", weight: 10, tags: [] },
          ],
        },
        match: /duplicate row id "intro-1"/,
      },
      {
        name: "missing expected row id",
        payload: {
          v: 1,
          table: "dialogues_ch2",
          schemaHash: "9c41e0a7",
          rows: [{ id: "intro-1", speaker: "Chef", line_key: "dlg.intro.1", weight: 10, tags: [] }],
        },
        match: /missing: intro-2/,
      },
      {
        name: "duplicate list item with unique: true",
        payload: {
          v: 1,
          table: "dialogues_ch2",
          schemaHash: "9c41e0a7",
          rows: [
            {
              id: "intro-1",
              speaker: "Chef",
              line_key: "dlg.intro.1",
              weight: 10,
              tags: ["story", "story"],
            },
            { id: "intro-2", speaker: "Egg", line_key: "dlg.intro.2", weight: 10, tags: [] },
          ],
        },
        match: /duplicate list item "story"/,
      },
    ];

    for (const tc of cases) {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              new AppBuilder().use(assetsPlugin).use(
                tablesPlugin({
                  mainData: defaultMainData,
                  loadSubpackage: () => Effect.void,
                  files: { fetchText: () => Effect.succeed(JSON.stringify(tc.payload)) },
                }),
              ),
            );
            const tables = app.get(Tables);
            const exit = yield* Effect.exit(tables.load(dialogues));
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              expect(String(exit.cause)).toMatch(tc.match);
            }
            expect(tables.isLoaded(dialogues)).toBe(false);
          }),
        ),
      );
    }
  });

  test("enforces exact ref identity on sync reads, rejects missing loadSubpackage, and rejects duplicate path binding", async () => {
    const alias = defineSubpackageTable({
      name: "dialogues_alias",
      path: dialogues.path,
      subpackage: "chapter2",
      schemaHash: "11111111",
      expectedIds: DIALOGUE_IDS,
      readRow: dialogues.readRow,
    });

    // Missing loadSubpackage must fail explicitly with TableLoadError without calling fetchText.
    let fetchedWithoutSubpackage = false;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                files: {
                  fetchText: () =>
                    Effect.sync(() => {
                      fetchedWithoutSubpackage = true;
                      return "{}";
                    }),
                },
              }),
            ),
          );
          const tables = app.get(Tables);
          const exit = yield* Effect.exit(tables.load(dialogues));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(String(exit.cause)).toMatch(/no loadSubpackage provider/);
          }
          expect(fetchedWithoutSubpackage).toBe(false);
        }),
      ),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                loadSubpackage: () => Effect.void,
                files: {
                  fetchText: () =>
                    Effect.succeed(
                      JSON.stringify({
                        v: 1,
                        table: "dialogues_ch2",
                        schemaHash: "9c41e0a7",
                        rows: [
                          {
                            id: "intro-1",
                            speaker: "Chef",
                            line_key: "dlg.intro.1",
                            weight: 10,
                            tags: [],
                          },
                          {
                            id: "intro-2",
                            speaker: "Egg",
                            line_key: "dlg.intro.2",
                            weight: 10,
                            tags: [],
                          },
                        ],
                      }),
                    ),
                },
              }),
            ),
          );
          const tables = app.get(Tables);
          yield* tables.load(dialogues);

          // Different descriptor sharing the same path must NOT pass sync isLoaded/get/byId/all/ids.
          expect(tables.isLoaded(dialogues)).toBe(true);
          expect(tables.isLoaded(alias)).toBe(false);
          expect(() => tables.get(alias, "intro-1")).toThrow(/not loaded/);
          expect(() => tables.byId(alias)).toThrow(/not loaded/);
          expect(() => tables.all(alias)).toThrow(/not loaded/);
          expect(() => tables.ids(alias)).toThrow(/not loaded/);

          const exit = yield* Effect.exit(tables.load(alias));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(String(exit.cause)).toMatch(/already bound/);
          }
        }),
      ),
    );

    // readInt rejects unsafe integers (> Number.MAX_SAFE_INTEGER).
    const unsafeIntRef = defineSubpackageTable<"a", { readonly id: "a"; readonly n: number }>({
      name: "nums",
      path: "@table/nums.json",
      subpackage: "pkg",
      schemaHash: "h1",
      expectedIds: ["a"] as const,
      readRow: (r) => {
        r.only("id", "n");
        return { id: r.at("id").oneOf(["a"] as const), n: readInt(r.at("n")) };
      },
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                loadSubpackage: () => Effect.void,
                files: {
                  fetchText: () =>
                    Effect.succeed(
                      JSON.stringify({
                        v: 1,
                        table: "nums",
                        schemaHash: "h1",
                        rows: [{ id: "a", n: 9007199254740992 }],
                      }),
                    ),
                },
              }),
            ),
          );
          const exit = yield* Effect.exit(app.get(Tables).load(unsafeIntRef));
          expect(Exit.isFailure(exit)).toBe(true);
        }),
      ),
    );
  });

  test("readString resets stateful RegExp lastIndex for /g and /y flags, and DataReader.has/at ignore prototype properties", () => {
    const globalRe = /a/g;
    const stickyRe = /a/y;

    for (let i = 0; i < 3; i++) {
      expect(readString(new DataReader("a", "test"), { pattern: globalRe })).toBe("a");
      expect(globalRe.lastIndex).toBe(0);
      expect(readString(new DataReader("a", "test"), { pattern: stickyRe })).toBe("a");
      expect(stickyRe.lastIndex).toBe(0);
    }

    const reader = new DataReader({ id: "row-1" }, "test");
    expect(reader.has("constructor")).toBe(false);
    expect(reader.has("toString")).toBe(false);
    expect(reader.at("constructor").value).toBeUndefined();
    expect(reader.optional("constructor", (r) => r.string(), "fallback")).toBe("fallback");
  });

  test("liveEdit mode reflects deleted and newly added main-table rows while strict runtime still enforces ref.ids", async () => {
    let liveSnapshot: MainTableSnapshot = {
      weapons: {
        "pepper-mill": { id: "pepper-mill", damage: 24, cooldown: 0.45 },
        fork: { id: "fork", damage: 38, cooldown: 0.8 },
      },
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const editApp = yield* buildApp(
            new AppBuilder()
              .use(assetsPlugin)
              .use(tablesPlugin({ mainData: () => liveSnapshot, liveEdit: true })),
          );
          const strictApp = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(tablesPlugin({ mainData: () => liveSnapshot })),
          );

          const editTables = editApp.get(Tables);
          const strictTables = strictApp.get(Tables);

          // Delete "pepper-mill" and add new live row "spoon".
          liveSnapshot = {
            weapons: {
              fork: { id: "fork", damage: 42, cooldown: 0.7 },
              spoon: { id: "spoon", damage: 15, cooldown: 0.3 },
            },
          };

          // EditView liveEdit keeps sibling reads working and exposes newly added rows.
          expect(editTables.isLoaded(weapons)).toBe(true);
          expect(editTables.get(weapons, "fork").damage).toBe(42);
          expect(() => editTables.get(weapons, "pepper-mill")).toThrow(/unknown row/);
          expect(editTables.ids(weapons) as readonly string[]).toEqual(["fork", "spoon"]);
          expect(editTables.all(weapons).map((r) => r.id) as readonly string[]).toEqual([
            "fork",
            "spoon",
          ]);
          expect((editTables.byId(weapons) as Record<string, WeaponRow>).spoon?.damage).toBe(15);

          // Strict runtime mode still rejects missing generated row IDs.
          expect(strictTables.isLoaded(weapons)).toBe(false);
          expect(() => strictTables.get(weapons, "fork")).toThrow(/missing expected row/);

          // Moving existing rows in liveEdit mode immediately reflects the live object key order ($row order).
          liveSnapshot = {
            weapons: {
              fork: { id: "fork", damage: 42, cooldown: 0.7 },
              "pepper-mill": { id: "pepper-mill", damage: 24, cooldown: 0.45 },
            },
          };
          expect(editTables.ids(weapons)).toEqual(["fork", "pepper-mill"]);
          expect(editTables.all(weapons).map((r) => r.id)).toEqual(["fork", "pepper-mill"]);
        }),
      ),
    );
  });

  test("in-flight first subpackage load honors invalidateSubpackage(path, nextPayload) and never caches stale fetch", async () => {
    const makePayload = (speaker1: string) =>
      JSON.stringify({
        v: 1,
        table: "dialogues_ch2",
        schemaHash: "9c41e0a7",
        rows: [
          {
            id: "intro-1",
            speaker: speaker1,
            line_key: "dlg.intro.1",
            weight: 10,
            tags: ["story"],
          },
          { id: "intro-2", speaker: "Chef", line_key: "dlg.intro.2", weight: 20, tags: ["boss"] },
        ],
      });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fetchStarted = yield* Deferred.make<void>();
          const releaseOldFetch = yield* Deferred.make<string>();

          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                loadSubpackage: () => Effect.void,
                files: {
                  fetchText: () =>
                    Effect.gen(function* () {
                      yield* Deferred.succeed(fetchStarted, undefined);
                      return yield* Deferred.await(releaseOldFetch);
                    }),
                },
              }),
            ),
          );

          const tables = app.get(Tables);
          const fiber = yield* Effect.forkChild(tables.load(dialogues));
          yield* Deferred.await(fetchStarted);

          // Hot update arrives BEFORE the initial fetch completes.
          tables.invalidateSubpackage(dialogues.path, makePayload("Hot New"));
          yield* Deferred.succeed(releaseOldFetch, makePayload("Stale Old"));

          const loaded = yield* Fiber.join(fiber);
          expect(loaded.get("intro-1").speaker).toBe("Hot New");
          expect(tables.get(dialogues, "intro-1").speaker).toBe("Hot New");
        }),
      ),
    );
  });

  test("in-flight first subpackage load honors invalidateSubpackage(path) eviction and re-fetches latest payload", async () => {
    const makePayload = (speaker1: string) =>
      JSON.stringify({
        v: 1,
        table: "dialogues_ch2",
        schemaHash: "9c41e0a7",
        rows: [
          {
            id: "intro-1",
            speaker: speaker1,
            line_key: "dlg.intro.1",
            weight: 10,
            tags: ["story"],
          },
          { id: "intro-2", speaker: "Chef", line_key: "dlg.intro.2", weight: 20, tags: ["boss"] },
        ],
      });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const firstFetchStarted = yield* Deferred.make<void>();
          const releaseFirstFetch = yield* Deferred.make<string>();
          let fetchCalls = 0;

          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                loadSubpackage: () => Effect.void,
                files: {
                  fetchText: () =>
                    Effect.gen(function* () {
                      fetchCalls += 1;
                      if (fetchCalls === 1) {
                        yield* Deferred.succeed(firstFetchStarted, undefined);
                        return yield* Deferred.await(releaseFirstFetch);
                      }
                      return makePayload("Fresh Re-Fetched");
                    }),
                },
              }),
            ),
          );

          const tables = app.get(Tables);
          const fiber = yield* Effect.forkChild(tables.load(dialogues));
          yield* Deferred.await(firstFetchStarted);

          // Eviction arrives BEFORE the initial fetch resolves -> stale fetch must be discarded and re-fetched.
          tables.invalidateSubpackage(dialogues.path);
          yield* Deferred.succeed(releaseFirstFetch, makePayload("Stale First"));

          const loaded = yield* Fiber.join(fiber);
          expect(fetchCalls).toBe(2);
          expect(loaded.get("intro-1").speaker).toBe("Fresh Re-Fetched");
          expect(tables.get(dialogues, "intro-1").speaker).toBe("Fresh Re-Fetched");
        }),
      ),
    );
  });

  test("liveEdit mainOrder preserves exact $row order for numeric primary keys ('10' -> '2')", async () => {
    const numRef = defineMainTable<"10" | "2", { readonly id: "10" | "2"; readonly power: number }>(
      {
        name: "levels",
        schemaHash: "num-hash",
        ids: ["10", "2"] as const,
      },
    );
    let liveSnapshot: MainTableSnapshot = {
      levels: {
        "10": { id: "10", power: 100 },
        "2": { id: "2", power: 20 },
      },
    };
    let liveOrder: Readonly<Record<string, readonly string[]>> = {
      levels: ["10", "2"],
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: () => liveSnapshot,
                mainOrder: () => liveOrder,
                liveEdit: true,
              }),
            ),
          );
          const tables = app.get(Tables);
          // JS Object.keys would sort "2" before "10", but mainOrder enforces exact ["10", "2"].
          expect(tables.ids(numRef)).toEqual(["10", "2"]);
          expect(tables.all(numRef).map((r) => r.id)).toEqual(["10", "2"]);

          // Reordering via mainOrder invalidates mainCache even if snapshot reference stays the same.
          liveOrder = { levels: ["2", "10"] };
          expect(tables.ids(numRef)).toEqual(["2", "10"]);
          expect(tables.all(numRef).map((r) => r.id)).toEqual(["2", "10"]);

          // Newly added key not yet in mainOrder is appended after explicit order.
          liveSnapshot = {
            levels: {
              "10": { id: "10", power: 100 },
              "2": { id: "2", power: 20 },
              "100": { id: "100", power: 999 },
            },
          };
          expect(tables.ids(numRef) as readonly string[]).toEqual(["2", "10", "100"]);
        }),
      ),
    );
  });

  test("stale in-flight fetchText failure is discarded when invalidateSubpackage(path, nextPayload) already published a valid payload", async () => {
    const makePayload = (speaker1: string) =>
      JSON.stringify({
        v: 1,
        table: "dialogues_ch2",
        schemaHash: "9c41e0a7",
        rows: [
          {
            id: "intro-1",
            speaker: speaker1,
            line_key: "dlg.intro.1",
            weight: 10,
            tags: ["story"],
          },
          { id: "intro-2", speaker: "Chef", line_key: "dlg.intro.2", weight: 20, tags: ["boss"] },
        ],
      });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fetchStarted = yield* Deferred.make<void>();
          const settleOldFetch = yield* Deferred.make<string, Error>();

          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                loadSubpackage: () => Effect.void,
                files: {
                  fetchText: () =>
                    Effect.gen(function* () {
                      yield* Deferred.succeed(fetchStarted, undefined);
                      return yield* Deferred.await(settleOldFetch);
                    }),
                },
              }),
            ),
          );

          const tables = app.get(Tables);
          const fiber = yield* Effect.forkChild(tables.load(dialogues));
          yield* Deferred.await(fetchStarted);

          // Valid newer payload arrives while the old fetch is still pending, then old fetch rejects.
          tables.invalidateSubpackage(dialogues.path, makePayload("Recovered Payload"));
          yield* Deferred.fail(settleOldFetch, new Error("stale network 404"));

          const loaded = yield* Fiber.join(fiber);
          expect(loaded.get("intro-1").speaker).toBe("Recovered Payload");
          expect(tables.get(dialogues, "intro-1").speaker).toBe("Recovered Payload");
        }),
      ),
    );
  });

  test("invalidateSubpackage hot-replaces loaded payloads and evicts for fresh reload via Assets loader", async () => {
    const makePayload = (speaker1: string) =>
      JSON.stringify({
        v: 1,
        table: "dialogues_ch2",
        schemaHash: "9c41e0a7",
        rows: [
          {
            id: "intro-1",
            speaker: speaker1,
            line_key: "dlg.intro.1",
            weight: 10,
            tags: ["story"],
          },
          { id: "intro-2", speaker: "Chef", line_key: "dlg.intro.2", weight: 20, tags: ["boss"] },
        ],
      });

    let currentDiskText = makePayload("Egg v1");
    let fetchCount = 0;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                loadSubpackage: () => Effect.void,
                files: {
                  fetchText: () =>
                    Effect.sync(() => {
                      fetchCount += 1;
                      return currentDiskText;
                    }),
                },
              }),
            ),
          );

          const tables = app.get(Tables);
          yield* tables.load(dialogues);
          expect(fetchCount).toBe(1);
          expect(tables.get(dialogues, "intro-1").speaker).toBe("Egg v1");

          // Hot-replace in place with valid payload.
          tables.invalidateSubpackage(dialogues.path, makePayload("Egg v2"));
          expect(tables.isLoaded(dialogues)).toBe(true);
          expect(tables.get(dialogues, "intro-1").speaker).toBe("Egg v2");

          // Invalid hot-replace throws and keeps previous cached entry intact.
          expect(() => tables.invalidateSubpackage(dialogues.path, "{bad json")).toThrow();
          expect(tables.get(dialogues, "intro-1").speaker).toBe("Egg v2");

          // Evict without payload -> not loaded until next tables.load re-fetches from files.
          currentDiskText = makePayload("Egg v3");
          tables.invalidateSubpackage(dialogues.path);
          expect(tables.isLoaded(dialogues)).toBe(false);
          expect(() => tables.get(dialogues, "intro-1")).toThrow(/not loaded/);

          yield* tables.load(dialogues);
          expect(fetchCount).toBe(2);
          expect(tables.isLoaded(dialogues)).toBe(true);
          expect(tables.get(dialogues, "intro-1").speaker).toBe("Egg v3");
        }),
      ),
    );
  });

  test("invalid pre-load invalidateSubpackage payload clears pendingChanges on parse failure so retry fetches fresh data", async () => {
    const validPayload = JSON.stringify({
      v: 1,
      table: "dialogues_ch2",
      schemaHash: "9c41e0a7",
      rows: [
        {
          id: "intro-1",
          speaker: "Recovered",
          line_key: "dlg.intro.1",
          weight: 10,
          tags: ["story"],
        },
        { id: "intro-2", speaker: "Chef", line_key: "dlg.intro.2", weight: 20, tags: ["boss"] },
      ],
    });
    let fetchCount = 0;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: defaultMainData,
                loadSubpackage: () => Effect.void,
                files: {
                  fetchText: () =>
                    Effect.sync(() => {
                      fetchCount += 1;
                      return validPayload;
                    }),
                },
              }),
            ),
          );

          const tables = app.get(Tables);
          // Poison pendingChanges BEFORE the first load with invalid JSON.
          tables.invalidateSubpackage(dialogues.path, "{invalid json");

          const firstExit = yield* Effect.exit(tables.load(dialogues));
          expect(Exit.isFailure(firstExit)).toBe(true);
          expect(fetchCount).toBe(0);

          // Subsequent retry must NOT re-parse the stale invalid payload; it fetches fresh text.
          const loaded = yield* tables.load(dialogues);
          expect(fetchCount).toBe(1);
          expect(loaded.get("intro-1").speaker).toBe("Recovered");
          expect(tables.get(dialogues, "intro-1").speaker).toBe("Recovered");
        }),
      ),
    );
  });
});

describe("Tables runtime service across custom single keys, composite keys, grouped tables, and constants", () => {
  test("supports main & subpackage queries for non-id/int keys, 2-col/3-col composite keys, ordered grouped tables, and typed constants", async () => {
    type FloorDepth = 10 | 2;
    interface FloorRow {
      readonly depth: FloorDepth;
      readonly boss: string;
    }
    const floors = defineMainTable<FloorDepth, FloorRow>({
      name: "floors",
      keyColumn: "depth",
      schemaHash: "fl-1",
      ids: [10, 2] as const,
    });

    type BeamId = "fork";
    interface BeamRow {
      readonly weapon_id: BeamId;
      readonly ticks: number;
    }
    const beams = defineMainTable<BeamId, BeamRow>({
      name: "weapon_beams",
      keyColumn: "weapon_id",
      schemaHash: "bm-1",
      ids: ["fork"] as const,
    });

    type TraitKey =
      | readonly ["classic", "stubborn", 1]
      | readonly ["classic", "stubborn", 2]
      | readonly ["classic", "swift", 1];
    type TraitSearch = readonly ["classic" | "quail", "stubborn" | "swift", number];
    interface TraitRow {
      readonly hero_id: "classic" | "quail";
      readonly trait: "stubborn" | "swift";
      readonly rank: number;
      readonly bonus: number;
    }
    const heroTraits = defineMainCompositeTable<TraitKey, TraitRow, TraitSearch>({
      name: "hero_traits",
      keyColumns: ["hero_id", "trait", "rank"],
      keyTypes: ["string", "string", "int"],
      schemaHash: "ht-1",
      keys: [
        ["classic", "stubborn", 1],
        ["classic", "stubborn", 2],
        ["classic", "swift", 1],
      ] as const,
    });

    type MoveGroupKey = readonly ["bone-crown" | "muffle-bell" | "sludge", number];
    interface MoveRow {
      readonly boss: "bone-crown" | "muffle-bell" | "sludge";
      readonly phase: number;
      readonly kind: string;
    }
    const bossMoves = defineMainGroupedTable<MoveGroupKey, MoveRow>({
      name: "boss_moves",
      groupColumns: ["boss", "phase"],
      groupTypes: ["string", "int"],
      schemaHash: "mv-1",
      rowCount: 4,
    });

    interface ConstValues {
      readonly hero_foot_y_ratio: number;
      readonly max_waves: number;
      readonly debug_mode: boolean;
    }
    interface ConstRow {
      readonly id: keyof ConstValues;
      readonly value: number | boolean;
      readonly unit: string;
    }
    const constants = defineMainConstantsTable<ConstValues, ConstRow>({
      name: "constants",
      schemaHash: "cn-1",
      ids: ["hero_foot_y_ratio", "max_waves", "debug_mode"] as const,
      readRow: (r) => {
        r.only("id", "value", "unit");
        const id = r.at("id").oneOf(["hero_foot_y_ratio", "max_waves", "debug_mode"] as const);
        const unit =
          id === "hero_foot_y_ratio"
            ? r.at("unit").oneOf(["ratio"] as const)
            : id === "max_waves"
              ? r.at("unit").oneOf(["count"] as const)
              : r.at("unit").oneOf(["bool"] as const);
        const value =
          id === "hero_foot_y_ratio"
            ? r.at("value").number(0, 1)
            : id === "max_waves"
              ? readInt(r.at("value"), 1)
              : r.at("value").boolean();
        return { id, value, unit };
      },
      readValues: (v) => {
        v.only("hero_foot_y_ratio", "max_waves", "debug_mode");
        return {
          hero_foot_y_ratio: v.at("hero_foot_y_ratio").number(0, 1),
          max_waves: readInt(v.at("max_waves"), 1),
          debug_mode: v.at("debug_mode").boolean(),
        };
      },
    });

    const subComposite = defineSubpackageCompositeTable<
      readonly ["draft-reroll", 1] | readonly ["draft-reroll", 2],
      { readonly id: "draft-reroll"; readonly rank: number; readonly cost: number },
      readonly ["draft-reroll", number]
    >({
      name: "meta_nodes",
      keyColumns: ["id", "rank"],
      keyTypes: ["string", "int"],
      path: "@table/meta_nodes.json",
      subpackage: "meta",
      schemaHash: "mn-1",
      expectedKeys: [
        ["draft-reroll", 1],
        ["draft-reroll", 2],
      ] as const,
      readRow: (r) => {
        r.only("id", "rank", "cost");
        return {
          id: r.at("id").oneOf(["draft-reroll"] as const),
          rank: readInt(r.at("rank"), 1),
          cost: readInt(r.at("cost"), 1),
        };
      },
    });

    const subGrouped = defineSubpackageGroupedTable<
      "speed" | "shield",
      { readonly item_id: "speed" | "shield"; readonly stat: string }
    >({
      name: "item_mods",
      groupColumns: ["item_id"],
      groupTypes: ["string"],
      path: "@table/item_mods.json",
      subpackage: "items",
      schemaHash: "im-1",
      rowCount: 2,
      readRow: (r) => {
        r.only("item_id", "stat");
        return {
          item_id: r.at("item_id").oneOf(["speed", "shield"] as const),
          stat: readNonEmpty(r.at("stat")),
        };
      },
    });

    const subConsts = defineSubpackageConstantsTable<
      { readonly wave_cap: number; readonly boss_enabled: boolean },
      { readonly id: "wave_cap" | "boss_enabled"; readonly value: number | boolean }
    >({
      name: "sub_consts",
      path: "@table/sub_consts.json",
      subpackage: "consts",
      schemaHash: "sc-1",
      expectedIds: ["wave_cap", "boss_enabled"] as const,
      readRow: (r) => {
        r.only("id", "value");
        const k = r.at("id").oneOf(["wave_cap", "boss_enabled"] as const);
        return {
          id: k,
          value:
            k === "wave_cap" ? readOneOf(r.at("value"), [3, 5] as const) : r.at("value").boolean(),
        };
      },
      readValues: (v) => {
        v.only("wave_cap", "boss_enabled");
        return {
          wave_cap: readInt(v.at("wave_cap"), 1),
          boss_enabled: v.at("boss_enabled").boolean(),
        };
      },
    });

    const snapshot: MainTableSnapshot = {
      weapons: defaultMainData.weapons!,
      floors: {
        "10": { depth: 10, boss: "plume-shade" },
        "2": { depth: 2, boss: "long-borer" },
      },
      weapon_beams: {
        fork: { weapon_id: "fork", ticks: 6 },
      },
      hero_traits: {
        rows: [
          { hero_id: "classic", trait: "stubborn", rank: 1, bonus: 0.05 },
          { hero_id: "classic", trait: "stubborn", rank: 2, bonus: 0.1 },
          { hero_id: "classic", trait: "swift", rank: 1, bonus: 0.08 },
        ],
      },
      boss_moves: {
        rows: [
          { boss: "muffle-bell", phase: 1, kind: "slam" },
          { boss: "bone-crown", phase: 0, kind: "chase" },
          { boss: "bone-crown", phase: 0, kind: "burst" },
          { boss: "bone-crown", phase: 0, kind: "chase" },
        ],
      },
      constants: {
        hero_foot_y_ratio: { id: "hero_foot_y_ratio", value: 0.45, unit: "ratio" },
        max_waves: { id: "max_waves", value: 3, unit: "count" },
        debug_mode: { id: "debug_mode", value: false, unit: "bool" },
      },
    };

    const subPayloads: Readonly<Record<string, string>> = {
      "@table/meta_nodes.json": JSON.stringify({
        v: 1,
        table: "meta_nodes",
        schemaHash: "mn-1",
        rows: [
          { id: "draft-reroll", rank: 2, cost: 200 },
          { id: "draft-reroll", rank: 1, cost: 90 },
        ],
      }),
      "@table/item_mods.json": JSON.stringify({
        v: 1,
        table: "item_mods",
        schemaHash: "im-1",
        rows: [
          { item_id: "speed", stat: "moveSpeed" },
          { item_id: "speed", stat: "fireRate" },
        ],
      }),
      "@table/sub_consts.json": JSON.stringify({
        v: 1,
        table: "sub_consts",
        schemaHash: "sc-1",
        rows: [
          { id: "wave_cap", value: 5 },
          { id: "boss_enabled", value: true },
        ],
      }),
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(
              tablesPlugin({
                mainData: snapshot,
                loadSubpackage: () => Effect.void,
                files: {
                  fetchText: (path) => Effect.succeed(subPayloads[path]!),
                },
              }),
            ),
          );
          const tables = app.get(Tables);

          // 1. Custom non-id string key + type guard narrowing via `has`:
          const wId: WeaponId = "fork";
          if (tables.has(beams, wId)) {
            expect(tables.get(beams, wId).ticks).toBe(6);
          }
          expect(tables.has(beams, "pepper-mill")).toBe(false);
          expect(tables.tryGet(beams, "pepper-mill")).toBeUndefined();

          // 2. Integer key preserves exact [10, 2] CSV order and rejects string "10":
          expect(tables.ids(floors)).toEqual([10, 2]);
          expect(tables.all(floors).map((r) => r.depth)).toEqual([10, 2]);
          expect(tables.get(floors, 10).boss).toBe("plume-shade");
          expect(tables.has(floors, 2)).toBe(true);
          expect(tables.has(floors, 99)).toBe(false);
          expect(tables.has(floors, "10" as unknown as number)).toBe(false);

          // 3. 3-column composite key (exact get, tuple get, has, tryGet, 1-col & 2-col prefix):
          expect(tables.get(heroTraits, "classic", "stubborn", 2).bonus).toBe(0.1);
          expect(tables.get(heroTraits, ["classic", "swift", 1]).bonus).toBe(0.08);
          expect(tables.has(heroTraits, "classic", "stubborn", 3)).toBe(false);
          expect(tables.tryGet(heroTraits, "quail", "swift", 1)).toBeUndefined();
          expect(tables.prefix(heroTraits, "classic").map((r) => r.bonus)).toEqual([
            0.05, 0.1, 0.08,
          ]);
          expect(tables.prefix(heroTraits, "classic", "stubborn").map((r) => r.rank)).toEqual([
            1, 2,
          ]);
          expect(tables.prefix(heroTraits, "quail")).toEqual([]);
          expect(tables.keys(heroTraits)).toEqual([
            ["classic", "stubborn", 1],
            ["classic", "stubborn", 2],
            ["classic", "swift", 1],
          ]);

          // 4. Ordered grouped child table preserves scrambled order & empty known group returns []:
          expect(tables.all(bossMoves).map((r) => r.kind)).toEqual([
            "slam",
            "chase",
            "burst",
            "chase",
          ]);
          expect(tables.byGroup(bossMoves, "bone-crown", 0).map((r) => r.kind)).toEqual([
            "chase",
            "burst",
            "chase",
          ]);
          expect(tables.byGroup(bossMoves, ["muffle-bell", 1]).map((r) => r.kind)).toEqual([
            "slam",
          ]);
          expect(tables.byGroup(bossMoves, "sludge", 0)).toEqual([]);
          expect(tables.groupKeys(bossMoves)).toEqual([
            ["muffle-bell", 1],
            ["bone-crown", 0],
          ]);
          expect(tables.groups(bossMoves).map((g) => [g.key, g.rows.length])).toEqual([
            [["muffle-bell", 1], 1],
            [["bone-crown", 0], 3],
          ]);
          expect(tables.prefix(bossMoves, "bone-crown").length).toBe(3);

          // 5. Typed constants table:
          expect(tables.constants(constants)).toEqual({
            hero_foot_y_ratio: 0.45,
            max_waves: 3,
            debug_mode: false,
          });
          expect(tables.values(constants).hero_foot_y_ratio).toBe(0.45);
          expect(tables.get(constants, "debug_mode")).toBe(false);
          expect(tables.has(constants, "max_waves")).toBe(true);
          expect(tables.has(constants, "missing")).toBe(false);

          // 6. Subpackage composite, grouped, and constants tables:
          const loadedMeta = yield* tables.load(subComposite);
          expect(loadedMeta.all.map((r) => r.rank)).toEqual([1, 2]); // reordered from [2, 1] to expectedKeys [1, 2]
          expect(tables.get(subComposite, "draft-reroll", 2).cost).toBe(200);

          const loadedMods = yield* tables.load(subGrouped);
          expect(loadedMods.byGroup("speed").map((r) => r.stat)).toEqual(["moveSpeed", "fireRate"]);
          expect(tables.byGroup(subGrouped, "shield")).toEqual([]);

          const loadedConsts = yield* tables.load(subConsts);
          expect(loadedConsts.values.wave_cap).toBe(5);
          expect(tables.constants(subConsts).boss_enabled).toBe(true);
        }),
      ),
    );
  });

  test("canonical snapshot round-trip preserves [10, 2] integer order across structuredClone/JSON, readonly prefix tuples, and custom valueColumn", async () => {
    const floors = defineMainTable<10 | 2, { readonly depth: 10 | 2; readonly boss: string }>({
      name: "floors",
      keyColumn: "depth",
      schemaHash: "fl-snap",
      ids: [10, 2] as const,
    });
    const beams = defineMainTable<"fork", { readonly weapon_id: "fork"; readonly ticks: number }>({
      name: "weapon_beams",
      keyColumn: "weapon_id",
      schemaHash: "bm-snap",
      ids: ["fork"] as const,
    });
    const heroTraits = defineMainCompositeTable<
      readonly ["classic", "stubborn", 1] | readonly ["classic", "stubborn", 2],
      {
        readonly hero_id: "classic";
        readonly trait: "stubborn";
        readonly rank: number;
        readonly bonus: number;
      },
      readonly ["classic" | "quail", "stubborn" | "swift", number]
    >({
      name: "hero_traits",
      keyColumns: ["hero_id", "trait", "rank"],
      keyTypes: ["string", "string", "int"],
      schemaHash: "ht-snap",
      keys: [
        ["classic", "stubborn", 1],
        ["classic", "stubborn", 2],
      ] as const,
    });
    const bossMoves = defineMainGroupedTable<
      readonly ["bone-crown" | "muffle-bell", number],
      { readonly boss: "bone-crown" | "muffle-bell"; readonly phase: number; readonly kind: string }
    >({
      name: "boss_moves",
      groupColumns: ["boss", "phase"],
      groupTypes: ["string", "int"],
      schemaHash: "mv-snap",
      rowCount: 3,
    });
    const strictConsts = defineMainConstantsTable<
      { readonly drop_chance: number; readonly debug_mode: boolean },
      {
        readonly id: "drop_chance" | "debug_mode";
        readonly value: number | boolean;
        readonly unit: "chance" | "bool";
      }
    >({
      name: "constants",
      schemaHash: "cn-snap",
      ids: ["drop_chance", "debug_mode"] as const,
      readRow: (r) => {
        r.only("id", "value", "unit");
        const id = r.at("id").oneOf(["drop_chance", "debug_mode"] as const);
        const unit =
          id === "drop_chance"
            ? r.at("unit").oneOf(["chance"] as const)
            : r.at("unit").oneOf(["bool"] as const);
        const value = id === "drop_chance" ? r.at("value").number(0, 1) : r.at("value").boolean();
        return { id, value, unit };
      },
      readValues: (v) => {
        v.only("drop_chance", "debug_mode");
        return {
          drop_chance: v.at("drop_chance").number(0, 1),
          debug_mode: v.at("debug_mode").boolean(),
        };
      },
    });

    const runtimeTables = {
      floors: [
        { depth: 10 as const, boss: "plume-shade" },
        { depth: 2 as const, boss: "long-borer" },
      ],
      weapon_beams: [{ weapon_id: "fork" as const, ticks: 6 }],
      hero_traits: [
        { hero_id: "classic" as const, trait: "stubborn" as const, rank: 1, bonus: 0.05 },
        { hero_id: "classic" as const, trait: "stubborn" as const, rank: 2, bonus: 0.1 },
      ],
      boss_moves: [
        { boss: "muffle-bell" as const, phase: 1, kind: "slam" },
        { boss: "bone-crown" as const, phase: 0, kind: "chase" },
        { boss: "bone-crown" as const, phase: 0, kind: "burst" },
      ],
      constants: [
        { id: "drop_chance" as const, value: 0.5, unit: "chance" as const },
        { id: "debug_mode" as const, value: false, unit: "bool" as const },
      ],
      skipped_subpkg: [{ id: "ignored" }],
    };

    const canonicalSnapshot = buildMainTableSnapshot(
      [floors, beams, heroTraits, bossMoves, strictConsts],
      runtimeTables,
      { subpackages: { skipped_subpkg: "ch2" } },
    );
    expect("skipped_subpkg" in canonicalSnapshot).toBe(false);
    expect(Object.isFrozen(canonicalSnapshot)).toBe(true);

    expect(extractTableRowIds(floors, runtimeTables.floors)).toEqual(["10", "2"]);
    expect(extractTableRowIds(beams, runtimeTables.weapon_beams)).toEqual(["fork"]);
    expect(extractTableRowIds(heroTraits, runtimeTables.hero_traits)).toEqual([
      "classic|stubborn|1",
      "classic|stubborn|2",
    ]);
    expect(extractTableRowIds(bossMoves, runtimeTables.boss_moves)).toEqual([]);

    const clonedSnapshot = structuredClone(canonicalSnapshot);
    const jsonSnapshot = JSON.parse(JSON.stringify(canonicalSnapshot)) as MainTableSnapshot;
    expect(restoreMainTableRows(floors, clonedSnapshot.floors!)).toEqual(runtimeTables.floors);
    expect(
      restoreMainTableRows({ kind: "key", column: "depth", keyType: "int" }, jsonSnapshot.floors!),
    ).toEqual(runtimeTables.floors);
    expect(restoreMainTableRows(bossMoves, clonedSnapshot.boss_moves!)).toEqual(
      runtimeTables.boss_moves,
    );

    expect(() =>
      buildMainTableEntrySnapshot(floors, [
        { depth: 10, boss: "a" },
        { depth: 10, boss: "b" },
      ]),
    ).toThrow(/duplicate key 10/);

    // Custom valueColumn restoration with both ref and addressing spec:
    const payouts = defineMainConstantsTable<
      { readonly gold: number; readonly silver: number },
      { readonly tier: "gold" | "silver"; readonly amount: number }
    >({
      name: "payouts",
      keyColumn: "tier",
      valueColumn: "amount",
      schemaHash: "po-1",
      ids: ["gold", "silver"] as const,
      readRow: (r) => {
        r.only("tier", "amount");
        return {
          tier: r.at("tier").oneOf(["gold", "silver"] as const),
          amount: readInt(r.at("amount"), 1),
        };
      },
      readValues: (v) => {
        v.only("gold", "silver");
        return { gold: readInt(v.at("gold"), 1), silver: readInt(v.at("silver"), 1) };
      },
    });
    for (const target of [
      payouts,
      { kind: "constants", keyColumn: "tier", valueColumn: "amount" } as const,
    ]) {
      expect(restoreMainTableRows(target, { gold: 500, silver: 200 })).toEqual([
        { tier: "gold", amount: 500 },
        { tier: "silver", amount: 200 },
      ]);
    }

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const playApp = yield* buildApp(
            new AppBuilder().use(assetsPlugin).use(tablesPlugin({ mainData: canonicalSnapshot })),
          );
          const editApp = yield* buildApp(
            new AppBuilder()
              .use(assetsPlugin)
              .use(tablesPlugin({ mainData: clonedSnapshot, liveEdit: true })),
          );

          for (const api of [playApp.get(Tables), editApp.get(Tables)]) {
            expect(api.ids(floors)).toEqual([10, 2]);
            expect(api.all(floors).map((r) => r.depth)).toEqual([10, 2]);
            expect(api.get(floors, 10).boss).toBe("plume-shade");
            expect(api.get(beams, "fork").ticks).toBe(6);
            expect(api.get(heroTraits, "classic", "stubborn", 2).bonus).toBe(0.1);
            expect(api.byGroup(bossMoves, "bone-crown", 0).map((r) => r.kind)).toEqual([
              "chase",
              "burst",
            ]);
            expect(api.constants(strictConsts)).toEqual({ drop_chance: 0.5, debug_mode: false });

            const roPrefix1 = ["classic"] as const;
            const roPrefix2 = ["classic", "stubborn"] as const;
            const roBossPrefix = ["bone-crown"] as const;
            expect(api.prefix(heroTraits, roPrefix1).length).toBe(2);
            expect(api.prefix(heroTraits, roPrefix2).length).toBe(2);
            expect(api.prefix(bossMoves, roBossPrefix).length).toBe(2);

            expect(() =>
              // @ts-expect-error full-length tuple is not a proper prefix
              api.prefix(heroTraits, ["classic", "stubborn", 1] as const),
            ).toThrow(/invalid prefix length/);
            expect(() =>
              // @ts-expect-error empty tuple is not a non-empty prefix
              api.prefix(heroTraits, [] as const),
            ).toThrow(/invalid prefix length/);
            const verifyWrongScalarType = (neverCall: boolean) => {
              if (!neverCall) return;
              // @ts-expect-error wrong prefix element type
              api.prefix(heroTraits, [999] as const);
            };
            verifyWrongScalarType(false);
          }
        }),
      ),
    );
  });

  test("MainConstantsTableRef enforces validators and schema in both strict and liveEdit modes", async () => {
    interface FlagValues {
      readonly enabled: boolean;
      readonly drop_chance: number;
    }
    interface FlagRow {
      readonly id: "enabled" | "drop_chance";
      readonly value: boolean | number;
      readonly unit: "bool" | "chance";
    }

    expect(() =>
      // @ts-expect-error MainConstantsTableRef requires readRow and readValues
      defineMainConstantsTable<FlagValues, FlagRow>({
        name: "flags",
        schemaHash: "fl-missing-validators",
        ids: ["enabled", "drop_chance"] as const,
      }),
    ).toThrow(/requires both readRow and readValues validator functions/);

    const strictFlags = defineMainConstantsTable<FlagValues, FlagRow>({
      name: "flags",
      schemaHash: "fl-strict",
      ids: ["enabled", "drop_chance"] as const,
      readRow: (r) => {
        r.only("id", "value", "unit");
        const id = r.at("id").oneOf(["enabled", "drop_chance"] as const);
        const unit =
          id === "enabled"
            ? r.at("unit").oneOf(["bool"] as const)
            : r.at("unit").oneOf(["chance"] as const);
        const value = id === "enabled" ? r.at("value").boolean() : r.at("value").number(0, 1);
        return { id, value, unit };
      },
      readValues: (v) => {
        v.only("enabled", "drop_chance");
        return {
          enabled: v.at("enabled").boolean(),
          drop_chance: v.at("drop_chance").number(0, 1),
        };
      },
    });

    const scalarFlags = defineMainConstantsTable<
      { readonly enabled: boolean },
      { readonly id: "enabled"; readonly value: boolean }
    >({
      name: "scalar_flags",
      schemaHash: "sf-1",
      ids: ["enabled"] as const,
      readRow: (r) => {
        r.only("id", "value");
        return { id: r.at("id").oneOf(["enabled"] as const), value: r.at("value").boolean() };
      },
      readValues: (v) => {
        v.only("enabled");
        return { enabled: v.at("enabled").boolean() };
      },
    });

    const forgedValidatorless = Object.freeze({
      kind: "main-constants" as const,
      name: "scalar_flags",
      keyColumn: "id",
      valueColumn: "value",
      schemaHash: "fl-forged",
      ids: ["enabled"] as const,
    }) as unknown as MainConstantsTableRef<
      { readonly enabled: boolean },
      { readonly id: "enabled"; readonly value: boolean }
    >;

    const badFlagCases: ReadonlyArray<{
      readonly snapshot: MainTableSnapshot;
      readonly match: RegExp;
    }> = [
      {
        snapshot: { flags: { enabled: { id: "enabled", value: true, unit: "bool" } } },
        match: /missing expected constant "drop_chance"/,
      },
      {
        snapshot: {
          flags: {
            enabled: { id: "enabled", value: true, unit: "bool" },
            drop_chance: { id: "drop_chance", value: null, unit: "chance" },
          },
        },
        match: /invalid value null/,
      },
      {
        snapshot: {
          flags: {
            enabled: { id: "enabled", value: true, unit: "bool" },
            drop_chance: { id: "drop_chance", unit: "chance" },
          },
        },
        match: /missing "value"/,
      },
      {
        snapshot: {
          flags: {
            enabled: { id: "enabled", value: true, unit: "bool" },
            drop_chance: { id: "drop_chance", value: 0.5, unit: "chance" },
            rogue_extra: { id: "rogue_extra", value: 1, unit: "chance" },
          },
        },
        match: /unexpected unknown constant "rogue_extra"/,
      },
      {
        snapshot: {
          flags: {
            enabled: { id: "enabled", value: true, unit: "bool" },
            drop_chance: { id: "drop_chance", value: 0.5, unit: "ratio" },
          },
        },
        match: /unit.*expected one of chance/,
      },
      {
        snapshot: {
          flags: {
            enabled: { id: "enabled", value: 1, unit: "bool" },
            drop_chance: { id: "drop_chance", value: 0.5, unit: "chance" },
          },
        },
        match: /expected true or false/,
      },
      {
        snapshot: {
          flags: {
            enabled: { id: "enabled", value: true, unit: "bool" },
            drop_chance: { id: "drop_chance", value: true, unit: "chance" },
          },
        },
        match: /expected a number/,
      },
      { snapshot: {}, match: /not present in this App's Tables snapshot/ },
    ];

    const badScalarCases: ReadonlyArray<{
      readonly snapshot: MainTableSnapshot;
      readonly match: RegExp;
    }> = [
      { snapshot: { scalar_flags: { enabled: 1 } }, match: /expected true or false/ },
      {
        snapshot: { scalar_flags: { enabled: { id: "enabled", value: 1 } } },
        match: /expected true or false/,
      },
      {
        snapshot: { scalar_flags: { rows: [{ id: "enabled", value: 1 }] } },
        match: /expected true or false/,
      },
      { snapshot: { scalar_flags: {} }, match: /missing expected constant "enabled"/ },
      { snapshot: { scalar_flags: { enabled: undefined } }, match: /invalid value undefined/ },
      { snapshot: { scalar_flags: { enabled: { id: "enabled" } } }, match: /missing "value"/ },
    ];

    const liveOrder = { flags: ["drop_chance", "enabled"] };

    for (const liveEdit of [false, true]) {
      let currentSnapshot: MainTableSnapshot = {};
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              new AppBuilder().use(assetsPlugin).use(
                tablesPlugin({
                  mainData: () => currentSnapshot,
                  mainOrder: () => liveOrder,
                  liveEdit,
                }),
              ),
            );
            const tables = app.get(Tables);

            currentSnapshot = { scalar_flags: { enabled: 1 } };
            expect(tables.isLoaded(forgedValidatorless)).toBe(false);
            expect(() => tables.constants(forgedValidatorless)).toThrow(
              /must provide both readRow and readValues validators/,
            );
            expect(() => tables.get(forgedValidatorless, "enabled")).toThrow(
              /must provide both readRow and readValues validators/,
            );

            for (const bad of badFlagCases) {
              currentSnapshot = bad.snapshot;
              expect(tables.isLoaded(strictFlags)).toBe(false);
              expect(() => tables.constants(strictFlags)).toThrow(bad.match);
            }

            for (const bad of badScalarCases) {
              currentSnapshot = bad.snapshot;
              expect(tables.isLoaded(scalarFlags)).toBe(false);
              expect(() => tables.constants(scalarFlags)).toThrow(bad.match);
              expect(() => tables.values(scalarFlags)).toThrow(bad.match);
              expect(() => tables.get(scalarFlags, "enabled")).toThrow(bad.match);
            }

            currentSnapshot = {
              flags: {
                enabled: { id: "enabled", value: true, unit: "bool" },
                drop_chance: { id: "drop_chance", value: 0.75, unit: "chance" },
              },
              scalar_flags: { enabled: true },
            };
            expect(tables.isLoaded(strictFlags)).toBe(true);
            expect(tables.ids(strictFlags)).toEqual(
              liveEdit ? ["drop_chance", "enabled"] : ["enabled", "drop_chance"],
            );
            expect(tables.constants(strictFlags)).toEqual({ enabled: true, drop_chance: 0.75 });
            expect(tables.get(scalarFlags, "enabled")).toBe(true);
          }),
        ),
      );
    }
  });

  test("key, composite, and groupBy tables enforce explicit scalar types and reject int/string spoofing in strict and liveEdit", async () => {
    const floors = defineMainTable<10 | 2, { readonly depth: 10 | 2; readonly boss: string }>({
      name: "floors",
      keyColumn: "depth",
      schemaHash: "fl-r3",
      ids: [10, 2] as const,
    });
    const emptyIntFloors = defineMainTable<never, { readonly depth: never; readonly boss: string }>(
      {
        name: "empty_floors",
        keyColumn: "depth",
        keyType: "int",
        schemaHash: "fl-empty",
        ids: [] as const,
      },
    );
    const stringLevels = defineMainTable<
      "10" | "2",
      { readonly id: "10" | "2"; readonly power: number }
    >({
      name: "levels",
      schemaHash: "lv-r3",
      ids: ["10", "2"] as const,
    });
    const zoneSpawns = defineMainGroupedTable<
      string,
      { readonly zone: string; readonly enemy: string }
    >({
      name: "zone_spawns",
      groupColumns: ["zone"],
      groupTypes: ["string"],
      schemaHash: "zs-1",
      rowCount: 1,
    });
    const emptyStringPairs = defineMainCompositeTable<
      never,
      { readonly zone: string; readonly slot: string; readonly weight: number },
      readonly [string, string]
    >({
      name: "zone_slots",
      keyColumns: ["zone", "slot"],
      keyTypes: ["string", "string"],
      schemaHash: "zsl-1",
      keys: [] as const,
    });
    const phaseEvents = defineMainGroupedTable<
      number,
      { readonly phase: number; readonly action: string }
    >({
      name: "phase_events",
      groupColumns: ["phase"],
      groupTypes: ["int"],
      schemaHash: "pe-1",
      rowCount: 1,
    });

    expect(floors.keyType).toBe("int");
    expect(emptyIntFloors.keyType).toBe("int");
    expect(stringLevels.keyType).toBe("string");
    expect(zoneSpawns.groupTypes).toEqual(["string"]);
    expect(emptyStringPairs.keyTypes).toEqual(["string", "string"]);
    expect(phaseEvents.groupTypes).toEqual(["int"]);

    const directSpoofs: ReadonlyArray<{
      readonly fn: () => unknown;
      readonly match: RegExp;
    }> = [
      {
        fn: () =>
          buildMainTableEntrySnapshot(floors, [
            { depth: "10" as unknown as 10, boss: "plume-shade" },
          ]),
        match: /must be a safe integer, got "10"/,
      },
      {
        fn: () => restoreMainTableRows(floors, { rows: [{ depth: "10", boss: "plume-shade" }] }),
        match: /must be a safe integer, got "10"/,
      },
      {
        fn: () =>
          buildMainTableSnapshot([zoneSpawns], { zone_spawns: [{ zone: 10, enemy: "slime" }] }),
        match: /must be a string, got 10/,
      },
      {
        fn: () =>
          restoreMainTableRows(
            zoneSpawns,
            structuredClone({ rows: [{ zone: 10, enemy: "slime" }] }),
          ),
        match: /must be a string, got 10/,
      },
      {
        fn: () => restoreMainTableRows(zoneSpawns, { 0: { zone: 10, enemy: "slime" } }),
        match: /must be a string, got 10/,
      },
      {
        fn: () =>
          buildMainTableEntrySnapshot(emptyStringPairs, [{ zone: 10, slot: "a", weight: 1 }]),
        match: /must be a string, got 10/,
      },
      {
        fn: () =>
          restoreMainTableRows(emptyStringPairs, { rows: [{ zone: 10, slot: "a", weight: 1 }] }),
        match: /must be a string, got 10/,
      },
      {
        fn: () =>
          restoreMainTableRows(emptyStringPairs, { "10|a": { zone: 10, slot: "a", weight: 1 } }),
        match: /must be a string, got 10/,
      },
      {
        fn: () => restoreMainTableRows(phaseEvents, { 0: { phase: "10", action: "slam" } }),
        match: /must be a safe integer, got "10"/,
      },
      {
        fn: () =>
          restoreMainTableRows(
            { kind: "groupBy", columns: ["phase"], groupTypes: ["int"] },
            { 0: { phase: "10", action: "slam" } },
          ),
        match: /must be a safe integer, got "10"/,
      },
    ];
    for (const tc of directSpoofs) {
      expect(tc.fn).toThrow(tc.match);
    }

    // Missing explicit keyType/keyTypes/groupTypes on constructors and pure specs fail compile time and runtime:
    expect(() =>
      defineMainCompositeTable<
        never,
        { readonly floor: number; readonly slot: number },
        readonly [number, number]
      >(
        // @ts-expect-error keyTypes is required on defineMainCompositeTable
        {
          name: "empty_int_pairs",
          keyColumns: ["floor", "slot"],
          schemaHash: "eip-1",
          keys: [] as const,
        },
      ),
    ).toThrow(/requires explicit keyTypes/);
    expect(() =>
      defineSubpackageCompositeTable<
        never,
        { readonly floor: number; readonly slot: number },
        readonly [number, number]
      >(
        // @ts-expect-error keyTypes is required on defineSubpackageCompositeTable
        {
          name: "sub_empty_int_pairs",
          keyColumns: ["floor", "slot"],
          path: "@table/sub_empty_int_pairs.json",
          subpackage: "pkg",
          schemaHash: "seip-1",
          expectedKeys: [] as const,
          readRow: (r) => ({ floor: r.at("floor").integer(), slot: r.at("slot").integer() }),
        },
      ),
    ).toThrow(/requires explicit keyTypes/);
    expect(() =>
      // @ts-expect-error groupTypes is required on defineMainGroupedTable
      defineMainGroupedTable<string, { readonly zone: string }>({
        name: "missing_group_types",
        groupColumns: ["zone"],
        schemaHash: "mgt-1",
        rowCount: 0,
      }),
    ).toThrow(/requires explicit groupTypes/);
    expect(() =>
      // @ts-expect-error groupTypes is required on defineSubpackageGroupedTable
      defineSubpackageGroupedTable<number, { readonly phase: number }>({
        name: "sub_missing_group_types",
        groupColumns: ["phase"],
        path: "@table/sub_missing_group_types.json",
        subpackage: "pkg",
        schemaHash: "smgt-1",
        rowCount: 0,
        readRow: (r) => ({ phase: r.at("phase").integer() }),
      }),
    ).toThrow(/requires explicit groupTypes/);
    expect(() =>
      buildMainTableEntrySnapshot(
        // @ts-expect-error pure key mode without schema columns requires explicit keyType
        { kind: "key", column: "depth" },
        [{ depth: 10 }],
      ),
    ).toThrow(/requires explicit keyType/);
    expect(() =>
      buildMainTableEntrySnapshot(
        // @ts-expect-error pure compositeKey mode without schema columns requires explicit keyTypes
        { kind: "compositeKey", columns: ["a", "b"] },
        [],
      ),
    ).toThrow(/missing required keyTypes/);
    expect(() =>
      buildMainTableEntrySnapshot(
        // @ts-expect-error pure groupBy mode without schema columns requires explicit groupTypes
        { kind: "groupBy", columns: ["phase"] },
        [],
      ),
    ).toThrow(/missing required groupTypes/);

    const poisonedCases: ReadonlyArray<{
      readonly ref: Parameters<TablesApi["isLoaded"]>[0];
      readonly snapshot: MainTableSnapshot;
      readonly match: RegExp;
      readonly read: (tables: TablesApi) => unknown;
    }> = [
      {
        ref: floors,
        snapshot: {
          floors: {
            rows: [
              { depth: "10", boss: "spoof" },
              { depth: 2, boss: "ok" },
            ],
          },
        },
        match: /must be a safe integer, got "10"/,
        read: (t) => t.get(floors, 10),
      },
      {
        ref: floors,
        snapshot: {
          floors: { "10": { depth: "10", boss: "spoof" }, "2": { depth: 2, boss: "ok" } },
        },
        match: /must be a safe integer, got "10"/,
        read: (t) => t.tryGet(floors, 10),
      },
      {
        ref: floors,
        snapshot: {
          floors: {
            rows: [
              { depth: 10.5, boss: "float" },
              { depth: 2, boss: "ok" },
            ],
          },
        },
        match: /must be a safe integer, got 10\.5/,
        read: (t) => t.all(floors),
      },
      {
        ref: emptyIntFloors,
        snapshot: { empty_floors: { rows: [{ depth: "10", boss: "spoof" }] } },
        match: /must be a safe integer, got "10"/,
        read: (t) => t.ids(emptyIntFloors),
      },
      {
        ref: stringLevels,
        snapshot: {
          levels: {
            rows: [
              { id: 10, power: 100 },
              { id: "2", power: 20 },
            ],
          },
        },
        match: /must be a string, got 10/,
        read: (t) => t.get(stringLevels, "10"),
      },
      {
        ref: zoneSpawns,
        snapshot: { zone_spawns: structuredClone({ rows: [{ zone: 10, enemy: "slime" }] }) },
        match: /must be a string, got 10/,
        read: (t) => t.byGroup(zoneSpawns, "forest"),
      },
      {
        ref: emptyStringPairs,
        snapshot: { zone_slots: { rows: [{ zone: 10, slot: "a", weight: 1 }] } },
        match: /must be a string, got 10/,
        read: (t) => t.keys(emptyStringPairs),
      },
      {
        ref: emptyStringPairs,
        snapshot: { zone_slots: { "10|a": { zone: 10, slot: "a", weight: 1 } } },
        match: /must be a string, got 10/,
        read: (t) => t.all(emptyStringPairs),
      },
      {
        ref: phaseEvents,
        snapshot: { phase_events: { 0: { phase: "10", action: "slam" } } },
        match: /must be a safe integer, got "10"/,
        read: (t) => t.groupKeys(phaseEvents),
      },
    ];

    for (const liveEdit of [false, true]) {
      let snap: MainTableSnapshot = {};
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              new AppBuilder()
                .use(assetsPlugin)
                .use(tablesPlugin({ mainData: () => snap, liveEdit })),
            );
            const tables = app.get(Tables);

            for (const tc of poisonedCases) {
              snap = tc.snapshot;
              expect(tables.isLoaded(tc.ref)).toBe(false);
              expect(() => tc.read(tables)).toThrow(tc.match);
            }

            if (!liveEdit) {
              snap = { zone_slots: { "forest|a": { zone: "forest", slot: "a", weight: 1 } } };
              expect(tables.isLoaded(emptyStringPairs)).toBe(false);
              expect(() => tables.all(emptyStringPairs)).toThrow(/expected 0 rows, got 1/);
            }

            snap = {
              floors: {
                rows: [
                  { depth: 10, boss: "plume-shade" },
                  { depth: 2, boss: "long-borer" },
                ],
              },
            };
            expect(tables.isLoaded(floors)).toBe(true);
            expect(tables.ids(floors)).toEqual([10, 2]);
            expect(tables.tryGet(floors, "10" as unknown as number)).toBeUndefined();
          }),
        ),
      );
    }
  });
});
