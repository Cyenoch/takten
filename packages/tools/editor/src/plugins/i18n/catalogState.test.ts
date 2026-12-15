import type { DataRoot } from "@takten/commands";
import { describe, expect, test } from "bun:test";
import type { Range } from "@tanstack/react-virtual";

import { ReloadGate } from "../../client/codeChannel";
import {
  createPinnedRangeExtractor,
  extractConflictActual,
  type ContentTargetUsage,
  type I18nMeta,
} from "../../client/contentState";
import { Store } from "../../client/store";
import {
  attachCatalogDraftSession,
  getCatalogDraftSession,
  type CatalogDraftHost,
} from "./catalogDraftSession";
import {
  adjacentCatalogKey,
  buildCatalogRows,
  buildCommitCommand,
  buildCreateKeyCommand,
  catalogCellReducer,
  catalogTabsOf,
  classifyCatalogFile,
  computeLocaleCompletion,
  computeNamespaceTree,
  decideDraftTransition,
  defaultSampleParams,
  escapeAttrValue,
  filterCatalogRows,
  findNextMissingKey,
  formatExpectedValue,
  guardKeyMutation,
  hasActiveLocalDraft,
  isCellDirty,
  isRowConfirmedUnused,
  matchesNamespace,
  readCatalogMap,
  renderCatalogPreview,
  summarizeCatalogCounts,
  validateCatalogDraft,
  visibleNamespaceItems,
  withRetainedActiveRow,
  type ActiveCell,
  type CatalogFileRole,
} from "./catalogState";

const META: I18nMeta = {
  dir: "locales",
  source: "zh-CN",
  sourceFile: "locales/zh-CN.messages",
  locales: ["en", "ja"],
  files: {
    "zh-CN": "locales/zh-CN.messages",
    en: "locales/en.messages",
    ja: "locales/ja.messages",
  },
  targetOverlays: {
    wechat: {
      "zh-CN": "locales/zh-CN.wechat.messages",
      en: "locales/en.wechat.messages",
    },
  },
};

function makeUsage(key: string, overrides: Partial<ContentTargetUsage> = {}): ContentTargetUsage {
  return {
    target: { kind: "message", key },
    confirmedCode: 0,
    possibleCode: 0,
    dataRefs: [],
    sceneRefs: [],
    totalCount: 0,
    coverage: "complete",
    unknownReasons: [],
    codeSites: [],
    ...overrides,
  };
}

describe("ActiveCell 4-state machine & conditional ExpectedValue commits", () => {
  test("first edit on a missing translation uses { kind: 'absent' } and conflict retry sends expected: actual", () => {
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };

    // 1. Begin editing a missing translation key -> baseExpected MUST be { kind: "absent" }.
    let state: ActiveCell = { kind: "idle" };
    state = catalogCellReducer(state, {
      type: "beginEdit",
      file: "locales/en.messages",
      key: "menu.start",
      currentValue: undefined,
    });
    expect(state).toEqual({
      kind: "editing",
      file: "locales/en.messages",
      key: "menu.start",
      baseExpected: { kind: "absent" },
      draftText: "",
    });

    // 2. Type draft and build initial conditional data.set payload.
    state = catalogCellReducer(state, { type: "changeDraft", text: "Play" });
    if (state.kind !== "editing") throw new Error("expected editing");
    expect(buildCommitCommand(state, localeRole)).toEqual({
      file: "locales/en.messages",
      path: ["menu.start"],
      value: "Play",
      expected: { kind: "absent" },
    });

    // 3. Submit enters `submitting` with requestId 1; CONFLICT transitions to `conflict` preserving draftText.
    const parsedConflict = extractConflictActual({
      code: "CONFLICT",
      message: "value changed",
      actual: { kind: "value", value: "Start Game" },
    });
    expect(parsedConflict).not.toBeNull();
    state = catalogCellReducer(state, { type: "submitStart", requestId: 1 });
    expect(state).toEqual({
      kind: "submitting",
      requestId: 1,
      file: "locales/en.messages",
      key: "menu.start",
      baseExpected: { kind: "absent" },
      draftText: "Play",
      fromConflict: false,
    });
    state = catalogCellReducer(state, {
      type: "submitConflict",
      requestId: 1,
      actual: parsedConflict!.actual,
      message: parsedConflict!.message,
    });
    expect(state).toEqual({
      kind: "conflict",
      file: "locales/en.messages",
      key: "menu.start",
      draftText: "Play",
      actual: { kind: "value", value: "Start Game" },
      message: "value changed",
    });
    if (state.kind !== "conflict") throw new Error("expected conflict");
    expect(formatExpectedValue(state.actual)).toBe("Start Game");
    expect(formatExpectedValue({ kind: "absent" })).toBe("(cleared)");

    // 4. Retrying ("Overwrite") sends expected: actual (never blind overwrite).
    expect(buildCommitCommand(state, localeRole)).toEqual({
      file: "locales/en.messages",
      path: ["menu.start"],
      value: "Play",
      expected: { kind: "value", value: "Start Game" },
    });

    // 5. Commit with requestId 2 succeeds -> idle.
    state = catalogCellReducer(state, { type: "submitStart", requestId: 2 });
    expect(state.kind).toBe("submitting");
    if (state.kind !== "submitting") throw new Error("expected submitting");
    expect(state.fromConflict).toBe(true);
    state = catalogCellReducer(state, { type: "submitSuccess", requestId: 2 });
    expect(state).toEqual({ kind: "idle" });
  });

  test("submitting state blocks duplicate submits and mid-flight target switches, and ignores late responses", () => {
    let state: ActiveCell = catalogCellReducer(
      { kind: "idle" },
      {
        type: "beginEdit",
        file: "locales/en.messages",
        key: "menu.start",
        currentValue: "Start",
      },
    );
    state = catalogCellReducer(state, { type: "changeDraft", text: "Play" });
    const submitting = catalogCellReducer(state, { type: "submitStart", requestId: 7 });
    expect(submitting.kind).toBe("submitting");

    // Duplicate submitStart, beginEdit to another cell, cancel, keepExternal, keyRemoved are all ignored while submitting.
    expect(catalogCellReducer(submitting, { type: "submitStart", requestId: 8 })).toBe(submitting);
    expect(
      catalogCellReducer(submitting, {
        type: "beginEdit",
        file: "locales/en.messages",
        key: "menu.quit",
        currentValue: "Quit",
      }),
    ).toBe(submitting);
    expect(catalogCellReducer(submitting, { type: "cancel" })).toBe(submitting);
    expect(catalogCellReducer(submitting, { type: "keepExternal" })).toBe(submitting);
    expect(catalogCellReducer(submitting, { type: "keyRemoved", key: "menu.start" })).toBe(
      submitting,
    );

    // Late response with mismatched requestId cannot clear or corrupt the active submission.
    expect(catalogCellReducer(submitting, { type: "submitSuccess", requestId: 6 })).toBe(
      submitting,
    );
    expect(
      catalogCellReducer(submitting, {
        type: "submitConflict",
        requestId: 6,
        actual: { kind: "absent" },
        message: "stale",
      }),
    ).toBe(submitting);
    expect(
      catalogCellReducer(submitting, { type: "submitError", requestId: 6, message: "stale" }),
    ).toBe(submitting);

    // Switching files while submitting preserves the pending submission so its matching requestId
    // response still settles cleanly (never dropped), while stale requestIds remain ignored.
    const preservedSubmitting = catalogCellReducer(submitting, { type: "fileChanged" });
    expect(preservedSubmitting).toBe(submitting);
    expect(catalogCellReducer(preservedSubmitting, { type: "submitSuccess", requestId: 6 })).toBe(
      preservedSubmitting,
    );
    expect(
      catalogCellReducer(preservedSubmitting, {
        type: "submitConflict",
        requestId: 7,
        actual: { kind: "value", value: "Other" },
        message: "conflict after file switch",
      }),
    ).toEqual({
      kind: "conflict",
      file: "locales/en.messages",
      key: "menu.start",
      draftText: "Play",
      actual: { kind: "value", value: "Other" },
      message: "conflict after file switch",
    });

    // After settling to idle and starting a new edit on another file, late responses from requestId 7
    // cannot clobber the new cell.
    let nextFileState = catalogCellReducer(preservedSubmitting, {
      type: "submitSuccess",
      requestId: 7,
    });
    expect(nextFileState).toEqual({ kind: "idle" });
    nextFileState = catalogCellReducer(nextFileState, {
      type: "beginEdit",
      file: "locales/ja.messages",
      key: "menu.quit",
      currentValue: "終了",
    });
    expect(catalogCellReducer(nextFileState, { type: "submitSuccess", requestId: 7 })).toBe(
      nextFileState,
    );
    expect(
      catalogCellReducer(nextFileState, {
        type: "submitConflict",
        requestId: 7,
        actual: { kind: "value", value: "Other" },
        message: "late conflict",
      }),
    ).toBe(nextFileState);
  });

  test("unified draft transition guard protects dirty edits, conflicts, and submitting cells from silent loss", () => {
    expect(hasActiveLocalDraft({ kind: "idle" })).toBe(false);
    expect(decideDraftTransition({ kind: "idle" })).toEqual({ kind: "proceed" });

    // Clean editing draft -> proceed (not dirty, still defers page reload while open).
    const clean = catalogCellReducer(
      { kind: "idle" },
      {
        type: "beginEdit",
        file: "locales/en.messages",
        key: "menu.start",
        currentValue: "Start",
      },
    );
    expect(isCellDirty(clean)).toBe(false);
    expect(hasActiveLocalDraft(clean)).toBe(true);
    expect(decideDraftTransition(clean, { file: "locales/en.messages", key: "menu.quit" })).toEqual(
      { kind: "proceed" },
    );
    expect(catalogCellReducer(clean, { type: "fileChanged" })).toEqual({ kind: "idle" });

    // Dirty editing draft -> commit-first before switching rows/tabs/clearing, preserved on fileChanged.
    const dirty = catalogCellReducer(clean, { type: "changeDraft", text: "Play" });
    expect(isCellDirty(dirty)).toBe(true);
    expect(decideDraftTransition(dirty, { file: "locales/en.messages", key: "menu.quit" })).toEqual(
      { kind: "commit-first", key: "menu.start" },
    );
    expect(
      decideDraftTransition(dirty, { file: "locales/en.messages", key: "menu.start" }),
    ).toEqual({ kind: "proceed" });
    expect(catalogCellReducer(dirty, { type: "fileChanged" })).toBe(dirty);

    // Submitting & conflict -> explicitly blocked; beginEdit cannot overwrite conflict.
    const submitting = catalogCellReducer(dirty, { type: "submitStart", requestId: 1 });
    const subDecision = decideDraftTransition(submitting);
    expect(subDecision.kind).toBe("block");

    const conflict = catalogCellReducer(submitting, {
      type: "submitConflict",
      requestId: 1,
      actual: { kind: "value", value: "Begin" },
      message: "changed",
    });
    const conflictDecision = decideDraftTransition(conflict, {
      file: "locales/en.messages",
      key: "menu.quit",
    });
    expect(conflictDecision.kind).toBe("block");
    expect(
      catalogCellReducer(conflict, {
        type: "beginEdit",
        file: "locales/en.messages",
        key: "menu.quit",
        currentValue: "Quit",
      }),
    ).toBe(conflict);
    expect(catalogCellReducer(conflict, { type: "fileChanged" })).toBe(conflict);
    expect(escapeAttrValue('a"b\\c')).toBe('a\\"b\\\\c');
  });

  test("submitError restores editing or conflict depending on origin; validationError stays in editing", () => {
    let state: ActiveCell = catalogCellReducer(
      { kind: "idle" },
      {
        type: "beginEdit",
        file: "locales/zh-CN.messages",
        key: "menu.start",
        currentValue: "开始",
      },
    );
    state = catalogCellReducer(state, {
      type: "validationError",
      message: "Source message cannot be empty",
    });
    expect(state).toMatchObject({ kind: "editing", error: "Source message cannot be empty" });

    // Error from normal submit returns to editing with error message.
    state = catalogCellReducer(state, { type: "submitStart", requestId: 1 });
    state = catalogCellReducer(state, { type: "submitError", requestId: 1, message: "network" });
    expect(state).toMatchObject({ kind: "editing", error: "network" });

    // Error from conflict retry returns to conflict preserving actual.
    state = catalogCellReducer(state, { type: "submitStart", requestId: 2 });
    state = catalogCellReducer(state, {
      type: "submitConflict",
      requestId: 2,
      actual: { kind: "value", value: "开始游戏" },
      message: "conflict",
    });
    state = catalogCellReducer(state, { type: "submitStart", requestId: 3 });
    state = catalogCellReducer(state, { type: "submitError", requestId: 3, message: "offline" });
    expect(state).toEqual({
      kind: "conflict",
      file: "locales/zh-CN.messages",
      key: "menu.start",
      draftText: "开始",
      actual: { kind: "value", value: "开始游戏" },
      message: "offline",
    });
  });

  test("buildCreateKeyCommand uses conditional expected: { kind: 'absent' } to prevent concurrent overwrite", () => {
    expect(buildCreateKeyCommand("locales/zh-CN.messages", "shop.buy", "购买")).toEqual({
      file: "locales/zh-CN.messages",
      path: ["shop.buy"],
      value: "购买",
      expected: { kind: "absent" },
    });
  });

  test("clearing a target locale or overlay entry omits value while preserving expected", () => {
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };
    let state: ActiveCell = catalogCellReducer(
      { kind: "idle" },
      {
        type: "beginEdit",
        file: "locales/en.messages",
        key: "menu.start",
        currentValue: "Start",
      },
    );
    state = catalogCellReducer(state, { type: "changeDraft", text: "" });
    if (state.kind !== "editing") throw new Error("expected editing");
    const cmd = buildCommitCommand(state, localeRole);
    expect(cmd).toEqual({
      file: "locales/en.messages",
      path: ["menu.start"],
      expected: { kind: "value", value: "Start" },
    });
    expect("value" in cmd).toBe(false);
  });

  test("fileChanged, keepExternal, and matching keyRemoved reset editing activeCell without disturbing unrelated keys", () => {
    const editing = catalogCellReducer(
      { kind: "idle" },
      {
        type: "beginEdit",
        file: "locales/zh-CN.messages",
        key: "menu.start",
        currentValue: "开始",
      },
    );
    // Deleting an unrelated key does not disturb the current draft.
    expect(catalogCellReducer(editing, { type: "keyRemoved", key: "other.key" })).toBe(editing);
    // Deleting the active key while the draft is clean resets to idle.
    expect(catalogCellReducer(editing, { type: "keyRemoved", key: "menu.start" })).toEqual({
      kind: "idle",
    });
    // Deleting the active key while the draft is DIRTY transitions to conflict(actual: absent) preserving draftText!
    const dirty = catalogCellReducer(editing, { type: "changeDraft", text: "立即开始" });
    const absentConflict = catalogCellReducer(dirty, { type: "keyRemoved", key: "menu.start" });
    expect(absentConflict).toEqual({
      kind: "conflict",
      file: "locales/zh-CN.messages",
      key: "menu.start",
      draftText: "立即开始",
      actual: { kind: "absent" },
      message: 'Key "menu.start" was deleted externally',
    });
    // A conflict (including actual: absent) is NEVER cleared by repeated keyRemoved events.
    expect(catalogCellReducer(absentConflict, { type: "keyRemoved", key: "menu.start" })).toBe(
      absentConflict,
    );
    // Re-submitting from absentConflict sends expected: { kind: "absent" } to recreate the source key cleanly.
    if (absentConflict.kind !== "conflict") throw new Error("expected conflict");
    expect(buildCommitCommand(absentConflict, { kind: "source", locale: "zh-CN" })).toEqual({
      file: "locales/zh-CN.messages",
      path: ["menu.start"],
      value: "立即开始",
      expected: { kind: "absent" },
    });
    // withRetainedActiveRow keeps the concurrently deleted active key visible in the row list.
    const remainingRows = buildCatalogRows(
      readCatalogMap({ "menu.quit": "退出" }),
      readCatalogMap({ "menu.quit": "退出" }),
      { kind: "source", locale: "zh-CN" },
    );
    const retained = withRetainedActiveRow(remainingRows, absentConflict, "locales/zh-CN.messages");
    expect(retained.map((r) => r.key)).toEqual(["menu.start", "menu.quit"]);

    expect(catalogCellReducer(editing, { type: "fileChanged" })).toEqual({ kind: "idle" });
    expect(catalogCellReducer(editing, { type: "keepExternal" })).toEqual({ kind: "idle" });
    expect(extractConflictActual({ code: "NOT_ALLOWED", message: "blocked" })).toBeNull();
  });
});

describe("file role classification, multi-level namespace tree, strict unused filter & rangeExtractor pin", () => {
  test("classifies only managed catalog files and rejects unmanaged custom .messages files", () => {
    expect(classifyCatalogFile("locales/zh-CN.messages", META)).toEqual({
      kind: "source",
      locale: "zh-CN",
    });
    expect(classifyCatalogFile("locales/en.messages", META)).toEqual({
      kind: "locale",
      locale: "en",
    });
    expect(classifyCatalogFile("locales/zh-CN.wechat.messages", META)).toEqual({
      kind: "overlay",
      target: "wechat",
      locale: "zh-CN",
      isSourceLocale: true,
    });
    expect(classifyCatalogFile("locales/en.wechat.messages", META)).toEqual({
      kind: "overlay",
      target: "wechat",
      locale: "en",
      isSourceLocale: false,
    });
    // Custom unmanaged .messages files must return null so FileKind.matches does not hijack them.
    expect(classifyCatalogFile("other/foo.messages", META)).toBeNull();
    expect(classifyCatalogFile("locales/custom.messages", META)).toBeNull();
    expect(classifyCatalogFile("locales/zh-CN.messages", null)).toBeNull();
    expect(catalogTabsOf(META).map((t) => t.label)).toEqual([
      "zh-CN (Source)",
      "en",
      "ja",
      "en · wechat",
      "zh-CN · wechat",
    ]);
  });

  test("builds multi-level dot-delimited namespace tree with collapse support and exact prefix matching", () => {
    const sourceMap = readCatalogMap({
      "shop.title": "商店",
      "shop.weapons.sword": "剑",
      "shop.weapons.bow": "弓",
      "shop.items.potion": "药水",
      "menu.start": "开始",
      standalone: "独立键",
    });
    const rows = buildCatalogRows(sourceMap, sourceMap, { kind: "source", locale: "zh-CN" });
    const tree = computeNamespaceTree(rows);

    expect(
      tree.map((n) => ({
        prefix: n.prefix,
        label: n.label,
        parent: n.parent,
        depth: n.depth,
        count: n.count,
        hasChildren: n.hasChildren,
      })),
    ).toEqual([
      { prefix: "", label: "All", parent: "", depth: 0, count: 6, hasChildren: false },
      { prefix: "menu", label: "menu", parent: "", depth: 0, count: 1, hasChildren: false },
      { prefix: "shop", label: "shop", parent: "", depth: 0, count: 4, hasChildren: true },
      {
        prefix: "shop.items",
        label: "items",
        parent: "shop",
        depth: 1,
        count: 1,
        hasChildren: false,
      },
      {
        prefix: "shop.weapons",
        label: "weapons",
        parent: "shop",
        depth: 1,
        count: 2,
        hasChildren: false,
      },
      {
        prefix: "__root__",
        label: "(Ungrouped)",
        parent: "",
        depth: 0,
        count: 1,
        hasChildren: false,
      },
    ]);

    // Collapsing "shop" hides its children while keeping "shop" itself and siblings visible.
    expect(visibleNamespaceItems(tree, new Set(["shop"])).map((n) => n.prefix)).toEqual([
      "",
      "menu",
      "shop",
      "__root__",
    ]);

    // Prefix matching works at every level.
    expect(matchesNamespace("shop.weapons.sword", "shop")).toBe(true);
    expect(matchesNamespace("shop.weapons.sword", "shop.weapons")).toBe(true);
    expect(matchesNamespace("shop.items.potion", "shop.weapons")).toBe(false);
    expect(matchesNamespace("standalone", "__root__")).toBe(true);
    expect(matchesNamespace("shop.title", "__root__")).toBe(false);

    const shopWeaponsRows = filterCatalogRows(rows, {
      search: "",
      filter: "all",
      namespace: "shop.weapons",
    });
    expect(shopWeaponsRows.map((r) => r.key)).toEqual(["shop.weapons.bow", "shop.weapons.sword"]);
  });

  test("unused filter and count strictly exclude non-complete coverage even when totalCount is 0", () => {
    const sourceMap = readCatalogMap({
      "a.unused": "真正未引用",
      "b.unknown": "动态调用未知",
      "c.stale": "分析过期",
      "d.unavailable": "LSP不可用",
      "e.used": "已被引用",
    });
    const rows = buildCatalogRows(sourceMap, sourceMap, { kind: "source", locale: "zh-CN" });
    const usageByKey = new Map<string, ContentTargetUsage>([
      ["a.unused", makeUsage("a.unused", { coverage: "complete", totalCount: 0 })],
      ["b.unknown", makeUsage("b.unknown", { coverage: "unknown-code", totalCount: 0 })],
      ["c.stale", makeUsage("c.stale", { coverage: "stale", totalCount: 0 })],
      ["d.unavailable", makeUsage("d.unavailable", { coverage: "unavailable", totalCount: 0 })],
      ["e.used", makeUsage("e.used", { coverage: "complete", confirmedCode: 1, totalCount: 1 })],
    ]);

    expect(isRowConfirmedUnused(usageByKey.get("a.unused"))).toBe(true);
    expect(isRowConfirmedUnused(usageByKey.get("b.unknown"))).toBe(false);
    expect(isRowConfirmedUnused(usageByKey.get("c.stale"))).toBe(false);
    expect(isRowConfirmedUnused(usageByKey.get("d.unavailable"))).toBe(false);
    expect(isRowConfirmedUnused(undefined)).toBe(false);

    expect(summarizeCatalogCounts(rows, usageByKey)).toEqual({
      all: 5,
      missing: 0,
      error: 0,
      unused: 1,
    });
    expect(
      filterCatalogRows(rows, {
        search: "",
        filter: "unused",
        namespace: "",
        usageByKey,
      }).map((r) => r.key),
    ).toEqual(["a.unused"]);
  });

  test("differentiates source vs target locale vs target overlay row statuses and preserves __proto__", () => {
    const sourceMap = readCatalogMap(
      JSON.parse(
        '{"__proto__":"原型文案","menu.start":"开始","hud.eggs":"{count, plural, other {# 颗蛋}}","bad.icu":"{n, plural, one {#}}"}',
      ),
    );
    const enMap = readCatalogMap({
      "menu.start": "Start",
      "hud.eggs": "",
    });
    const overlayMap = readCatalogMap({
      "menu.start": "",
    });

    const sourceRows = buildCatalogRows(sourceMap, sourceMap, { kind: "source", locale: "zh-CN" });
    expect(sourceRows.find((r) => r.key === "__proto__")?.currentText).toBe("原型文案");
    expect(sourceRows.find((r) => r.key === "bad.icu")?.status).toBe("error");

    const enRows = buildCatalogRows(sourceMap, enMap, { kind: "locale", locale: "en" });
    expect(enRows.find((r) => r.key === "menu.start")?.status).toBe("ok");
    // Empty "" in a target locale is treated as missing/untranslated (fallback to source).
    expect(enRows.find((r) => r.key === "hud.eggs")?.status).toBe("missing");
    expect(enRows.find((r) => r.key === "hud.eggs")?.currentText).toBeUndefined();

    // Empty "" on disk in a target overlay is flagged as an error, while omitted keys remain ok.
    const overlayRows = buildCatalogRows(sourceMap, overlayMap, {
      kind: "overlay",
      target: "wechat",
      locale: "zh-CN",
      isSourceLocale: true,
    });
    expect(overlayRows.find((r) => r.key === "menu.start")?.status).toBe("error");
    expect(overlayRows.find((r) => r.key === "hud.eggs")?.status).toBe("ok");
  });

  test("filterCatalogRows retains activeKey across search, status, and namespace filters; shared rangeExtractor pins active index", () => {
    const sourceMap = readCatalogMap({
      "menu.start": "开始",
      "menu.quit": "退出",
      "hud.eggs": "{count, plural, other {# 颗蛋}}",
    });
    const enMap = readCatalogMap({
      "menu.start": "Start",
    });
    const rows = buildCatalogRows(sourceMap, enMap, { kind: "locale", locale: "en" });
    const usageByKey = new Map<string, ContentTargetUsage>([
      ["menu.start", makeUsage("menu.start", { confirmedCode: 2, totalCount: 2 })],
      ["menu.quit", makeUsage("menu.quit")],
      ["hud.eggs", makeUsage("hud.eggs", { confirmedCode: 1, totalCount: 1 })],
    ]);

    // Even while filtering for "missing" in namespace "hud" with search "eggs", activeKey "menu.start" is retained!
    const filtered = filterCatalogRows(rows, {
      search: "eggs",
      filter: "missing",
      namespace: "hud",
      usageByKey,
      activeKey: "menu.start",
    });
    expect(filtered.map((r) => r.key)).toEqual(["hud.eggs", "menu.start"]);

    // Shared pinned rangeExtractor keeps row index 1 mounted even when scrolled to 40..50.
    const extract = createPinnedRangeExtractor(1);
    const range: Range = { startIndex: 40, endIndex: 50, overscan: 2, count: 100 };
    const indices = extract(range);
    expect(indices[0]).toBe(1);
    expect(indices).toContain(40);
    expect(indices).toContain(50);
    expect(createPinnedRangeExtractor(null)(range)).not.toContain(-1);
    expect(createPinnedRangeExtractor(200)(range)).not.toContain(200);
  });
});

describe("real-time ICU validation, mutation guards & live preview", () => {
  test("validates ICU syntax and parameter contracts across source, locale, and overlay roles", () => {
    const sourceRole: CatalogFileRole = { kind: "source", locale: "zh-CN" };
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };
    const sourceOverlay: CatalogFileRole = {
      kind: "overlay",
      target: "wechat",
      locale: "zh-CN",
      isSourceLocale: true,
    };
    const localeOverlay: CatalogFileRole = {
      kind: "overlay",
      target: "wechat",
      locale: "en",
      isSourceLocale: false,
    };

    // Source checks
    expect(validateCatalogDraft("", sourceRole, null, "menu.start")).toMatch(/cannot be empty/);
    expect(validateCatalogDraft("{n, plural, one {#}}", sourceRole, null, "hud.eggs")).toMatch(
      /other/,
    );
    expect(validateCatalogDraft("{n, number} {n, date}", sourceRole, null, "hud.eggs")).toMatch(
      /both number and date/,
    );
    expect(
      validateCatalogDraft("{count, plural, =0 {无} other {# 颗}}", sourceRole, null, "hud.eggs"),
    ).toBeNull();

    // Target locale checks
    const eggsContract = { count: "number" as const, room: "text" as const };
    expect(validateCatalogDraft("", localeRole, eggsContract, "hud.eggs")).toBeNull();
    expect(
      validateCatalogDraft(
        "{count, plural, one {# egg} other {# eggs}}",
        localeRole,
        eggsContract,
        "hud.eggs",
      ),
    ).toBeNull();
    expect(
      validateCatalogDraft("{count} in {extra}", localeRole, eggsContract, "hud.eggs"),
    ).toMatch(/does not declare parameter "extra"/);
    expect(
      validateCatalogDraft("{count, date, short}", localeRole, eggsContract, "hud.eggs"),
    ).toMatch(/is declared as number/);

    // Source overlay forbids changing param contract (dropping or widening count)
    expect(validateCatalogDraft("只有文字", sourceOverlay, eggsContract, "hud.eggs")).toMatch(
      /changes parameter contract/,
    );
    expect(validateCatalogDraft("{count} {room}", sourceOverlay, eggsContract, "hud.eggs")).toMatch(
      /changes parameter contract/,
    );
    expect(
      validateCatalogDraft(
        "{count, plural, =0 {暂无} other {共 # 颗}} · {room}",
        sourceOverlay,
        eggsContract,
        "hud.eggs",
      ),
    ).toBeNull();

    // Target locale overlay allows omitting unused params but rejects unknown params
    expect(
      validateCatalogDraft(
        "{count, plural, other {# eggs}}",
        localeOverlay,
        eggsContract,
        "hud.eggs",
      ),
    ).toBeNull();
    expect(validateCatalogDraft("{unknown}", localeOverlay, eggsContract, "hud.eggs")).toMatch(
      /no parameter "unknown"/,
    );
  });

  test("guardKeyMutation blocks delete/rename on incomplete coverage or code refs, allows rename on data/scene-only refs", () => {
    expect(guardKeyMutation("delete", undefined).allowed).toBe(false);
    expect(guardKeyMutation("rename", makeUsage("k", { coverage: "stale" })).allowed).toBe(false);
    expect(
      guardKeyMutation(
        "delete",
        makeUsage("k", { coverage: "unknown-code", unknownReasons: ["a.ts: dynamic"] }),
      ),
    ).toMatchObject({ allowed: false, overridable: true });
    expect(
      guardKeyMutation(
        "rename",
        makeUsage("k", { coverage: "unknown-code", unknownReasons: ["a.ts: dynamic"] }),
      ),
    ).toMatchObject({ allowed: false, overridable: true });
    expect(
      guardKeyMutation(
        "delete",
        makeUsage("k", {
          coverage: "unknown-code",
          confirmedCode: 1,
          totalCount: 1,
          unknownReasons: ["a.ts: dynamic"],
        }),
      ).overridable,
    ).toBeFalsy();
    expect(
      guardKeyMutation(
        "delete",
        makeUsage("k", { coverage: "unknown-code", unknownReasons: ["a.ts: dynamic"] }),
      ).reason,
    ).toContain("a.ts: dynamic");
    expect(
      guardKeyMutation("rename", makeUsage("k", { confirmedCode: 1, totalCount: 1 })).allowed,
    ).toBe(false);

    // Scene/table refs block delete, but allow atomic session rename!
    const sceneOnly = makeUsage("k", {
      sceneRefs: [
        {
          file: "scenes/a.scene",
          path: ["entities", "e1"],
          target: { kind: "message", key: "k" },
        },
      ],
      totalCount: 1,
    });
    expect(guardKeyMutation("delete", sceneOnly).allowed).toBe(false);
    expect(guardKeyMutation("rename", sceneOnly).allowed).toBe(true);

    // Zero refs + complete coverage allows both delete and rename.
    expect(guardKeyMutation("delete", makeUsage("k")).allowed).toBe(true);
    expect(guardKeyMutation("rename", makeUsage("k")).allowed).toBe(true);
  });

  test("renderCatalogPreview formats ICU messages and rejects invalid numbers or out-of-range dates", () => {
    const contract = { count: "number" as const, day: "date" as const };
    const samples = defaultSampleParams(contract);
    const ok = renderCatalogPreview(
      "{count, plural, one {# egg} other {# eggs}} ({day, date, short})",
      "en",
      contract,
      samples,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.text).toContain("2 eggs");

    const badDate = renderCatalogPreview(
      "{day, date, short}",
      "en",
      { day: "date" },
      { day: "9e15" },
    );
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error).toMatch(/out of valid millisecond range/);
  });
});

describe("persistent CatalogDraftSession across global editor.open file switches", () => {
  function makeHost(runImpl: (name: string, input: unknown) => Promise<unknown>) {
    const ui = new Store<{ readonly file: string | null }>({
      file: "locales/zh-CN.messages",
    });
    const contentMeta = new Store<{ readonly i18n: I18nMeta | null }>({ i18n: META });
    const data = new Map<string, DataRoot>([
      ["locales/zh-CN.messages", { "menu.start": "开始", "menu.quit": "退出" }],
      ["locales/en.messages", { "menu.start": "Start" }],
    ]);
    let reloads = 0;
    const reloadGate = new ReloadGate();
    reloadGate.setHandler(() => {
      reloads++;
    });
    const notices: { readonly title: string; readonly description?: string }[] = [];
    const reports: unknown[] = [];

    const host: CatalogDraftHost & { open(file: string): void } = {
      ui,
      contentMeta,
      connection: {
        state: { data },
        run: runImpl,
      },
      notices: {
        add(notice) {
          notices.push(notice);
        },
      },
      registerLocalDraftGuard: (guard) => reloadGate.registerGuard(guard),
      notifyLocalDraftChanged: () => reloadGate.notifyChanged(),
      report: (error) => reports.push(error),
      open(file: string) {
        if (ui.state.file === file) return;
        ui.set({ file });
      },
    };

    const detach = attachCatalogDraftSession(host);
    const session = getCatalogDraftSession(host);
    return {
      host,
      session,
      reloadGate,
      notices,
      reports,
      getReloads: () => reloads,
      detach,
    };
  }

  test("preserves dirty draft and defers reload across global open(otherFile) and restores on return", () => {
    const { host, session, reloadGate, getReloads, detach } = makeHost(async () => undefined);
    try {
      // 1. Clean draft is dismissed when switching files via global open().
      session.dispatch({
        type: "beginEdit",
        file: "locales/zh-CN.messages",
        key: "menu.start",
        currentValue: "开始",
      });
      host.open("scenes/main.scene");
      expect(session.activeCell).toEqual({ kind: "idle" });
      expect(reloadGate.hasActiveDraft()).toBe(false);

      // 2. Dirty draft survives open(otherFile), keeps ReloadGate deferred while away, and restores on return.
      host.open("locales/zh-CN.messages");
      session.dispatch({
        type: "beginEdit",
        file: "locales/zh-CN.messages",
        key: "menu.start",
        currentValue: "开始",
      });
      session.dispatch({ type: "changeDraft", text: "立即开始" });

      host.open("scenes/main.scene");
      expect(session.activeCell).toMatchObject({
        kind: "editing",
        file: "locales/zh-CN.messages",
        key: "menu.start",
        draftText: "立即开始",
      });
      expect(reloadGate.hasActiveDraft()).toBe(true);
      reloadGate.requestReload();
      expect(getReloads()).toBe(0);
      expect(reloadGate.pendingReload.state.pending).toBe(true);

      // Returning to the catalog file sees the exact preserved draft immediately.
      host.open("locales/zh-CN.messages");
      expect(session.activeCell).toMatchObject({
        kind: "editing",
        file: "locales/zh-CN.messages",
        key: "menu.start",
        draftText: "立即开始",
      });

      // Cancelling the draft fires the deferred reload automatically.
      session.dispatch({ type: "cancel" });
      expect(getReloads()).toBe(1);
    } finally {
      detach();
    }
  });

  test("handles late CONFLICT and late success after global open(otherFile) unmounts CatalogView", async () => {
    // Part A: Late CONFLICT arriving while on another file transitions to conflict + notifies + restores on return.
    let rejectRun: ((reason: unknown) => void) | undefined;
    const conflictRun = makeHost(
      () =>
        new Promise((_resolve, reject) => {
          rejectRun = reject;
        }),
    );
    try {
      conflictRun.session.dispatch({
        type: "beginEdit",
        file: "locales/zh-CN.messages",
        key: "menu.start",
        currentValue: "开始",
      });
      conflictRun.session.dispatch({ type: "changeDraft", text: "立即开始" });
      const pending = conflictRun.session.commitActive({ kind: "source", locale: "zh-CN" }, {});
      expect(conflictRun.session.activeCell.kind).toBe("submitting");

      // User navigates away via global editor.open while submit is still in flight.
      conflictRun.host.open("scenes/main.scene");
      expect(conflictRun.session.activeCell.kind).toBe("submitting");
      expect(conflictRun.reloadGate.hasActiveDraft()).toBe(true);

      // Late CONFLICT arrives while away.
      rejectRun!({
        code: "CONFLICT",
        message: "changed externally",
        actual: { kind: "value", value: "新开始" },
      });
      expect(await pending).toBe(false);
      expect(conflictRun.session.activeCell).toEqual({
        kind: "conflict",
        file: "locales/zh-CN.messages",
        key: "menu.start",
        draftText: "立即开始",
        actual: { kind: "value", value: "新开始" },
        message: "changed externally",
      });
      expect(conflictRun.notices).toHaveLength(1);
      expect(conflictRun.notices[0]?.title).toContain("menu.start");

      // Navigating back restores the exact conflict state; switching away without resolving is blocked.
      conflictRun.host.open("locales/zh-CN.messages");
      expect(conflictRun.session.activeCell.kind).toBe("conflict");
      expect(await conflictRun.session.ensureDraftSettled()).toBe(false);
    } finally {
      conflictRun.detach();
    }

    // Part B: Late success arriving while away settles to idle and releases deferred reload.
    let resolveRun: (() => void) | undefined;
    const okRun = makeHost(
      () =>
        new Promise<void>((resolve) => {
          resolveRun = resolve;
        }),
    );
    try {
      okRun.session.dispatch({
        type: "beginEdit",
        file: "locales/zh-CN.messages",
        key: "menu.start",
        currentValue: "开始",
      });
      okRun.session.dispatch({ type: "changeDraft", text: "立即开始" });
      const pending = okRun.session.commitActive({ kind: "source", locale: "zh-CN" }, {});
      okRun.host.open("locales/en.messages");
      okRun.reloadGate.requestReload();
      expect(okRun.getReloads()).toBe(0);

      resolveRun!();
      expect(await pending).toBe(true);
      expect(okRun.session.activeCell).toEqual({ kind: "idle" });
      expect(okRun.getReloads()).toBe(1);
    } finally {
      okRun.detach();
    }
  });

  test("clearEntry captures clicked row.currentText before awaiting prior draft so concurrent edits conflict instead of silently deleting", async () => {
    const enFile = "locales/en.messages";
    const calls: { readonly name: string; readonly input: unknown }[] = [];
    let resolvePriorCommit: (() => void) | undefined;

    const { host, session, detach } = makeHost((name, input) => {
      calls.push({ name, input });
      if (calls.length === 1) {
        // First call commits the prior dirty draft on row A (`menu.start`).
        return new Promise<void>((resolve) => {
          resolvePriorCommit = resolve;
        });
      }
      // Second call attempts to clear row B (`menu.quit`) -> verify expected is "Visible B" and reject with CONFLICT.
      const payload = input as {
        readonly path: readonly string[];
        readonly expected: { readonly kind: string; readonly value?: string };
      };
      if (payload.expected.kind === "value" && payload.expected.value === "Visible B") {
        return Promise.reject({
          code: "CONFLICT",
          message: "changed concurrently",
          actual: { kind: "value", value: "Concurrent B" },
        });
      }
      return Promise.resolve();
    });

    try {
      const dataMap = host.connection.state.data as Map<string, DataRoot>;
      dataMap.set(enFile, { "menu.start": "Start", "menu.quit": "Visible B" });
      host.open(enFile);

      // User has a dirty draft on row A (`menu.start`).
      session.dispatch({
        type: "beginEdit",
        file: enFile,
        key: "menu.start",
        currentValue: "Start",
      });
      session.dispatch({ type: "changeDraft", text: "Play" });

      // User clicks Clear on row B while visibly seeing "Visible B".
      const rowB = buildCatalogRows(
        readCatalogMap(dataMap.get("locales/zh-CN.messages")),
        readCatalogMap(dataMap.get(enFile)),
        { kind: "locale", locale: "en" },
      ).find((r) => r.key === "menu.quit")!;
      expect(rowB.currentText).toBe("Visible B");

      const clearPromise = session.clearEntry(enFile, rowB, { kind: "locale", locale: "en" });

      // While waiting for row A's commit, another client updates row B to "Concurrent B"!
      dataMap.set(enFile, { "menu.start": "Play", "menu.quit": "Concurrent B" });
      resolvePriorCommit!();

      expect(await clearPromise).toBe(false);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual({
        name: "data.set",
        input: {
          file: enFile,
          path: ["menu.quit"],
          expected: { kind: "value", value: "Visible B" },
        },
      });
      // Must surface CONFLICT with "Concurrent B" instead of silently deleting it!
      expect(session.activeCell).toEqual({
        kind: "conflict",
        file: enFile,
        key: "menu.quit",
        draftText: "",
        actual: { kind: "value", value: "Concurrent B" },
        message: "changed concurrently",
      });
    } finally {
      detach();
    }
  });

  test("persists create & rename modal drafts, reload guards, and late create CONFLICT across global open(otherFile)", async () => {
    let rejectCreate: ((reason: unknown) => void) | undefined;
    const { host, session, reloadGate, notices, getReloads, detach } = makeHost(
      () =>
        new Promise((_resolve, reject) => {
          rejectCreate = reject;
        }),
    );

    try {
      // 1. Create modal draft survives global open(otherFile) and defers reload while unmounted.
      session.openCreateModal();
      session.updateCreateDraft({ key: "shop.sword", text: "铁剑" });
      expect(reloadGate.hasActiveDraft()).toBe(true);

      host.open("scenes/main.scene");
      expect(session.createModal).toEqual({
        open: true,
        key: "shop.sword",
        text: "铁剑",
        saving: false,
        error: null,
      });
      expect(reloadGate.hasActiveDraft()).toBe(true);
      reloadGate.requestReload();
      expect(getReloads()).toBe(0);

      // Returning restores the exact form inputs.
      host.open("locales/zh-CN.messages");
      expect(session.createModal.key).toBe("shop.sword");
      expect(session.createModal.text).toBe("铁剑");

      // 2. Submit create, switch files mid-flight, receive late CONFLICT while away -> preserves form & error + notifies!
      const pendingCreate = session.submitCreate("locales/zh-CN.messages", "zh-CN");
      expect(session.createModal.saving).toBe(true);
      host.open("scenes/main.scene");

      rejectCreate!({
        code: "CONFLICT",
        message: "already exists",
        actual: { kind: "value", value: "钢剑" },
      });
      expect(await pendingCreate).toEqual({ ok: false });
      expect(session.createModal.open).toBe(true);
      expect(session.createModal.saving).toBe(false);
      expect(session.createModal.key).toBe("shop.sword");
      expect(session.createModal.text).toBe("铁剑");
      expect(session.createModal.error).toContain("钢剑");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.title).toContain("shop.sword");
      expect(reloadGate.hasActiveDraft()).toBe(true);

      // Closing the create modal clears the draft and releases the deferred reload.
      session.closeCreateModal();
      expect(getReloads()).toBe(1);

      // 3. Rename modal draft also persists and defers reload across global open(otherFile).
      session.openRenameModal("menu.start");
      session.updateRenameTo("menu.play");
      host.open("scenes/main.scene");
      expect(session.renameModal).toEqual({
        target: "menu.start",
        to: "menu.play",
        saving: false,
        error: null,
      });
      expect(reloadGate.hasActiveDraft()).toBe(true);
      session.closeRenameModal();
      expect(reloadGate.hasActiveDraft()).toBe(false);
    } finally {
      detach();
    }
  });

  test("computes locale completion percentage, wraps Next Missing jumps, navigates rows, and fills from source undoably", async () => {
    const sourceMap = { a: "Alpha", b: "Beta", c: "Gamma", d: "Delta" };
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };
    expect(computeLocaleCompletion(sourceMap, { a: "A", b: "", c: "C" }, localeRole)).toEqual({
      translated: 2,
      total: 4,
      percent: 50,
    });
    expect(
      computeLocaleCompletion(
        {
          ...sourceMap,
          ...Object.fromEntries(Array.from({ length: 196 }, (_, i) => [`k${i}`, "v"])),
        },
        Object.fromEntries(
          ["a", "b", "c", ...Array.from({ length: 196 }, (_, i) => `k${i}`)].map((k) => [k, "x"]),
        ),
        localeRole,
      ).percent,
    ).toBe(99);
    expect(
      computeLocaleCompletion(sourceMap, { a: "A", b: "B", c: "C", d: "D" }, localeRole).percent,
    ).toBe(100);
    expect(computeLocaleCompletion({}, {}, localeRole)).toEqual({
      translated: 0,
      total: 0,
      percent: 100,
    });

    const rows = buildCatalogRows(sourceMap, { a: "A", c: "C" }, localeRole);
    expect(findNextMissingKey(rows, null)).toBe("b");
    expect(findNextMissingKey(rows, "b")).toBe("d");
    expect(findNextMissingKey(rows, "d")).toBe("b");
    expect(findNextMissingKey(rows, "c")).toBe("d");
    expect(adjacentCatalogKey(rows, "a", 1)).toBe("b");
    expect(adjacentCatalogKey(rows, "a", -1)).toBe("a");
    expect(adjacentCatalogKey(rows, "d", 1)).toBe("d");

    const enFile = "locales/en.messages";
    const calls: { readonly name: string; readonly input: unknown }[] = [];
    const { host, session, detach } = makeHost((name, input) => {
      calls.push({ name, input });
      return Promise.resolve();
    });
    try {
      const dataMap = host.connection.state.data as Map<string, DataRoot>;
      dataMap.set("locales/zh-CN.messages", sourceMap);
      dataMap.set(enFile, { a: "A", c: "C" });
      host.open(enFile);

      const rowB = rows.find((r) => r.key === "b")!;
      expect(await session.fillFromSource(enFile, rowB, localeRole)).toBe(true);
      expect(calls).toEqual([
        {
          name: "data.set",
          input: {
            file: enFile,
            path: ["b"],
            value: "Beta",
            expected: { kind: "absent" },
          },
        },
      ]);
      expect(session.activeCell).toEqual({ kind: "idle" });
    } finally {
      detach();
    }
  });
});
