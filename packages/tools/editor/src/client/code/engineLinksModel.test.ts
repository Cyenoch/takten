import { describe, expect, test } from "bun:test";
import type { TsCodeRefSnapshot } from "@takten/tools-host/lsp";

import {
  ReverseNavigationController,
  encodeEngineLinkUri,
  extractComponentCodeLenses,
  extractEngineLinks,
  formatEngineHoverMarkdown,
  locateCsvLineForRowId,
  locateJsonLineForKey,
  openVisualEngineTarget,
  parseEngineLinkUri,
  resolveVisualTargetFromContent,
} from "./engineLinksModel";

describe("engineLinksModel bidirectional code <-> visual contract", () => {
  test("extracts table-row, message, document, and asset links with exact ranges and hover summaries", () => {
    const code = [
      'const heroRow = tables.units.get("hero_knight");',
      'const msg = i18n.t("ui.start");',
      'const nextScene = "scenes/level1.scene";',
      'const tex = "assets/sprites/hero.png";',
    ].join("\n");

    const knightStart = code.indexOf("hero_knight");
    const msgStart = code.indexOf("ui.start");

    const snapshot: TsCodeRefSnapshot = {
      status: "complete",
      revision: 1,
      epoch: 1,
      fileHashes: {},
      messagesCoverage: "complete",
      tablesCoverage: { units: { rows: "complete", columns: "complete" } },
      unknownReasons: [],
      missingMessageKeys: [],
      sites: [
        {
          target: { kind: "table-row", table: "units", key: "hero_knight" },
          confidence: "confirmed",
          location: { file: "src/main.ts", line: 1, column: 34 },
          startOffset: knightStart,
          endOffset: knightStart + "hero_knight".length,
        },
        {
          target: { kind: "message", key: "ui.start" },
          confidence: "confirmed",
          location: { file: "src/main.ts", line: 2, column: 20 },
          startOffset: msgStart,
          endOffset: msgStart + "ui.start".length,
        },
      ],
    };

    const links = extractEngineLinks("src/main.ts", code, {
      snapshot,
      documents: new Set(["scenes/level1.scene", "prefabs/hero.prefab"]),
      assets: new Set(["sprites/hero.png"]),
      assetsFolder: "assets/",
      tables: [
        {
          name: "units",
          file: "tables/units.csv",
          subpackage: null,
          boundToNameList: false,
          columns: [],
        },
      ],
      i18n: {
        dir: "locales",
        source: "zh-CN",
        sourceFile: "locales/zh-CN.messages",
        locales: ["zh-CN", "en"],
        files: { "zh-CN": "locales/zh-CN.messages", en: "locales/en.messages" },
        targetOverlays: {},
      },
    });

    expect(links.map((l) => l.kind)).toEqual(["table-row", "message", "document", "asset"]);
    expect(links[0]).toMatchObject({
      kind: "table-row",
      file: "tables/units.csv",
      rowId: "hero_knight",
      range: { startLine: 1, endLine: 1 },
    });
    expect(links[1]).toMatchObject({
      kind: "message",
      file: "locales/zh-CN.messages",
      key: "ui.start",
      range: { startLine: 2, endLine: 2 },
    });
    expect(links[2]).toMatchObject({
      kind: "document",
      file: "scenes/level1.scene",
      range: { startLine: 3, endLine: 3 },
    });
    expect(links[3]).toMatchObject({
      kind: "asset",
      file: "assets/sprites/hero.png",
      asset: "sprites/hero.png",
      range: { startLine: 4, endLine: 4 },
    });

    for (const link of links) {
      expect(parseEngineLinkUri(encodeEngineLinkUri(link))).toEqual(link);
    }

    const rowHover = formatEngineHoverMarkdown(links[0]!, {
      mainTables: { units: { hero_knight: { hp: 120, atk: 15 } } },
      runtimeMessages: {},
      sourceLocale: "zh-CN",
      documentEntityCount: () => 0,
    });
    expect(rowHover).toContain("units");
    expect(rowHover).toContain("hero_knight");
    expect(rowHover).toContain("120");

    const msgHover = formatEngineHoverMarkdown(links[1]!, {
      mainTables: {},
      runtimeMessages: { "zh-CN": { "ui.start": "开始游戏" }, en: { "ui.start": "Start Game" } },
      sourceLocale: "zh-CN",
      documentEntityCount: () => 0,
    });
    expect(msgHover).toContain("开始游戏");
    expect(msgHover).toContain("Start Game");
  });

  test("extracts defineComponent CodeLenses and locates JSON / CSV source lines for Visual -> Code", () => {
    const compCode = [
      'export const Hero = defineComponent("Hero", { hp: f64(10) });',
      "export const Vital = defineComponent(",
      '  "Vital",',
      "  { max: f64(100) },",
      ");",
    ].join("\n");

    const lenses = extractComponentCodeLenses(compCode, new Set(["Hero", "Vital"]), (name) =>
      name === "Hero" ? 3 : 0,
    );
    expect(lenses).toEqual([
      { component: "Hero", line: 1, column: 21, usageCount: 3 },
      { component: "Vital", line: 2, column: 22, usageCount: 0 },
    ]);

    const sceneJson = JSON.stringify(
      {
        entities: {
          root: { name: "Root" },
          player_1: { name: "Hero", components: {} },
        },
      },
      null,
      2,
    );
    expect(locateJsonLineForKey(sceneJson, "player_1")).toEqual({ line: 6, column: 5 });

    const csvText = ["id,hp,atk", "slime,20,3", "hero_knight,120,15"].join("\n");
    expect(locateCsvLineForRowId(csvText, "hero_knight")).toEqual({ line: 3, column: 1 });
  });

  test("openVisualEngineTarget routes table-column without empty string rowId", () => {
    const calls: Array<{
      readonly fn: string;
      readonly args: readonly unknown[];
    }> = [];
    const targetCalls: string[] = [];
    const range = { startLine: 1, startColumn: 1, endLine: 1, endColumn: 5 };

    openVisualEngineTarget(
      {
        kind: "table-column",
        table: "units",
        file: "tables/units.csv",
        column: "hp",
        range,
      },
      {
        canOpen: () => true,
        goTo: (file, entities) => calls.push({ fn: "goTo", args: [file, entities] }),
        focusCell: (file, rowId, column) =>
          calls.push({ fn: "focusCell", args: [file, rowId, column] }),
        focusAsset: (file) => calls.push({ fn: "focusAsset", args: [file] }),
      },
      () => {
        targetCalls.push("visual");
      },
    );

    expect(targetCalls).toEqual(["visual"]);
    expect(calls).toEqual([{ fn: "focusCell", args: ["tables/units.csv", undefined, "hp"] }]);
  });

  test("resolveVisualTargetFromContent resolves all 4 unified extensions and rejects malformed/unsafe targets", () => {
    const csv = ["id,hp,atk", "slime,20,3", "hero_knight,120,15"].join("\n");
    expect(
      resolveVisualTargetFromContent({ file: "tables/units.csv", text: csv, line: 3, column: 1 }),
    ).toMatchObject({
      ok: true,
      target: { kind: "table-row", table: "units", file: "tables/units.csv", rowId: "hero_knight" },
    });
    expect(
      resolveVisualTargetFromContent({ file: "tables/units.csv", text: csv, line: 3, column: 15 }),
    ).toMatchObject({
      ok: true,
      target: {
        kind: "table-row",
        table: "units",
        file: "tables/units.csv",
        rowId: "hero_knight",
        column: "hp",
      },
    });
    expect(
      resolveVisualTargetFromContent({ file: "tables/units.csv", text: csv, line: 1, column: 4 }),
    ).toMatchObject({
      ok: true,
      target: { kind: "table-column", table: "units", file: "tables/units.csv", column: "hp" },
    });

    const messagesText = '{\n  "ui.start": "Start",\n  "ui.end": "End"\n}\n';
    expect(
      resolveVisualTargetFromContent({
        file: "locales/en.messages",
        text: messagesText,
        line: 3,
        column: 5,
      }),
    ).toMatchObject({
      ok: true,
      target: { kind: "message", file: "locales/en.messages", key: "ui.end" },
    });

    const sceneText = JSON.stringify(
      { formatVersion: 1, entities: { root: { name: "Root" }, hero: { name: "Hero" } } },
      null,
      2,
    );
    const heroLine = sceneText.split("\n").findIndex((l) => l.includes('"hero"')) + 1;
    expect(
      resolveVisualTargetFromContent({
        file: "scenes/intro.scene",
        text: sceneText,
        line: heroLine,
        column: 6,
      }),
    ).toMatchObject({
      ok: true,
      target: { kind: "document", file: "scenes/intro.scene", entityId: "hero" },
    });

    expect(
      resolveVisualTargetFromContent({
        file: "prefabs/hero.prefab",
        text: sceneText,
        line: heroLine,
        column: 6,
      }),
    ).toMatchObject({
      ok: true,
      target: { kind: "document", file: "prefabs/hero.prefab", entityId: "hero" },
    });

    // Reject malformed, array-root, missing entities, reserved paths, traversal, and non-content extensions
    expect(
      resolveVisualTargetFromContent({
        file: "tables/units.csv",
        text: 'id\n"unterminated',
        line: 2,
      }),
    ).toMatchObject({ ok: false, reason: "malformed-content" });
    expect(
      resolveVisualTargetFromContent({ file: "locales/en.messages", text: "{ invalid", line: 1 }),
    ).toMatchObject({ ok: false, reason: "malformed-content" });
    expect(
      resolveVisualTargetFromContent({ file: "scenes/intro.scene", text: "{}", line: 1 }),
    ).toMatchObject({ ok: false, reason: "malformed-content" });
    expect(
      resolveVisualTargetFromContent({ file: "../outside/units.csv", text: csv }),
    ).toMatchObject({ ok: false, reason: "invalid-path" });
    expect(resolveVisualTargetFromContent({ file: ".takten/tables.csv", text: csv })).toMatchObject(
      { ok: false, reason: "invalid-path" },
    );
    expect(resolveVisualTargetFromContent({ file: ".Takten/units.csv", text: csv })).toMatchObject({
      ok: false,
      reason: "invalid-path",
    });
    expect(resolveVisualTargetFromContent({ file: ".GIT/config", text: "" })).toMatchObject({
      ok: false,
      reason: "invalid-path",
    });
    expect(
      resolveVisualTargetFromContent({ file: "src/main.ts", text: "export {};" }),
    ).toMatchObject({ ok: false, reason: "unsupported-target" });

    // Refuses to enter visual mode when visual host cannot open the target
    let enteredVisual = false;
    const sampleRange = { startLine: 1, startColumn: 1, endLine: 1, endColumn: 5 };
    const refused = openVisualEngineTarget(
      { kind: "document", file: "scenes/missing.scene", range: sampleRange },
      {
        canOpen: () => false,
        goTo: () => {},
        focusCell: () => {},
        focusAsset: () => {},
      },
      () => {
        enteredVisual = true;
      },
    );
    expect(refused.ok).toBe(false);
    expect(enteredVisual).toBe(false);
  });

  test("ReverseNavigationController guards stale concurrent races, dispose, Alt source fallback, and errors", async () => {
    const events: string[] = [];
    const notices: Array<{ readonly title: string; readonly description: string }> = [];
    let abortedFirstSignal = false;
    let resolveFirstRead!: (val: { readonly text: string; readonly binary: boolean }) => void;

    const controller = new ReverseNavigationController({
      visualNav: {
        canOpen: (file) => file !== "scenes/unsupported.scene",
        goTo: (file, entities) => events.push(`goTo:${file}:${entities.join(",")}`),
        focusCell: (file, rowId, col) =>
          events.push(`focusCell:${file}:${rowId ?? ""}:${col ?? ""}`),
        focusAsset: (file) => events.push(`focusAsset:${file}`),
      },
      getOpenDocuments: () => undefined,
      getDirtyBufferText: () => undefined,
      readTargetFile: (file, signal) => {
        if (file === "tables/slow.csv") {
          signal.addEventListener("abort", () => {
            abortedFirstSignal = true;
          });
          return new Promise((res) => {
            resolveFirstRead = res;
          });
        }
        if (file === "locales/zh-CN.messages") {
          return Promise.resolve({ text: '{\n  "ui.ok": "确定"\n}\n', binary: false });
        }
        if (file === "scenes/missing.scene") {
          return Promise.reject(new Error("Not found"));
        }
        return Promise.resolve({ text: "id\na\n", binary: false });
      },
      openSourceFile: async (file, line, col) => {
        events.push(`source:${file}:${line ?? ""}:${col ?? ""}`);
      },
      handoffCleanManagedTabs: async () => {
        events.push("handoff");
      },
      enterVisualMode: () => {
        events.push("visual");
      },
      notifyError: (title, description) => {
        notices.push({ title, description });
      },
    });

    // 1. Concurrent jump overrides & aborts stale in-flight request via AbortSignal + epoch
    const jumpSlow = controller.jump({ file: "tables/slow.csv", line: 2, column: 1 });
    expect(controller.state).toMatchObject({ status: "resolving", file: "tables/slow.csv" });

    const jumpFast = await controller.jump({ file: "locales/zh-CN.messages", line: 2, column: 4 });
    expect(abortedFirstSignal).toBe(true);
    expect(jumpFast).toMatchObject({ status: "navigated", mode: "visual" });
    resolveFirstRead({ text: "id\nstale\n", binary: false });
    expect(await jumpSlow).toEqual({ status: "cancelled" });
    expect(events).toEqual(["handoff", "visual", "focusCell:locales/zh-CN.messages:ui.ok:"]);

    // 2. Alt source fallback opens Monaco instead of visual mode
    events.length = 0;
    const jumpAlt = await controller.jump({
      file: "locales/zh-CN.messages",
      line: 2,
      column: 4,
      mode: "source",
    });
    expect(jumpAlt).toEqual({ status: "navigated", mode: "source" });
    expect(events).toEqual(["source:locales/zh-CN.messages:2:4"]);

    // 3. Error target updates state to "error" and notifies without switching mode
    events.length = 0;
    const errRes = await controller.jump({ file: "scenes/missing.scene", line: 1, column: 1 });
    expect(errRes).toMatchObject({ status: "error" });
    expect(controller.state).toMatchObject({ status: "error", file: "scenes/missing.scene" });
    expect(notices.length).toBe(1);
    expect(events).toEqual([]);

    // 4. Dispose prevents any post-unmount jump
    controller.dispose();
    expect(await controller.jump({ file: "tables/a.csv", line: 1, column: 1 })).toEqual({
      status: "cancelled",
    });
  });
});
