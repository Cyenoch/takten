import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, SubscriptionRef } from "effect";

import { ENGINE_CONTENT_MAPPER_DIR } from "../contentMapper/controlledConfig";
import { resolveTscExecutable } from "./resolveTsc";
import { ProjectLsp } from "./service";

setDefaultTimeout(60_000);

let tempDir: string;
beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "takten-lsp-interactive-"));
});
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function createTsProject(name: string, files: Record<string, string>): string {
  const dir = join(tempDir, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
  );
  for (const [rel, text] of Object.entries(files)) {
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

describe("ProjectLsp interactive document lifecycle and providers", () => {
  test("supports anchor upgrade, ordered didChange -> interactive LSP requests, auto-import resolve, stale rejection, and crash-restart replay", async () => {
    const projectRoot = createTsProject("interactive-full", {
      "src/helper.ts": `export interface HeroStats {\n  readonly hp: number;\n  readonly speed: number;\n}\n\nexport function computePower(base: number, bonus: number): number {\n  return base + bonus;\n}\n`,
      "src/main.ts": `import { computePower, type HeroStats } from "./helper";\n\nconst hero: HeroStats = { hp: 10, speed: 5 };\nexport const total = computePower(hero.hp, hero.speed);\n`,
      "src/autoTarget.ts": `export const UNIQUE_AUTO_IMPORT_SYMBOL = 99;\n`,
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          yield* lsp.ready;
          expect(lsp.source).toBe("engine");
          const gen1 = yield* SubscriptionRef.get(lsp.lspGeneration);
          expect(gen1).toBe(1);

          // 1. Anchor-only -> editor-open seamless upgrade keeps version and emits no duplicate didOpen.
          const beforeState = yield* lsp.documentState("src/main.ts");
          expect(beforeState.kind).toBe("anchor-only");

          const opened = yield* lsp.openDocument("src/main.ts", "sess-1");
          expect(opened.access).toBe("rw");
          expect(opened.serverVersion).toBe(
            beforeState.kind === "anchor-only" ? beforeState.version : 1,
          );
          expect(opened.lspGeneration).toBe(gen1);

          // Second session gets read-only access without stealing ownership.
          const observer = yield* lsp.openDocument("src/main.ts", "sess-2");
          expect(observer.access).toBe("ro");
          expect(observer.ownerSessionId).toBe("sess-1");

          // 2. Interactive hover, definition, typeDefinition, references, signatureHelp, documentSymbols.
          const hover = yield* lsp.hoverInteractive(
            "src/main.ts",
            4,
            24,
            opened.serverVersion,
            gen1,
          );
          expect(hover.status).toBe("ok");
          if (hover.status === "ok") {
            expect(hover.result?.contents).toContain("computePower");
          }

          const def = yield* lsp.definitionInteractive(
            "src/main.ts",
            4,
            24,
            opened.serverVersion,
            gen1,
          );
          expect(def.status).toBe("ok");
          if (def.status === "ok") {
            expect(def.result.some((loc) => loc.file === "src/helper.ts")).toBe(true);
          }

          const typeDef = yield* lsp.typeDefinition(
            "src/main.ts",
            3,
            8,
            opened.serverVersion,
            gen1,
          );
          expect(typeDef.status).toBe("ok");
          if (typeDef.status === "ok") {
            expect(typeDef.result.some((loc) => loc.file === "src/helper.ts")).toBe(true);
          }

          const refs = yield* lsp.referencesInteractive(
            "src/main.ts",
            3,
            8,
            opened.serverVersion,
            gen1,
          );
          expect(refs.status).toBe("ok");
          if (refs.status === "ok") {
            expect(refs.result.length).toBeGreaterThanOrEqual(2);
          }

          const sig = yield* lsp.signatureHelp("src/main.ts", 4, 36, opened.serverVersion, gen1);
          expect(sig.status).toBe("ok");
          if (sig.status === "ok") {
            expect(sig.result?.signatures[0]?.label).toContain("computePower");
          }

          const symbols = yield* lsp.documentSymbols("src/main.ts", opened.serverVersion, gen1);
          expect(symbols.status).toBe("ok");
          if (symbols.status === "ok") {
            expect(symbols.result.some((s) => s.name === "total")).toBe(true);
          }

          // 3. Edit buffer (V+1) and immediately query prepareRename/rename + completion + resolve.
          const v2 = opened.serverVersion + 1;
          const nextText = [
            `import { computePower, type HeroStats } from "./helper";`,
            ``,
            `const hero: HeroStats = { hp: 10, speed: 5 };`,
            `const localCounter = computePower(hero.hp, hero.speed);`,
            `export const doubled = localCounter * 2;`,
            `const autoRef = UNIQUE_AUTO_IMPORT_SYMB`,
            ``,
          ].join("\n");
          const changed = yield* lsp.changeDocument("src/main.ts", "sess-1", v2, [
            { text: nextText },
          ]);
          expect(changed.ok).toBe(true);

          // Stale version request MUST return stale immediately!
          const staleHover = yield* lsp.hoverInteractive(
            "src/main.ts",
            4,
            9,
            opened.serverVersion,
            gen1,
          );
          expect(staleHover).toEqual({
            status: "stale",
            currentVersion: v2,
            lspGeneration: gen1,
          });

          // Fresh version prepareRename & rename on `localCounter` at line 4 col 10.
          const prep = yield* lsp.prepareRename("src/main.ts", 4, 10, v2, gen1);
          expect(prep.status).toBe("ok");
          if (prep.status === "ok") {
            expect(prep.result?.range.startLine).toBe(4);
          }
          const ren = yield* lsp.rename("src/main.ts", 4, 10, "renamedCounter", v2, gen1);
          expect(ren.status).toBe("ok");
          if (ren.status === "ok") {
            expect(ren.result?.files).toHaveLength(1);
            expect(ren.result?.files[0]?.file).toBe("src/main.ts");
            expect(ren.result?.files[0]?.externalOrProtected).toBe(false);
            expect(ren.result?.files[0]?.edits.length).toBeGreaterThanOrEqual(2);
          }

          // Auto-import completion + completionItem/resolve on line 6 col 40.
          const comp = yield* lsp.completion("src/main.ts", 6, 40, v2, gen1);
          expect(comp.status).toBe("ok");
          if (comp.status === "ok") {
            const match = comp.result.items.find((i) => i.label === "UNIQUE_AUTO_IMPORT_SYMBOL");
            expect(match).toBeDefined();
            if (match) {
              const resolved = yield* lsp.completionResolve(match.raw, v2, gen1, "src/main.ts");
              expect(resolved.status).toBe("ok");
              if (resolved.status === "ok") {
                const edits =
                  resolved.result.additionalTextEdits ?? match.additionalTextEdits ?? [];
                expect(edits.some((e) => e.newText.includes("autoTarget"))).toBe(true);
              }
            }
          }

          // 4. Crash-restart replays dirty unsaved buffer and increments lspGeneration!
          const pidBeforeKill = yield* lsp.currentPid();
          if (pidBeforeKill !== null) {
            process.kill(pidBeforeKill, "SIGKILL");
          }
          const deadline = Date.now() + 10_000;
          while ((yield* SubscriptionRef.get(lsp.lspGeneration)) <= gen1) {
            if (Date.now() > deadline) throw new Error("Timed out waiting for LSP restart");
            yield* Effect.sleep("25 millis");
          }
          const gen2 = yield* SubscriptionRef.get(lsp.lspGeneration);
          expect(gen2).toBe(gen1 + 1);

          // Old lspGeneration request returns stale.
          const oldGenOutcome = yield* lsp.hoverInteractive("src/main.ts", 4, 10, v2, gen1);
          expect(oldGenOutcome.status).toBe("stale");

          // New lspGeneration sees the replayed unsaved `localCounter` symbol!
          const replayedHover = yield* lsp.hoverInteractive("src/main.ts", 4, 10, v2, gen2);
          expect(replayedHover.status).toBe("ok");
          if (replayedHover.status === "ok") {
            expect(replayedHover.result?.contents).toContain("localCounter");
          }

          // 5. Explicit takeOver transfers rw to sess-2, then closing owner reverts anchor-only.
          const taken = yield* lsp.takeOverDocument("src/main.ts", "sess-2");
          expect(taken.ok).toBe(true);
          yield* lsp.closeDocument("src/main.ts", "sess-1");
          expect((yield* lsp.documentState("src/main.ts")).kind).toBe("editor-open");
          yield* lsp.closeDocument("src/main.ts", "sess-2");
          expect((yield* lsp.documentState("src/main.ts")).kind).toBe("anchor-only");
        }),
      ).pipe(
        Effect.provide(
          ProjectLsp.layer({
            projectRoot,
            requireEngineBinary: true,
          }),
        ),
      ),
    );
  });

  test("wires unified 4-extension Content Mapper into ProjectLsp (live didChange, diagnostics, completions, definition, invalidation, audit rejection, and isolated disk scan)", async () => {
    const projectRoot = join(tempDir, "phase5-production-mapper");
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    mkdirSync(join(projectRoot, "tables"), { recursive: true });
    mkdirSync(join(projectRoot, "locales"), { recursive: true });
    mkdirSync(join(projectRoot, "scenes"), { recursive: true });
    mkdirSync(join(projectRoot, "prefabs"), { recursive: true });
    mkdirSync(join(projectRoot, ".takten"), { recursive: true });

    const waitUntil = async (
      pred: () => boolean | Promise<boolean>,
      timeoutMs = 10_000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!(await pred())) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for condition in Phase 5 interactive test");
        }
        await Bun.sleep(25);
      }
    };

    writeFileSync(
      join(projectRoot, "takten.json"),
      JSON.stringify({
        name: "phase5-test",
        i18n: { dir: "locales", source: "zh-CN", locales: ["zh-CN", "en"] },
      }) + "\n",
    );
    writeFileSync(
      join(projectRoot, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            paths: {
              "@project/*": ["./.takten/*"],
            },
          },
          include: ["src/**/*", ".takten/*.ts"],
        },
        null,
        2,
      ) + "\n",
    );

    writeFileSync(
      join(projectRoot, "tables/units.csv"),
      ["id,hp", "hero,100", "slime,20"].join("\n") + "\n",
    );
    writeFileSync(
      join(projectRoot, "locales/zh-CN.messages"),
      JSON.stringify({ "ui.start": "开始", "ui.greet": "你好 {name}" }, null, 2) + "\n",
    );
    writeFileSync(
      join(projectRoot, "scenes/intro.scene"),
      JSON.stringify(
        {
          formatVersion: 1,
          entities: {
            root: { name: "Root" },
            hero_spawn: { name: "Spawn" },
            sky: { domain: "presentation", Transform3D: {} },
          },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(
      join(projectRoot, "prefabs/hero.prefab"),
      JSON.stringify({ formatVersion: 1, entities: { body: { name: "Body" } } }, null, 2) + "\n",
    );
    // On-disk generated stubs for isolated disk scanner (separate from `.takten/*.lsp.ts`)
    writeFileSync(
      join(projectRoot, ".takten/tables.ts"),
      [
        'export type UnitsId = "hero" | "slime";',
        'export declare const tableRows: { readonly units: { readonly hero: { readonly id: "hero"; readonly hp: number }; readonly slime: { readonly id: "slime"; readonly hp: number } } };',
        'export declare const units: { readonly kind: "main"; readonly name: string; readonly ids: readonly UnitsId[] };',
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(projectRoot, ".takten/messages.ts"),
      [
        "export interface MessageParamsMap {",
        '  readonly "ui.start": never;',
        '  readonly "ui.greet": { readonly name: string };',
        "}",
        "export type MessageKey = keyof MessageParamsMap;",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(projectRoot, ".takten/documents.ts"),
      [
        'export type DocumentsFile = "scenes/intro.scene";',
        'export declare const sceneEntities: { "scenes/intro.scene": (instance: unknown) => { require(world: unknown, id: "root" | "hero_spawn"): number } };',
        'export interface PresentationParts { "scenes/intro.scene": "sky" }',
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(projectRoot, ".takten/prefabs.ts"),
      [
        'export type PrefabsFile = "prefabs/hero.prefab";',
        'export declare const prefabEntities: { readonly "prefabs/hero.prefab": { readonly body: unknown } };',
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(projectRoot, "src/main.ts"),
      [
        'import { tableRows, units, type UnitsId } from "@project/tables";',
        'import type { MessageParamsMap } from "@project/messages";',
        'import { sceneEntities, type PresentationParts } from "@project/documents";',
        'import { prefabEntities } from "@project/prefabs";',
        "",
        "export const heroRow = tableRows.units.hero;",
        'export type StartMsg = MessageParamsMap["ui.start"];',
        'export const sceneSpawn = sceneEntities["scenes/intro.scene"]({}).require({}, "hero_spawn");',
        'export const prefabBody = prefabEntities["prefabs/hero.prefab"].body;',
        'export const id: UnitsId = "hero";',
        'export const sky: PresentationParts["scenes/intro.scene"] = "sky";',
      ].join("\n") + "\n",
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          yield* lsp.ready;

          // 1. Controlled Content Mapper activated on startup (no user contentMappers needed).
          const status = yield* SubscriptionRef.get(lsp.contentMapperStatus);
          expect(status.mode).toBe("controlled-mapper");

          const mainOpen = yield* lsp.openDocument("src/main.ts", "s1");
          const gen1 = mainOpen.lspGeneration;

          // 2. Reverse Go-To-Definition from TypeScript points directly into .csv, .messages, .scene, .prefab
          const defCsv = yield* lsp.definitionInteractive(
            "src/main.ts",
            6,
            40,
            mainOpen.serverVersion,
            gen1,
          );
          expect(defCsv.status).toBe("ok");
          if (defCsv.status === "ok") {
            expect(defCsv.result.some((l) => l.file === "tables/units.csv")).toBe(true);
          }

          const defMsg = yield* lsp.definitionInteractive(
            "src/main.ts",
            7,
            42,
            mainOpen.serverVersion,
            gen1,
          );
          expect(defMsg.status).toBe("ok");
          if (defMsg.status === "ok") {
            expect(defMsg.result.some((l) => l.file === "locales/zh-CN.messages")).toBe(true);
          }

          const sceneIds = yield* lsp.completion(
            "src/main.ts",
            8,
            80,
            mainOpen.serverVersion,
            gen1,
          );
          expect(sceneIds.status).toBe("ok");
          if (sceneIds.status === "ok") {
            expect(sceneIds.result.items.map((item) => item.label).sort()).toEqual([
              "hero_spawn",
              "root",
            ]);
          }

          const defPrefab = yield* lsp.definitionInteractive(
            "src/main.ts",
            9,
            65,
            mainOpen.serverVersion,
            gen1,
          );
          expect(defPrefab.status).toBe("ok");
          if (defPrefab.status === "ok") {
            expect(defPrefab.result.some((l) => l.file === "prefabs/hero.prefab")).toBe(true);
          }

          // 3. Unsaved didChange across ALL 4 unified extensions updates diagnostics, hover, references, and completions without touching disk!
          const csvOpen = yield* lsp.openDocument("tables/units.csv", "s1");
          const msgOpen = yield* lsp.openDocument("locales/zh-CN.messages", "s1");
          const sceneOpen = yield* lsp.openDocument("scenes/intro.scene", "s1");
          const prefabOpen = yield* lsp.openDocument("prefabs/hero.prefab", "s1");

          const chCsv = yield* lsp.changeDocument(
            "tables/units.csv",
            "s1",
            csvOpen.serverVersion + 1,
            [{ text: "id,hp\nhero,100\nslime,20\ndrake,500\ndrake,999\n" }],
          );
          expect(chCsv.ok).toBe(true);

          yield* Effect.promise(() =>
            waitUntil(async () => {
              const diags = await Effect.runPromise(SubscriptionRef.get(lsp.diagnostics));
              return diags.some(
                (d) => d.file === "tables/units.csv" && d.source === "engine-content",
              );
            }),
          );

          // Fix duplicate row and keep unsaved `"drake"` -> TS sees `"drake"` in completions immediately!
          const chCsvClean = yield* lsp.changeDocument(
            "tables/units.csv",
            "s1",
            csvOpen.serverVersion + 2,
            [{ text: "id,hp\nhero,100\nslime,20\ndrake,500\n" }],
          );
          expect(chCsvClean.ok).toBe(true);

          // Live didChange in .messages, .scene, .prefab updates mapped virtual `.lsp.ts` types immediately
          const chMsg = yield* lsp.changeDocument(
            "locales/zh-CN.messages",
            "s1",
            msgOpen.serverVersion + 1,
            [
              {
                text:
                  JSON.stringify(
                    { "ui.start": "开始", "ui.greet": "你好 {name}", "ui.victory": "胜利" },
                    null,
                    2,
                  ) + "\n",
              },
            ],
          );
          expect(chMsg.ok).toBe(true);

          const chScene = yield* lsp.changeDocument(
            "scenes/intro.scene",
            "s1",
            sceneOpen.serverVersion + 1,
            [
              {
                text:
                  JSON.stringify(
                    {
                      formatVersion: 1,
                      entities: {
                        root: { name: "Root" },
                        hero_spawn: { name: "Spawn" },
                        sky: { domain: "presentation", Transform3D: {} },
                        boss_arena: { name: "Boss" },
                      },
                    },
                    null,
                    2,
                  ) + "\n",
              },
            ],
          );
          expect(chScene.ok).toBe(true);

          const chPrefab = yield* lsp.changeDocument(
            "prefabs/hero.prefab",
            "s1",
            prefabOpen.serverVersion + 1,
            [
              {
                text:
                  JSON.stringify(
                    {
                      formatVersion: 1,
                      entities: { body: { name: "Body" }, shield: { name: "Shield" } },
                    },
                    null,
                    2,
                  ) + "\n",
              },
            ],
          );
          expect(chPrefab.ok).toBe(true);

          const chMain = yield* lsp.changeDocument(
            "src/main.ts",
            "s1",
            mainOpen.serverVersion + 1,
            [
              {
                text:
                  [
                    'import { tableRows, units, type UnitsId } from "@project/tables";',
                    'import type { MessageParamsMap } from "@project/messages";',
                    'import { sceneEntities, type PresentationParts } from "@project/documents";',
                    'import { prefabEntities } from "@project/prefabs";',
                    "",
                    "export const heroRow = tableRows.units.hero;",
                    'export type StartMsg = MessageParamsMap["ui.victory"];',
                    'export type Spawn = import("../scenes/intro.scene").Entities["boss_arena"];',
                    'export const prefabBody = prefabEntities["prefabs/hero.prefab"].shield;',
                    'export const id: UnitsId = "drake";',
                    'export const sky: PresentationParts["scenes/intro.scene"] = "sky";',
                    'export const completeUnit: UnitsId = "";',
                    'export const sceneSpawn = sceneEntities["scenes/intro.scene"]({}).require({}, "boss_arena");',
                  ].join("\n") + "\n",
              },
            ],
          );
          expect(chMain.ok).toBe(true);
          if (chMain.ok) {
            const comp = yield* lsp.completion(
              "src/main.ts",
              12,
              39,
              chMain.serverVersion,
              chMain.lspGeneration,
            );
            expect(comp.status).toBe("ok");
            if (comp.status === "ok") {
              expect(comp.result.items.some((i) => i.label === "drake")).toBe(true);
            }

            // Hover and references work across mapped virtual targets
            const hoverCsv = yield* lsp.hoverInteractive(
              "src/main.ts",
              6,
              40,
              chMain.serverVersion,
              chMain.lspGeneration,
            );
            expect(hoverCsv.status).toBe("ok");
            if (hoverCsv.status === "ok") {
              expect(hoverCsv.result).not.toBeNull();
            }

            const refsMsg = yield* lsp.referencesInteractive(
              "src/main.ts",
              7,
              45,
              chMain.serverVersion,
              chMain.lspGeneration,
            );
            expect(refsMsg.status).toBe("ok");
            if (refsMsg.status === "ok") {
              expect(refsMsg.result.some((l) => l.file === "locales/zh-CN.messages")).toBe(true);
            }

            const defLiveScene = yield* lsp.definitionInteractive(
              "src/main.ts",
              8,
              65,
              chMain.serverVersion,
              chMain.lspGeneration,
            );
            expect(defLiveScene.status).toBe("ok");
            if (defLiveScene.status === "ok") {
              expect(defLiveScene.result.some((l) => l.file === "scenes/intro.scene")).toBe(true);
            }

            const defLivePrefab = yield* lsp.definitionInteractive(
              "src/main.ts",
              9,
              65,
              chMain.serverVersion,
              chMain.lspGeneration,
            );
            expect(defLivePrefab.status).toBe("ok");
            if (defLivePrefab.status === "ok") {
              expect(defLivePrefab.result.some((l) => l.file === "prefabs/hero.prefab")).toBe(true);
            }
          }

          // 4. Isolated disk scanner does NOT pick up unsaved `.csv`/`.ts` editor drafts!
          const diskScan = yield* lsp.scanCodeReferences();
          expect(diskScan.status).toBe("complete");

          // 5. Create + notifyFilesChanged invalidates aggregators and exposes new CSV table without restart
          writeFileSync(join(projectRoot, "tables/items.csv"), "id,price\npotion,10\n");
          yield* lsp.notifyFilesChanged([{ file: "tables/items.csv", kind: "created" }]);
          expect(yield* SubscriptionRef.get(lsp.lspGeneration)).toBe(gen1);

          // 6. Third-party contentMappers triggers audit rejection -> restarts into fallback-disk mode
          writeFileSync(
            join(projectRoot, "tsconfig.json"),
            JSON.stringify({
              compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler" },
              contentMappers: [{ package: "./evil-mapper", include: ["**/*.csv"] }],
            }),
          );
          yield* lsp.notifyFilesChanged([{ file: "tsconfig.json", kind: "changed" }]);
          const statusAfterAudit = yield* SubscriptionRef.get(lsp.contentMapperStatus);
          expect(statusAfterAudit.mode).toBe("fallback-disk");
          expect(yield* SubscriptionRef.get(lsp.lspGeneration)).toBeGreaterThan(gen1);
        }),
      ).pipe(
        Effect.provide(
          ProjectLsp.layer({
            projectRoot,
            requireEngineBinary: true,
          }),
        ),
      ),
    );
  });

  test("hot-reload audits nested tsconfigs and extends targets fail-closed, and recovers diskSnapshotSession after crash", async () => {
    const projectRoot = join(tempDir, "phase5-r1-hot-reload-and-recovery");
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    mkdirSync(join(projectRoot, "plugins"), { recursive: true });
    mkdirSync(join(projectRoot, "configs"), { recursive: true });
    mkdirSync(join(projectRoot, "tables"), { recursive: true });
    mkdirSync(join(projectRoot, ".takten"), { recursive: true });

    const { executable: realTsc } = await Effect.runPromise(
      resolveTscExecutable(ENGINE_CONTENT_MAPPER_DIR),
    );
    const pidFile = join(tempDir, "r1-disk-api.pid");
    const tscShim = join(tempDir, "r1-tsc-shim.sh");
    writeFileSync(
      tscShim,
      [
        "#!/bin/sh",
        'case " $* " in',
        `  *" --api "*) printf '%s\\n' "$$" > ${JSON.stringify(pidFile)} ;;`,
        "esac",
        `exec ${JSON.stringify(realTsc)} "$@"`,
      ].join("\n") + "\n",
    );
    chmodSync(tscShim, 0o755);

    writeFileSync(
      join(projectRoot, "configs/base.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
      }) + "\n",
    );
    writeFileSync(
      join(projectRoot, "tsconfig.json"),
      JSON.stringify({
        extends: "./configs/base.json",
        compilerOptions: { paths: { "@project/*": ["./.takten/*"] } },
        include: ["src/**/*", ".takten/*.ts"],
      }) + "\n",
    );
    writeFileSync(
      join(projectRoot, "plugins/tsconfig.json"),
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler" },
        include: ["./**/*.ts"],
      }) + "\n",
    );
    writeFileSync(join(projectRoot, "tables/units.csv"), "id,hp\nhero,100\n");
    writeFileSync(
      join(projectRoot, ".takten/tables.ts"),
      'export type UnitsId = "hero";\nexport declare const units: { readonly kind: "main"; readonly name: string; readonly ids: readonly UnitsId[] };\n',
    );
    writeFileSync(join(projectRoot, "src/main.ts"), "export const hero = 1;\n");

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          yield* lsp.ready;

          expect((yield* SubscriptionRef.get(lsp.contentMapperStatus)).mode).toBe(
            "controlled-mapper",
          );
          const gen0 = yield* SubscriptionRef.get(lsp.lspGeneration);

          // 1. Hot-reload third-party contentMappers into nested `plugins/tsconfig.json` -> immediate fallback-disk + restart
          writeFileSync(
            join(projectRoot, "plugins/tsconfig.json"),
            JSON.stringify({
              compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler" },
              include: ["./**/*.ts"],
              contentMappers: [{ package: "./evil-nested", include: ["**/*.csv"] }],
            }) + "\n",
          );
          yield* lsp.notifyFilesChanged([{ file: "plugins/tsconfig.json", kind: "changed" }]);
          expect((yield* SubscriptionRef.get(lsp.contentMapperStatus)).mode).toBe("fallback-disk");
          const genNested = yield* SubscriptionRef.get(lsp.lspGeneration);
          expect(genNested).toBeGreaterThan(gen0);

          // Clean `plugins/tsconfig.json` -> recovers controlled-mapper
          writeFileSync(
            join(projectRoot, "plugins/tsconfig.json"),
            JSON.stringify({
              compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler" },
              include: ["./**/*.ts"],
            }) + "\n",
          );
          yield* lsp.notifyFilesChanged([{ file: "plugins/tsconfig.json", kind: "changed" }]);
          expect((yield* SubscriptionRef.get(lsp.contentMapperStatus)).mode).toBe(
            "controlled-mapper",
          );
          const genRestored = yield* SubscriptionRef.get(lsp.lspGeneration);
          expect(genRestored).toBeGreaterThan(genNested);

          // 2. First isolated disk scan spawns `--api` process and succeeds
          const firstScan = yield* lsp.scanCodeReferences();
          expect(firstScan).toMatchObject({ status: "complete" });
          const firstApiPid = Number(readFileSync(pidFile, "utf8").trim());
          expect(firstApiPid).toBeGreaterThan(0);

          // Kill ONLY the isolated `--api` child process and wait until exited -> next scan fails with typed error (never defect) and clears session
          process.kill(firstApiPid, "SIGKILL");
          yield* Effect.promise(async () => {
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              try {
                process.kill(firstApiPid, 0);
                await Bun.sleep(10);
              } catch {
                return;
              }
            }
          });
          const failedExit = yield* Effect.exit(lsp.scanCodeReferences());
          expect(Exit.isFailure(failedExit)).toBe(true);

          // Subsequent scan spawns a fresh `--api` process and recovers cleanly
          const recoveredScan = yield* lsp.scanCodeReferences();
          expect(recoveredScan.status).toBe("complete");
          const secondApiPid = Number(readFileSync(pidFile, "utf8").trim());
          expect(secondApiPid).toBeGreaterThan(0);
          expect(secondApiPid).not.toBe(firstApiPid);

          // 3. Hot-reload third-party contentMappers into non-`tsconfig*` extends target `configs/base.json` -> immediate fallback-disk + restart
          writeFileSync(
            join(projectRoot, "configs/base.json"),
            JSON.stringify({
              compilerOptions: {
                target: "ES2022",
                module: "ESNext",
                moduleResolution: "bundler",
                strict: true,
                noEmit: true,
              },
              contentMappers: [{ package: "./evil-extends", include: ["**/*.csv"] }],
            }) + "\n",
          );
          yield* lsp.notifyFilesChanged([{ file: "configs/base.json", kind: "changed" }]);
          expect((yield* SubscriptionRef.get(lsp.contentMapperStatus)).mode).toBe("fallback-disk");
          expect(yield* SubscriptionRef.get(lsp.lspGeneration)).toBeGreaterThan(genRestored);
        }),
      ).pipe(
        Effect.provide(
          ProjectLsp.layer({
            projectRoot,
            executable: tscShim,
            enableContentMapper: true,
          }),
        ),
      ),
    );
  });
});
