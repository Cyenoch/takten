import type { DataRoot } from "@takten/commands";
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import type { I18nMeta } from "../../client/contentState";
import type { EditorService } from "../../client/editor";
import type { EditorProvider as EditorProviderType } from "../../client/hooks";
import { Store } from "../../client/store";
import { withPatchedGlobals } from "../../testing";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import {
  cssRulesForClasses,
  installTestDom,
  loadTestCreateRoot,
  type MiniDomNode,
} from "../../ui/testDomHarness";
import { CatalogDraftSession, type CatalogDraftHost } from "./catalogDraftSession";
import { buildCatalogRows, validateCatalogDraft, type CatalogFileRole } from "./catalogState";
import type * as CatalogDraftSessionModule from "./catalogDraftSession";
import type * as CatalogViewModule from "./CatalogView";
import {
  analyzeMessageParams,
  buildInlineMessageSegments,
  consumePendingSelection,
  extractUsedParamNames,
  insertParamAtSelection,
  insertParamIntoTextArea,
  scanMessageParamSpans,
  type TextAreaLike,
} from "./messageParams";

let CatalogEntryRow: typeof CatalogViewModule.CatalogEntryRow;
let CatalogView: typeof CatalogViewModule.CatalogView;
let HighlightedMessageText: typeof CatalogViewModule.HighlightedMessageText;
let MissingParamsBadge: typeof CatalogViewModule.MissingParamsBadge;
let ParamHelperBar: typeof CatalogViewModule.ParamHelperBar;
let getCatalogDraftSession: typeof CatalogDraftSessionModule.getCatalogDraftSession;
let EditorProvider: typeof EditorProviderType;
let compiledCss = "";
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  const i18nDir = import.meta.dir;
  const hooksPath = join(i18nDir, "..", "..", "client", "hooks.ts");
  const { mods: imported, css } = await compileEditorTestModule<
    typeof CatalogViewModule & {
      readonly getCatalogDraftSession: typeof CatalogDraftSessionModule.getCatalogDraftSession;
      readonly EditorProvider: typeof EditorProviderType;
    }
  >({
    resolveFrom: i18nDir,
    code: `export { CatalogEntryRow, CatalogView, HighlightedMessageText, MissingParamsBadge, ParamHelperBar } from ${JSON.stringify(join(i18nDir, "CatalogView.tsx"))};
export { getCatalogDraftSession } from ${JSON.stringify(join(i18nDir, "catalogDraftSession.ts"))};
export { EditorProvider } from ${JSON.stringify(hooksPath)};\n`,
  });
  compiledCss = css;
  ({
    CatalogEntryRow,
    CatalogView,
    HighlightedMessageText,
    MissingParamsBadge,
    ParamHelperBar,
    getCatalogDraftSession,
    EditorProvider,
  } = imported);
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

function installCatalogDom(scrollerHeight: number, rowHeight: number) {
  return installTestDom({
    clientWidth: () => 480,
    clientHeight: (el: MiniDomNode) =>
      el.hasAttribute("data-scroll-fade") ? scrollerHeight : rowHeight,
    scrollWidth: () => 480,
    scrollHeight: (el: MiniDomNode) => {
      if (!el.hasAttribute("data-scroll-fade")) return rowHeight;
      const canvas = el.children.find((c) => Boolean(c.style.height));
      return canvas ? Number.parseFloat(String(canvas.style.height)) : scrollerHeight;
    },
    offsetHeight: (el: MiniDomNode) => (el.hasAttribute("data-index") ? rowHeight : 30),
    clampScrollTop: true,
    getBoundingClientRect: (el: MiniDomNode) => {
      const h = el.hasAttribute("data-scroll-fade") ? scrollerHeight : el.offsetHeight;
      return { left: 0, top: 0, right: 480, bottom: h, width: 480, height: h };
    },
    onResizeObserve: (target, cb) => {
      if (target.hasAttribute("data-index")) {
        cb([{ target, contentRect: { width: 480, height: rowHeight } }]);
      }
    },
    getComputedStyle: () => ({ overflowX: "hidden", overflowY: "auto" }),
  });
}

function decodeHtmlText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function extractMessageTextFromHtml(html: string): string {
  const match =
    /<span data-message-text="">([\s\S]*?)<\/span>(?=<span data-missing-params|<\/span>|<\/button>|<\/div>|$)/.exec(
      html,
    );
  if (!match) throw new Error(`missing data-message-text span in: ${html}`);
  return decodeHtmlText(match[1]!);
}

const META: I18nMeta = {
  dir: "locales",
  source: "zh-CN",
  sourceFile: "locales/zh-CN.messages",
  locales: ["en"],
  files: {
    "zh-CN": "locales/zh-CN.messages",
    en: "locales/en.messages",
  },
  targetOverlays: {},
};

function makeDraftHost(
  initialData: Record<string, DataRoot>,
  activeFile: string,
): {
  readonly host: CatalogDraftHost;
  readonly commands: { readonly name: string; readonly input: unknown }[];
} {
  const data = new Map<string, DataRoot>(Object.entries(initialData));
  const ui = new Store({ file: activeFile as string | null });
  const contentMeta = new Store({ i18n: META as I18nMeta | null });
  const commands: { readonly name: string; readonly input: unknown }[] = [];
  const host: CatalogDraftHost = {
    ui,
    contentMeta,
    connection: {
      state: { data },
      async run(name, input) {
        commands.push({ name, input });
        return {};
      },
    },
    notices: { add() {} },
    registerLocalDraftGuard: () => () => {},
    notifyLocalDraftChanged() {},
    report() {},
  };
  return { host, commands };
}

describe("i18n catalog inline param UX", () => {
  test("Key column no longer renders parameter chips in source or translation rows", () => {
    const sourceRole: CatalogFileRole = { kind: "source", locale: "zh-CN" };
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };
    const [sourceRow] = buildCatalogRows(
      { "boss.hp": "击败 {boss}，剩余 {pct, number, percent}" },
      { "boss.hp": "击败 {boss}，剩余 {pct, number, percent}" },
      sourceRole,
    );
    const [localeRow] = buildCatalogRows(
      { "boss.hp": "击败 {boss}，剩余 {pct, number, percent}" },
      { "boss.hp": "Defeat {boss} ({pct, number, percent})" },
      localeRole,
    );

    const noop = () => {};
    const sourceHtml = renderToStaticMarkup(
      <CatalogEntryRow
        row={sourceRow!}
        role={sourceRole}
        search=""
        activeCell={null}
        isSelected={false}
        isFocused={false}
        isSubmitting={false}
        usage={undefined}
        onSelectRow={noop}
        onOpenUsages={noop}
        onStartEdit={noop}
        onDraftChange={noop}
        onSelectionTrack={noop}
        onInsertParam={noop}
        onCommit={noop}
        onCancel={noop}
        onKeepExternal={noop}
        onOpenRename={noop}
        onDeleteKey={noop}
        onClearEntry={noop}
      />,
    );
    const localeHtml = renderToStaticMarkup(
      <CatalogEntryRow
        row={localeRow!}
        role={localeRole}
        search=""
        activeCell={null}
        isSelected={false}
        isFocused={false}
        isSubmitting={false}
        usage={undefined}
        onSelectRow={noop}
        onOpenUsages={noop}
        onStartEdit={noop}
        onDraftChange={noop}
        onSelectionTrack={noop}
        onInsertParam={noop}
        onCommit={noop}
        onCancel={noop}
        onKeepExternal={noop}
        onOpenRename={noop}
        onDeleteKey={noop}
        onClearEntry={noop}
      />,
    );

    for (const html of [sourceHtml, localeHtml]) {
      // Only key text sits in the first column before the ref button; no "boss: text" / "pct: number" chips there.
      const beforeRef = html.split("<button")[0]!;
      expect(beforeRef).toContain("boss.hp");
      expect(beforeRef).not.toContain("boss: text");
      expect(beforeRef).not.toContain("pct: number");
    }
  });

  test("highlights declared ICU parameters inline with type tooltips and respects ICU escapes/branches", () => {
    const text =
      "'{'literal'}' { boss } · {pct, number, percent} · {count, plural, =0 {无} one {# 颗} other {# 颗}} · {who, select, a {{extra}} other {默认}}";
    const spans = scanMessageParamSpans(text);
    expect(
      spans.map((s) => ({ slice: text.slice(s.start, s.end), name: s.name, kind: s.localKind })),
    ).toEqual([
      { slice: "{ boss }", name: "boss", kind: "text" },
      { slice: "{pct, number, percent}", name: "pct", kind: "number" },
      { slice: "count", name: "count", kind: "number" },
      { slice: "#", name: "count", kind: "number" },
      { slice: "#", name: "count", kind: "number" },
      { slice: "who", name: "who", kind: "select" },
      { slice: "{extra}", name: "extra", kind: "text" },
    ]);

    const html = renderToStaticMarkup(
      <HighlightedMessageText text={text} search="" mode="source" />,
    );
    expect(extractMessageTextFromHtml(html)).toBe(text);
    expect(html).toContain('data-param-name="boss"');
    expect(html).toContain('data-param-status="declared"');
    expect(html).toContain('title="boss: text"');
    expect(html).toContain('title="pct: number"');
    expect(html).toContain('title="count: number"');
    expect(html).toContain('title="who: select"');
    expect(html).not.toContain('data-param-name="literal"');
  });

  test("marks undeclared and type-incompatible placeholders as errors in target cells", () => {
    const sourceContract = { boss: "text", count: "number" } as const;
    const targetText = "Defeat {boss} {typo} at {count, date}";
    const analysis = analyzeMessageParams(targetText, {
      mode: "target",
      sourceContract,
    });

    expect(analysis.tokens.map((t) => ({ name: t.name, status: t.status }))).toEqual([
      { name: "boss", status: "declared" },
      { name: "typo", status: "unknown" },
      { name: "count", status: "incompatible" },
    ]);
    expect(analysis.missingParams).toEqual([]);

    const html = renderToStaticMarkup(
      <HighlightedMessageText text={targetText} search="" analysis={analysis} />,
    );
    expect(extractMessageTextFromHtml(html)).toBe(targetText);
    expect(html).toContain(
      'data-param-name="boss" data-param-kind="text" data-param-status="declared"',
    );
    expect(html).toContain(
      'data-param-name="typo" data-param-kind="text" data-param-status="unknown"',
    );
    expect(html).toContain("Parameter &quot;typo&quot; is not declared in source message");
    expect(html).toContain(
      'data-param-name="count" data-param-kind="date" data-param-status="incompatible"',
    );
    expect(html).toContain(
      "Parameter &quot;count&quot; is number in source message and cannot be used as date",
    );
  });

  test("shows compact missing-parameter indicator only on non-empty target rows missing declared params", () => {
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };
    const rows = buildCatalogRows(
      {
        "a.partial": "击败 {boss}，进度 {pct, number, percent}",
        "b.untranslated": "击败 {boss}，进度 {pct, number, percent}",
        "c.complete": "击败 {boss}，进度 {pct, number, percent}",
      },
      {
        "a.partial": "Defeated {boss}",
        "b.untranslated": "",
        "c.complete": "Defeated {boss} ({pct, number, percent})",
      },
      localeRole,
    );

    const noop = () => {};
    const renderRow = (row: (typeof rows)[number]) =>
      renderToStaticMarkup(
        <CatalogEntryRow
          row={row}
          role={localeRole}
          search=""
          activeCell={null}
          isSelected={false}
          isFocused={false}
          isSubmitting={false}
          usage={undefined}
          onSelectRow={noop}
          onOpenUsages={noop}
          onStartEdit={noop}
          onDraftChange={noop}
          onSelectionTrack={noop}
          onInsertParam={noop}
          onCommit={noop}
          onCancel={noop}
          onKeepExternal={noop}
          onOpenRename={noop}
          onDeleteKey={noop}
          onClearEntry={noop}
        />,
      );

    const partialHtml = renderRow(rows[0]!);
    expect(partialHtml).toContain('data-missing-params="pct"');
    expect(partialHtml).toContain("Missing {pct}");
    expect(partialHtml).toContain("Missing declared parameters: {pct} (number)");

    const untranslatedHtml = renderRow(rows[1]!);
    expect(untranslatedHtml).not.toContain("data-missing-params");

    const completeHtml = renderRow(rows[2]!);
    expect(completeHtml).not.toContain("data-missing-params");

    const emptyBadge = renderToStaticMarkup(<MissingParamsBadge missing={[]} />);
    expect(emptyBadge).toBe("");
  });

  test("search highlight coexists with inline parameter capsules without losing or shifting characters", () => {
    const samples = [
      { text: "击败 {boss}，剩余 {pct}%", query: "boss" },
      { text: "击败 {boss}，剩余 {pct}%", query: "{boss}" },
      // Crosses plain text and placeholder boundary: "败 {bo"
      { text: "击败 {boss}，剩余 {pct}%", query: "败 {bo" },
      // Crosses closing brace and trailing punctuation: "oss}，剩"
      { text: "击败 {boss}，剩余 {pct}%", query: "oss}，剩" },
      // Multiple matches + error token + emoji surrogate pair
      { text: "🔥击败 {boss} 与 {typo} 击败", query: "击败" },
      // Unicode case-folding edge case (Turkish İ)
      { text: "İstanbul {city} İstan", query: "stan" },
    ];

    const contract = { boss: "text", pct: "number" } as const;
    for (const { text, query } of samples) {
      const analysis = analyzeMessageParams(text, { mode: "target", sourceContract: contract });
      const segments = buildInlineMessageSegments(text, analysis.tokens, query);
      const reconstructed = segments
        .map((s) => (s.kind === "text" ? s.text : s.runs.map((r) => r.text).join("")))
        .join("");
      expect(reconstructed).toBe(text);

      const html = renderToStaticMarkup(
        <HighlightedMessageText text={text} search={query} analysis={analysis} />,
      );
      expect(extractMessageTextFromHtml(html)).toBe(text);
      expect(html).toContain("<mark");
    }

    // Verify full CatalogEntryRow renders search highlights in key, source, and target simultaneously.
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };
    const [row] = buildCatalogRows(
      { "boss.alert": "击败 {boss}" },
      { "boss.alert": "Defeat {boss}" },
      localeRole,
    );
    const noop = () => {};
    const rowHtml = renderToStaticMarkup(
      <CatalogEntryRow
        row={row!}
        role={localeRole}
        search="boss"
        activeCell={null}
        isSelected={false}
        isFocused={false}
        isSubmitting={false}
        usage={undefined}
        onSelectRow={noop}
        onOpenUsages={noop}
        onStartEdit={noop}
        onDraftChange={noop}
        onSelectionTrack={noop}
        onInsertParam={noop}
        onCommit={noop}
        onCancel={noop}
        onKeepExternal={noop}
        onOpenRename={noop}
        onDeleteKey={noop}
        onClearEntry={noop}
      />,
    );
    const markCount = rowHtml.match(/<mark\b/g)?.length ?? 0;
    expect(markCount).toBe(3);
    expect(compiledCss.length).toBeGreaterThan(0);
    const usedVars = new Set(compiledCss.match(/(?<=var\()--x\w+/g));
    const definedVars = new Set(compiledCss.match(/(?<=[{;])--[\w-]+(?=:)/g));
    expect([...usedVars].filter((name) => !definedVars.has(name))).toEqual([]);
  });

  test("editing mode renders parameter helper bar distinguishing used vs unused params", () => {
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };
    const [row] = buildCatalogRows(
      { "boss.hp": "击败 {boss}，进度 {pct, number, percent}" },
      { "boss.hp": "Defeat {boss}" },
      localeRole,
    );

    const noop = () => {};
    const editingHtml = renderToStaticMarkup(
      <CatalogEntryRow
        row={row!}
        role={localeRole}
        search=""
        activeCell={{
          kind: "editing",
          file: "locales/en.messages",
          key: "boss.hp",
          baseExpected: { kind: "value", value: "Defeat {boss}" },
          draftText: "Defeat {boss}",
        }}
        isSelected={true}
        isFocused={false}
        isSubmitting={false}
        usage={undefined}
        onSelectRow={noop}
        onOpenUsages={noop}
        onStartEdit={noop}
        onDraftChange={noop}
        onSelectionTrack={noop}
        onInsertParam={noop}
        onCommit={noop}
        onCancel={noop}
        onKeepExternal={noop}
        onOpenRename={noop}
        onDeleteKey={noop}
        onClearEntry={noop}
      />,
    );

    expect(editingHtml).toContain('role="toolbar"');
    expect(editingHtml).toContain('data-param-insert="boss" data-param-used="true"');
    expect(editingHtml).toContain('data-param-insert="pct" data-param-used="false"');
    expect(editingHtml).toContain("text");
    expect(editingHtml).toContain("number");

    // Plain message without parameters renders no helper bar.
    const emptyHelper = renderToStaticMarkup(
      <ParamHelperBar params={[]} usedParams={new Set()} onInsert={noop} />,
    );
    expect(emptyHelper).toBe("");
  });

  test("inserts {param} at cursor selection, updates caret, preserves focus, and flows into CatalogDraftSession", async () => {
    expect(insertParamAtSelection("Defeat  now", 7, 7, "boss")).toEqual({
      text: "Defeat {boss} now",
      caret: 13,
    });
    expect(insertParamAtSelection("Kill enemy now", 5, 10, "boss")).toEqual({
      text: "Kill {boss} now",
      caret: 11,
    });

    // Mid-edit partial syntax still recognizes already-typed {boss} as used.
    expect(extractUsedParamNames("Defeat {boss} {")).toEqual(new Set(["boss"]));

    // Wire up with CatalogDraftSession and a textarea double.
    const { host, commands } = makeDraftHost(
      {
        "locales/zh-CN.messages": { "boss.hp": "击败 {boss}，进度 {pct, number}" },
        "locales/en.messages": { "boss.hp": "Defeat {boss}" },
      },
      "locales/en.messages",
    );
    const session = new CatalogDraftSession(host);
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };
    const [row] = buildCatalogRows(
      { "boss.hp": "击败 {boss}，进度 {pct, number}" },
      { "boss.hp": "Defeat {boss}" },
      localeRole,
    );

    session.dispatch({
      type: "beginEdit",
      file: "locales/en.messages",
      key: "boss.hp",
      currentValue: row!.currentText,
    });

    let focusCount = 0;
    const textarea: TextAreaLike = {
      value: "Defeat {boss} ()",
      selectionStart: 15,
      selectionEnd: 15,
      focus() {
        focusCount += 1;
      },
      setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
      },
    };

    const result = insertParamIntoTextArea(textarea, "pct", (nextText) => {
      const err =
        validateCatalogDraft(nextText, localeRole, row!.sourceContract, row!.key) ?? undefined;
      session.dispatch({
        type: "changeDraft",
        text: nextText,
        ...(err !== undefined && { error: err }),
      });
    });

    expect(result).toEqual({ text: "Defeat {boss} ({pct})", caret: 20 });
    expect(focusCount).toBe(1);
    expect(textarea.value).toBe("Defeat {boss} ({pct})");
    expect(textarea.selectionStart).toBe(20);
    expect(textarea.selectionEnd).toBe(20);
    expect(session.activeCell).toMatchObject({
      kind: "editing",
      key: "boss.hp",
      draftText: "Defeat {boss} ({pct})",
    });

    const ok = await session.commitActive(localeRole, row!.sourceContract);
    expect(ok).toBe(true);
    expect(commands).toEqual([
      {
        name: "data.set",
        input: {
          file: "locales/en.messages",
          path: ["boss.hp"],
          value: "Defeat {boss} ({pct})",
          expected: { kind: "value", value: "Defeat {boss}" },
        },
      },
    ]);
  });

  test("insertParamIntoTextArea uses native execCommand when available for undo/redo and keeps caret exact", () => {
    const textarea: TextAreaLike = {
      value: "Hello  world",
      selectionStart: 6,
      selectionEnd: 6,
      focus() {},
      setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
      },
    };
    const execCalls: { readonly cmd: string; readonly value: string }[] = [];
    withPatchedGlobals(
      {
        document: {
          activeElement: textarea,
          execCommand(cmd: string, _ui: boolean, value: string) {
            execCalls.push({ cmd, value });
            const s = textarea.selectionStart ?? 0;
            const e = textarea.selectionEnd ?? s;
            textarea.value = textarea.value.slice(0, s) + value + textarea.value.slice(e);
            textarea.selectionStart = s + value.length;
            textarea.selectionEnd = s + value.length;
            return true;
          },
        },
      },
      () => {
        const applied: string[] = [];
        const res = insertParamIntoTextArea(textarea, "name", (next) => applied.push(next));
        expect(execCalls).toEqual([{ cmd: "insertText", value: "{name}" }]);
        expect(res).toEqual({ text: "Hello {name} world", caret: 12 });
        expect(textarea.selectionStart).toBe(12);
        expect(textarea.selectionEnd).toBe(12);
        expect(applied).toEqual(["Hello {name} world"]);
      },
    );
  });

  test("malformed/unclosed plural, select, and selectordinal blocks never leak branch literals as unknown params", () => {
    // 1. Missing `other` branch in select: `{he}` and `{she}` are branch bodies, not params.
    const missingOtherSelect = "{who, select, male {he} female {she}}";
    expect(scanMessageParamSpans(missingOtherSelect).map((s) => s.name)).toEqual(["who"]);
    const selectAnalysis = analyzeMessageParams(missingOtherSelect, {
      mode: "target",
      sourceContract: { who: "select" },
    });
    expect(selectAnalysis.tokens.map((t) => ({ name: t.name, status: t.status }))).toEqual([
      { name: "who", status: "declared" },
    ]);
    expect(selectAnalysis.missingParams).toEqual([]);
    expect(extractUsedParamNames(missingOtherSelect)).toEqual(new Set(["who"]));

    // 2. Missing `other` branch in plural: `{none}` is branch body, `count` and `#` stay recognized.
    const missingOtherPlural = "{count, plural, =0 {none} one {# item}}";
    expect(scanMessageParamSpans(missingOtherPlural).map((s) => s.name)).toEqual([
      "count",
      "count",
    ]);
    expect(extractUsedParamNames(missingOtherPlural)).toEqual(new Set(["count"]));

    // 3. Unclosed trailing `}` while typing plural: `{0}` is branch body, `count` and `#` stay recognized.
    const unclosedPlural = "{count, plural, =0 {0} other {# items";
    expect(scanMessageParamSpans(unclosedPlural).map((s) => s.name)).toEqual(["count", "count"]);
    const unclosedAnalysis = analyzeMessageParams(unclosedPlural, {
      mode: "target",
      sourceContract: { count: "number" },
    });
    expect(unclosedAnalysis.tokens.every((t) => t.status === "declared")).toBe(true);
    expect(unclosedAnalysis.missingParams).toEqual([]);

    // 4. Nested `{b}` inside missing-`other` select stays recognized while `{plain}` does not leak.
    const nestedMissingOther = "{a, select, x {{b}} y {plain}}";
    expect(scanMessageParamSpans(nestedMissingOther).map((s) => s.name)).toEqual(["a", "b"]);

    // 5. Unsupported ICU branch-style kind (`selectordinal`) does not leak `{1st}` / `{2nd}`.
    const selectOrdinal = "{n, selectordinal, one {1st} other {2nd}}";
    expect(scanMessageParamSpans(selectOrdinal)).toEqual([]);

    // 6. Unclosed plain `{` followed by a real `{real}` still recovers `{real}`.
    expect(scanMessageParamSpans("{unclosed and {real}").map((s) => s.name)).toEqual(["real"]);
  });

  test("pendingSelection lifecycle clears on cancellation/mismatch and clamps out-of-range selections", () => {
    // Clamping & reversed selection in insertParamAtSelection (also used by non-textarea fallback).
    expect(insertParamAtSelection("hi", 99, 120, "p")).toEqual({ text: "hi{p}", caret: 5 });
    expect(insertParamAtSelection("abcd", 3, 1, "p")).toEqual({ text: "a{p}d", caret: 4 });

    let focusCalls = 0;
    const textarea: TextAreaLike = {
      value: "Defeat {boss}",
      selectionStart: 7,
      selectionEnd: 13,
      focus() {
        focusCalls += 1;
      },
      setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
      },
    };

    // Same-text replacement: selecting `{boss}` (7..13) and inserting `{boss}` keeps text identical;
    // synchronous caret placement succeeds and subsequent typing at index 0 is never yanked back to 13.
    const sameTextResult = insertParamIntoTextArea(textarea, "boss", () => {});
    expect(sameTextResult).toEqual({ text: "Defeat {boss}", caret: 13 });
    expect(focusCalls).toBe(1);

    // Cancellation (`activeKey === null`) or row mismatch clears stale pending selection without touching textarea.
    focusCalls = 0;
    textarea.selectionStart = 1;
    textarea.selectionEnd = 1;
    expect(consumePendingSelection({ key: "boss.hp", start: 13, end: 13 }, null, textarea)).toEqual(
      { nextPending: null, applied: null },
    );
    expect(
      consumePendingSelection({ key: "boss.hp", start: 13, end: 13 }, "other.key", textarea),
    ).toEqual({ nextPending: null, applied: null });
    expect(focusCalls).toBe(0);
    expect(textarea.selectionStart).toBe(1);

    // Matching activeKey applies pending selection and consumes it.
    expect(
      consumePendingSelection({ key: "boss.hp", start: 13, end: 13 }, "boss.hp", textarea),
    ).toEqual({
      nextPending: null,
      applied: { key: "boss.hp", start: 13, end: 13 },
    });
    expect(focusCalls).toBe(1);
    expect(textarea.selectionStart).toBe(13);
    expect(textarea.selectionEnd).toBe(13);
  });

  test("ParamHelperBar buttons prevent textarea blur on mousedown and insert on click", () => {
    const inserted: string[] = [];
    const tree = ParamHelperBar({
      params: [
        ["boss", "text"],
        ["pct", "number"],
      ],
      usedParams: new Set(["boss"]),
      onInsert: (name) => inserted.push(name),
    }) as {
      readonly props: {
        readonly children: readonly {
          readonly props: {
            readonly onMouseDown: (e: { preventDefault(): void }) => void;
            readonly onClick: (e: { stopPropagation(): void }) => void;
          };
        }[];
      };
    };

    const buttons = tree.props.children;
    expect(buttons).toHaveLength(2);

    let prevented = false;
    let stopped = false;
    buttons[1]!.props.onMouseDown({
      preventDefault() {
        prevented = true;
      },
    });
    buttons[1]!.props.onClick({
      stopPropagation() {
        stopped = true;
      },
    });

    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    expect(inserted).toEqual(["pct"]);
  });

  test("keeps column header outside vertical virtualizer scrollport, isolates conflict labels/placeholders, and wires centered jumps on mounted CatalogView", async () => {
    const localeRole: CatalogFileRole = { kind: "locale", locale: "en" };
    const [populatedRow, missingRow] = buildCatalogRows(
      { "menu.play": "开始游戏 {who}", "menu.quit": "退出" },
      { "menu.play": "Play" },
      localeRole,
    );
    const noop = () => {};

    // 1. Populated CatalogEntryRow: key, source, read-mode translation, and inline error are selectable;
    // read-mode translation is not wrapped in <button>, and MissingParamsBadge stays unselectable.
    const rowHtml = renderToStaticMarkup(
      <CatalogEntryRow
        row={{ ...populatedRow!, valueError: "Invalid format" }}
        role={localeRole}
        search=""
        activeCell={null}
        isSelected={false}
        isFocused={true}
        isSubmitting={false}
        usage={undefined}
        onSelectRow={noop}
        onOpenUsages={noop}
        onStartEdit={noop}
        onDraftChange={noop}
        onSelectionTrack={noop}
        onInsertParam={noop}
        onCommit={noop}
        onCancel={noop}
        onKeepExternal={noop}
        onOpenRename={noop}
        onDeleteKey={noop}
        onClearEntry={noop}
      />,
    );

    const rowCss = cssRulesForClasses(compiledCss, rowHtml.match(/^<div class="([^"]+)"/)![1]!);
    expect(rowCss).not.toContain("inset 2px 0 0");
    expect(rowCss).not.toContain("cursor:pointer");
    expect(rowCss).toContain("background-color:");

    const keyMatch = rowHtml.match(
      /<span data-selectable="true" class="([^"]+)">menu\.play<\/span>/,
    );
    expect(keyMatch).not.toBeNull();
    expect(cssRulesForClasses(compiledCss, keyMatch![1]!)).toContain("user-select:text");

    const sourceMatch = rowHtml.match(
      /<div data-selectable="true" class="([^"]+)">[\s\S]*?开始游戏/,
    );
    expect(sourceMatch).not.toBeNull();
    expect(cssRulesForClasses(compiledCss, sourceMatch![1]!)).toContain("user-select:text");

    // Read-mode value uses role="button" container (not <button>) and puts selectableText on the value leaf only.
    expect(rowHtml).toContain('<div role="button" tabindex="0" data-catalog-key="menu.play"');
    const readValMatch = rowHtml.match(
      /<span data-selectable="true" class="([^"]+)"><span data-message-text="">Play<\/span><\/span>/,
    );
    expect(readValMatch).not.toBeNull();
    expect(cssRulesForClasses(compiledCss, readValMatch![1]!)).toContain("user-select:text");

    const missingBadgeMatch = rowHtml.match(/<span data-missing-params="who"[^>]*class="([^"]+)"/);
    expect(missingBadgeMatch).not.toBeNull();
    expect(cssRulesForClasses(compiledCss, missingBadgeMatch![1]!)).not.toContain(
      "user-select:text",
    );

    const errMatch = rowHtml.match(
      /<span data-selectable="true" class="([^"]+)">Invalid format<\/span>/,
    );
    expect(errMatch).not.toBeNull();
    expect(cssRulesForClasses(compiledCss, errMatch![1]!)).toContain("user-select:text");

    // 2. Conflict comparison: "Current: " structural label and "(cleared)" absent placeholder stay unselectable,
    // while a real non-absent comparison value IS selectable.
    const absentConflictHtml = renderToStaticMarkup(
      <CatalogEntryRow
        row={populatedRow!}
        role={localeRole}
        search=""
        activeCell={{
          kind: "conflict",
          file: META.files["en"]!,
          key: "menu.play",
          draftText: "Play!",
          actual: { kind: "absent" },
          message: "conflict",
        }}
        isSelected={true}
        isFocused={false}
        isSubmitting={false}
        usage={undefined}
        onSelectRow={noop}
        onOpenUsages={noop}
        onStartEdit={noop}
        onDraftChange={noop}
        onSelectionTrack={noop}
        onInsertParam={noop}
        onCommit={noop}
        onCancel={noop}
        onKeepExternal={noop}
        onOpenRename={noop}
        onDeleteKey={noop}
        onClearEntry={noop}
      />,
    );
    const absentConflictMatch = absentConflictHtml.match(
      /<span class="([^"]+)"><span class="([^"]+)">Current: <\/span><span(?: class="([^"]+)")?>\(cleared\)<\/span><\/span>/,
    );
    expect(absentConflictMatch).not.toBeNull();
    expect(cssRulesForClasses(compiledCss, absentConflictMatch![1]!)).not.toContain(
      "user-select:text",
    );
    expect(cssRulesForClasses(compiledCss, absentConflictMatch![2]!)).not.toContain(
      "user-select:text",
    );
    expect(absentConflictMatch![3]).toBeUndefined();
    expect(absentConflictHtml).not.toMatch(/data-selectable="true"[^>]*>\(cleared\)/);

    const realConflictHtml = renderToStaticMarkup(
      <CatalogEntryRow
        row={populatedRow!}
        role={localeRole}
        search=""
        activeCell={{
          kind: "conflict",
          file: META.files["en"]!,
          key: "menu.play",
          draftText: "Play!",
          actual: { kind: "value", value: "External Play" },
          message: "conflict",
        }}
        isSelected={true}
        isFocused={false}
        isSubmitting={false}
        usage={undefined}
        onSelectRow={noop}
        onOpenUsages={noop}
        onStartEdit={noop}
        onDraftChange={noop}
        onSelectionTrack={noop}
        onInsertParam={noop}
        onCommit={noop}
        onCancel={noop}
        onKeepExternal={noop}
        onOpenRename={noop}
        onDeleteKey={noop}
        onClearEntry={noop}
      />,
    );
    const realConflictMatch = realConflictHtml.match(
      /<span class="([^"]+)"><span class="([^"]+)">Current: <\/span><span data-selectable="true" class="([^"]+)">External Play<\/span><\/span>/,
    );
    expect(realConflictMatch).not.toBeNull();
    expect(cssRulesForClasses(compiledCss, realConflictMatch![1]!)).not.toContain(
      "user-select:text",
    );
    expect(cssRulesForClasses(compiledCss, realConflictMatch![2]!)).not.toContain(
      "user-select:text",
    );
    expect(cssRulesForClasses(compiledCss, realConflictMatch![3]!)).toContain("user-select:text");

    // 3. Missing translation placeholder stays unselectable.
    const missingHtml = renderToStaticMarkup(
      <CatalogEntryRow
        row={missingRow!}
        role={localeRole}
        search=""
        activeCell={null}
        isSelected={false}
        isFocused={false}
        isSubmitting={false}
        usage={undefined}
        onSelectRow={noop}
        onOpenUsages={noop}
        onStartEdit={noop}
        onDraftChange={noop}
        onSelectionTrack={noop}
        onInsertParam={noop}
        onCommit={noop}
        onCancel={noop}
        onKeepExternal={noop}
        onOpenRename={noop}
        onDeleteKey={noop}
        onClearEntry={noop}
      />,
    );
    expect(missingHtml).toContain("Untranslated (falls back to source)");
    expect(missingHtml).not.toMatch(
      /data-selectable="true"[^>]*>[^<]*Untranslated \(falls back to source\)/,
    );

    // 4. Full CatalogView: preview labels unselectable + mounted CatalogView centered jump in 60px body viewport.
    const sourceFile = META.sourceFile;
    const enFile = META.files["en"]!;
    const sourceData: Record<string, string> = {};
    const enData: Record<string, string> = {};
    for (let i = 0; i < 10; i++) {
      const key = `greet.${String(i).padStart(2, "0")}`;
      sourceData[key] = `你好 ${i} {name}`;
      enData[key] = `Hello ${i} {name}`;
    }
    const focusedCell = new Store<{
      readonly current: {
        readonly file: string;
        readonly rowId: string;
        readonly seq: number;
      } | null;
    }>({ current: null });
    const editor = {
      connection: new Store({
        documents: new Map(),
        data: new Map([
          [sourceFile, sourceData],
          [enFile, enData],
        ]),
        assets: [],
      }),
      ui: new Store({ file: enFile, selection: [], propertySearch: "" }),
      extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
      contentMeta: new Store({
        tables: [],
        i18n: META,
      }),
      codeRefSnapshot: new Store({ current: null }),
      focusedCell,
      view: new Store({ current: null }),
      registerLocalDraftGuard: () => () => {},
      notifyLocalDraftChanged: () => {},
      getContentReferences: () => ({
        status: "complete",
        coverage: "complete",
        messagesCoverage: "complete",
        tablesCoverage: {},
        unknownReasons: [],
        get: () => ({
          coverage: "complete",
          totalCount: 1,
          codeRefs: [],
          sceneRefs: [],
          dataRefs: [],
          unknownReasons: [],
        }),
        getColumn: () => ({ coverage: "complete", totalCount: 1, sites: [] }),
      }),
      assetNames: () => new Set(),
      assetPathOf: () => null,
    } as unknown as EditorService;

    getCatalogDraftSession(editor).dispatch({
      type: "beginEdit",
      file: enFile,
      key: "greet.00",
      currentValue: "Hello 0 {name}",
    });

    const viewHtml = renderToStaticMarkup(
      createElement(
        EditorProvider,
        { value: editor },
        createElement(CatalogView, { file: enFile }),
      ),
    );
    const toolbarMatch = viewHtml.match(
      /<div role="group" aria-label="i18n catalog toolbar" class="([^"]+)">/,
    );
    expect(toolbarMatch).not.toBeNull();
    expect(cssRulesForClasses(compiledCss, toolbarMatch![1]!)).toContain("min-height:36px");

    for (const localeLabel of [`${META.source}: `, "en: "] as const) {
      const previewMatch = viewHtml.match(
        new RegExp(
          `<span class="([^"]+)"><span class="([^"]+)">${localeLabel}<\\/span><span data-selectable="true" class="([^"]+)">([^<]+)<\\/span><\\/span>`,
        ),
      );
      expect(previewMatch).not.toBeNull();
      expect(cssRulesForClasses(compiledCss, previewMatch![1]!)).not.toContain("user-select:text");
      expect(cssRulesForClasses(compiledCss, previewMatch![2]!)).not.toContain("user-select:text");
      expect(cssRulesForClasses(compiledCss, previewMatch![3]!)).toContain("user-select:text");
      expect(previewMatch![4]).toContain("Example");
    }

    // Mounted CatalogView in a 60px body viewport: gridHead sits outside scroller, and centered jump to greet.05 puts it at y=12..48.
    const dom = installCatalogDom(60, 36);
    let root: Root | null = null;
    try {
      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(CatalogView, { file: enFile }),
          ),
        );
      });

      const scroller = container.querySelector("[data-scroll-fade]")!;
      expect(scroller).not.toBeNull();
      expect(scroller.getAttribute).toBeDefined();
      const head = scroller.previousSibling;
      expect(head).not.toBeNull();
      expect(head!.textContent).toContain("Key");
      const gridHeadCss = cssRulesForClasses(compiledCss, head!.className);
      expect(gridHeadCss).toContain("background-color:var(");
      expect(gridHeadCss).not.toContain("position:sticky");

      await act(async () => {
        focusedCell.set({ current: { file: enFile, rowId: "greet.05", seq: 1 } });
        await new Promise((r) => setTimeout(r, 20));
      });
      const row5 = scroller.querySelector('[data-index="5"]');
      expect(row5).not.toBeNull();
      const row5Transform = String(row5!.style.transform ?? "");
      const row5Start = Number.parseFloat(row5Transform.replace("translateY(", ""));
      const viewportTop = row5Start - scroller.scrollTop;
      expect(viewportTop).toBe(12);
      expect(viewportTop + 36).toBe(48);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test("mounted CatalogView renders locale completion %, Next Missing (F8) wrap-around, Fill from Source, and ArrowUp/Down/Enter navigation", async () => {
    const sourceFile = META.sourceFile;
    const enFile = META.files.en!;
    const sourceData = {
      "a.first": "First text",
      "b.second": "Second text",
      "c.third": "Third text",
      "d.fourth": "Fourth text",
    };
    const dataStore = new Store({
      documents: new Map(),
      data: new Map<string, Record<string, string>>([
        [sourceFile, sourceData],
        [enFile, { "a.first": "Translated 1", "c.third": "Translated 3" }],
      ]),
      assets: [],
    });
    const runCalls: { readonly name: string; readonly input: unknown }[] = [];
    Object.assign(dataStore, {
      run: async (
        name: string,
        input: { readonly file: string; readonly path: readonly string[]; readonly value?: string },
      ) => {
        runCalls.push({ name, input });
        if (name === "data.set") {
          const nextData = new Map(dataStore.state.data);
          const nextMap = { ...nextData.get(input.file) };
          const key = input.path[0]!;
          if (input.value === undefined) delete nextMap[key];
          else nextMap[key] = input.value;
          nextData.set(input.file, nextMap);
          dataStore.set({ data: nextData });
        }
        return {};
      },
    });
    const editor = {
      connection: dataStore,
      ui: new Store({ file: enFile, selection: [], propertySearch: "" }),
      extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
      contentMeta: new Store({ tables: [], i18n: META }),
      codeRefSnapshot: new Store({ current: null }),
      focusedCell: new Store({ current: null }),
      view: new Store({ current: null }),
      notices: { add: () => {} },
      registerLocalDraftGuard: () => () => {},
      notifyLocalDraftChanged: () => {},
      report: () => {},
      getContentReferences: () => ({
        status: "complete",
        coverage: "complete",
        messagesCoverage: "complete",
        tablesCoverage: {},
        unknownReasons: [],
        get: () => ({
          coverage: "complete",
          totalCount: 1,
          codeRefs: [],
          sceneRefs: [],
          dataRefs: [],
          unknownReasons: [],
        }),
        getColumn: () => ({ coverage: "complete", totalCount: 1, sites: [] }),
      }),
      assetNames: () => new Set(),
      assetPathOf: () => null,
    } as unknown as EditorService;

    const dom = installCatalogDom(240, 48);
    (dom.doc.defaultView as { getSelection?: () => unknown }).getSelection = () => ({
      isCollapsed: true,
      toString: () => "",
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
    });
    let root: Root | null = null;
    try {
      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(CatalogView, { file: enFile }),
          ),
        );
      });

      // 1. Completion % badge on locale tab (2 of 4 = 50%).
      const pctBadge = container.querySelector(`[data-locale-completion="${enFile}"]`);
      expect(pctBadge).not.toBeNull();
      expect(pctBadge!.textContent).toBe("50%");

      const settleRaf = () => new Promise<void>((r) => setTimeout(r, 20));
      const rootEl = container.firstChild as MiniDomNode;

      // 2. Click Next Missing / press F8 -> jumps to "b.second", F8 again -> "d.fourth", F8 again -> wraps around to "b.second".
      expect(container.querySelector('[data-catalog-key="b.second"]')).not.toBeNull();
      const nextMissingBtn = container
        .querySelectorAll("button")
        .find((b) => b.textContent.trim() === "Next Missing")!;
      expect(nextMissingBtn).toBeDefined();
      expect(nextMissingBtn.disabled).toBe(false);
      await act(async () => {
        nextMissingBtn.click();
      });
      await act(async () => {
        await settleRaf();
      });
      const fillCheck = container
        .querySelectorAll("button")
        .find((b) => b.textContent.trim() === "Fill from Source")!;
      expect(fillCheck.disabled).toBe(false);
      expect(dom.doc.activeElement?.getAttribute("data-catalog-key")).toBe("b.second");

      const pressF8 = async () => {
        await act(async () => {
          rootEl.dispatchEvent({
            type: "keydown",
            key: "F8",
            shiftKey: false,
            altKey: false,
            metaKey: false,
            ctrlKey: false,
            bubbles: true,
            preventDefault() {},
            stopPropagation() {},
          });
        });
        await act(async () => {
          await settleRaf();
        });
      };
      await pressF8();
      expect(dom.doc.activeElement?.getAttribute("data-catalog-key")).toBe("d.fourth");
      await pressF8();
      expect(dom.doc.activeElement?.getAttribute("data-catalog-key")).toBe("b.second");

      // 3. ArrowDown moves focus from "b.second" to "c.third", ArrowUp back to "b.second", Enter edits "b.second".
      await act(async () => {
        dom.doc.activeElement!.dispatchEvent({
          type: "keydown",
          key: "ArrowDown",
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      await act(async () => {
        await settleRaf();
      });
      expect(dom.doc.activeElement?.getAttribute("data-catalog-key")).toBe("c.third");

      await act(async () => {
        dom.doc.activeElement!.dispatchEvent({
          type: "keydown",
          key: "ArrowUp",
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      await act(async () => {
        await settleRaf();
      });
      expect(dom.doc.activeElement?.getAttribute("data-catalog-key")).toBe("b.second");

      // 4. Click "Fill from Source" toolbar button for selected "b.second" -> commits "Second text" and updates % to 75%.
      const fillBtn = container
        .querySelectorAll("button")
        .find((b) => b.textContent.trim() === "Fill from Source")!;
      expect(fillBtn).toBeDefined();
      await act(async () => {
        fillBtn.click();
      });
      expect(runCalls).toHaveLength(1);
      expect(runCalls[0]!.input).toEqual({
        file: enFile,
        path: ["b.second"],
        value: "Second text",
        expected: { kind: "absent" },
      });
      expect(container.querySelector(`[data-locale-completion="${enFile}"]`)?.textContent).toBe(
        "75%",
      );

      // 5. Enter on focused "d.fourth" opens edit mode.
      await pressF8();
      expect(dom.doc.activeElement?.getAttribute("data-catalog-key")).toBe("d.fourth");
      await act(async () => {
        dom.doc.activeElement!.dispatchEvent({
          type: "keydown",
          key: "Enter",
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      const textarea = container.querySelector('textarea[data-catalog-key="d.fourth"]');
      expect(textarea).not.toBeNull();
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test("mounted CatalogView skips Enter on row action buttons and recomputes live missing rows after F8 commits the last missing key", async () => {
    const sourceFile = META.sourceFile;
    const enFile = META.files.en!;
    const sourceData = {
      "a.first": "First text",
      "b.second": "Second text",
      "c.third": "Third text",
      "d.fourth": "Fourth text",
    };
    const dataStore = new Store({
      documents: new Map(),
      data: new Map<string, Record<string, string>>([
        [sourceFile, sourceData],
        [enFile, { "a.first": "Translated 1", "c.third": "Translated 3" }],
      ]),
      assets: [],
    });
    Object.assign(dataStore, {
      run: async (
        name: string,
        input: { readonly file: string; readonly path: readonly string[]; readonly value?: string },
      ) => {
        if (name === "data.set") {
          const nextData = new Map(dataStore.state.data);
          const nextMap = { ...nextData.get(input.file) };
          const key = input.path[0]!;
          if (input.value === undefined) delete nextMap[key];
          else nextMap[key] = input.value;
          nextData.set(input.file, nextMap);
          dataStore.set({ data: nextData });
        }
        return {};
      },
    });
    const editor = {
      connection: dataStore,
      ui: new Store({ file: enFile, selection: [], propertySearch: "" }),
      extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
      contentMeta: new Store({ tables: [], i18n: META }),
      codeRefSnapshot: new Store({ current: null }),
      focusedCell: new Store({ current: null }),
      view: new Store({ current: null }),
      notices: { add: () => {} },
      registerLocalDraftGuard: () => () => {},
      notifyLocalDraftChanged: () => {},
      report: () => {},
      getContentReferences: () => ({
        status: "complete",
        coverage: "complete",
        messagesCoverage: "complete",
        tablesCoverage: {},
        unknownReasons: [],
        get: () => ({
          coverage: "complete",
          totalCount: 1,
          codeRefs: [],
          sceneRefs: [],
          dataRefs: [],
          unknownReasons: [],
        }),
        getColumn: () => ({ coverage: "complete", totalCount: 1, sites: [] }),
      }),
      assetNames: () => new Set(),
      assetPathOf: () => null,
    } as unknown as EditorService;

    const dom = installCatalogDom(240, 48);
    (dom.doc.defaultView as { getSelection?: () => unknown }).getSelection = () => ({
      isCollapsed: true,
      toString: () => "",
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
    });
    let root: Root | null = null;
    try {
      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(CatalogView, { file: enFile }),
          ),
        );
      });

      const settleRaf = () => new Promise<void>((r) => setTimeout(r, 20));
      const rootEl = container.firstChild as MiniDomNode;
      const nextMissingBtn = container
        .querySelectorAll("button")
        .find((b) => b.textContent.trim() === "Next Missing")!;

      // Select "b.second" via Next Missing so selectedRow is set.
      await act(async () => {
        nextMissingBtn.click();
      });
      await act(async () => {
        await settleRaf();
      });
      expect(dom.doc.activeElement?.getAttribute("data-catalog-key")).toBe("b.second");

      // Dispatch Enter directly from an enabled nested row action button: must NOT open inline editor.
      const fillRowBtn = container
        .querySelectorAll("button")
        .find((b) => b.getAttribute("aria-label") === "Fill from source" && !b.disabled)!;
      await act(async () => {
        fillRowBtn.dispatchEvent({
          type: "keydown",
          key: "Enter",
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(container.querySelector("textarea")).toBeNull();

      // Edit "d.fourth", update draft to a valid translation, and press F8 -> jumps to "b.second".
      await act(async () => {
        container.querySelector('[data-catalog-key="d.fourth"]')!.click();
      });
      await act(async () => {
        getCatalogDraftSession(editor).dispatch({
          type: "changeDraft",
          text: "Translated 4",
        });
      });
      await act(async () => {
        rootEl.dispatchEvent({
          type: "keydown",
          key: "F8",
          shiftKey: false,
          altKey: false,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      await act(async () => {
        await settleRaf();
      });
      expect(dom.doc.activeElement?.getAttribute("data-catalog-key")).toBe("b.second");

      // Now edit the final missing key "b.second" and press F8 -> settles to 0 missing keys.
      await act(async () => {
        container.querySelector('[data-catalog-key="b.second"]')!.click();
      });
      await act(async () => {
        getCatalogDraftSession(editor).dispatch({
          type: "changeDraft",
          text: "Translated 2",
        });
      });
      await act(async () => {
        rootEl.dispatchEvent({
          type: "keydown",
          key: "F8",
          shiftKey: false,
          altKey: false,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      await act(async () => {
        await settleRaf();
      });
      expect(container.querySelector(`[data-locale-completion="${enFile}"]`)?.textContent).toBe(
        "100%",
      );
      expect(
        nextMissingBtn.disabled ||
          nextMissingBtn.hasAttribute("disabled") ||
          nextMissingBtn.hasAttribute("data-disabled"),
      ).toBe(true);
      expect(dom.doc.activeElement?.getAttribute("data-catalog-key")).toBeNull();
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test("mounted CatalogView switches internal locale tabs without opening duplicate editor tabs, labels New Message fields, and supports overridable unknown-code delete/rename", async () => {
    const sourceFile = META.sourceFile;
    const enFile = META.files.en!;
    const calls: { readonly name: string; readonly input: unknown }[] = [];
    const opened: string[] = [];
    const dataStore = new Store({
      documents: new Map(),
      data: new Map<string, Record<string, string>>([
        [sourceFile, { "ui.orphan": "Orphan", "ui.code": "Used in code" }],
        [enFile, { "ui.orphan": "Orphan EN", "ui.code": "Used in code EN" }],
      ]),
      assets: [],
    });
    Object.assign(dataStore, {
      run: async (name: string, input: unknown) => {
        calls.push({ name, input });
        return {};
      },
    });
    const editor = {
      connection: dataStore,
      ui: new Store({ file: enFile, selection: [], propertySearch: "" }),
      extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
      contentMeta: new Store({ tables: [], i18n: META }),
      codeRefSnapshot: new Store({ current: null }),
      focusedCell: new Store({ current: null }),
      view: new Store({ current: null }),
      notices: { add: () => {} },
      open: (file: string) => {
        opened.push(file);
      },
      attempt: <T,>(promise: Promise<T>): Promise<boolean> =>
        promise.then(
          () => true,
          () => false,
        ),
      registerLocalDraftGuard: () => () => {},
      notifyLocalDraftChanged: () => {},
      report: () => {},
      getContentReferences: () => ({
        status: "unknown-code",
        coverage: "unknown-code",
        messagesCoverage: "unknown-code",
        tablesCoverage: {},
        unknownReasons: ["src/main.ts: dynamic key"],
        get: (target: { readonly kind: string; readonly key?: string }) =>
          target.key === "ui.code"
            ? {
                coverage: "complete",
                confirmedCode: 1,
                possibleCode: 0,
                totalCount: 1,
                codeRefs: [],
                sceneRefs: [],
                dataRefs: [],
                unknownReasons: [],
              }
            : {
                coverage: "unknown-code",
                confirmedCode: 0,
                possibleCode: 0,
                totalCount: 0,
                codeRefs: [],
                sceneRefs: [],
                dataRefs: [],
                unknownReasons: ["src/main.ts: dynamic key"],
              },
        getColumn: () => ({ coverage: "complete", totalCount: 0, sites: [] }),
      }),
      assetNames: () => new Set(),
      assetPathOf: () => null,
    } as unknown as EditorService;

    const dom = installCatalogDom(240, 48);
    let root: ReturnType<typeof createRoot> | null = null;
    try {
      const container = (
        dom.doc as unknown as { createElement(t: string): MiniDomNode }
      ).createElement("div");
      (dom.doc.body as MiniDomNode & { appendChild(c: MiniDomNode): void }).appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(CatalogView, { file: enFile }),
          ),
        );
      });

      // 1. Switch internal locale tab -> updates active catalog view without calling editor.open
      const catalogTabs = container
        .querySelector('[aria-label="Catalog files"]')!
        .querySelectorAll("button");
      const sourceTab = catalogTabs.find((tab) => tab.textContent.includes("zh-CN"))!;
      expect(sourceTab).toBeDefined();
      await act(async () => {
        sourceTab.click();
      });
      expect(opened).toEqual([]);
      expect(sourceTab.getAttribute("aria-pressed")).toBe("true");

      // 2. New Message dialog displays visible Key and Source text labels
      const newBtn = container
        .querySelectorAll("button")
        .find((b) => b.textContent.includes("New Message"))!;
      await act(async () => {
        newBtn.click();
      });
      const labelTexts = (dom.doc.body as MiniDomNode)
        .querySelectorAll("label")
        .map((l) => l.textContent);
      expect(labelTexts).toContain("Key");
      expect(labelTexts).toContain("Source text");
      const cancelBtn = (dom.doc.body as MiniDomNode)
        .querySelectorAll("button")
        .find((b) => b.textContent === "Cancel")!;
      await act(async () => {
        cancelBtn.click();
      });

      // 3. Hard-blocked row (ui.code confirmed ref) exposes real DOM disabled state on Delete
      const rows = container.querySelectorAll("[data-index]");
      const codeRow = rows.find((r) => r.querySelector('[data-catalog-key="ui.code"]') !== null)!;
      const codeDeleteBtn = codeRow
        .querySelectorAll("button")
        .find((b) => (b.getAttribute("aria-label") ?? "").includes("in code"))!;
      expect(codeDeleteBtn.disabled || codeDeleteBtn.hasAttribute("disabled")).toBe(true);

      // 4. Overridable unknown-code row (ui.orphan) enables Delete -> shows warning + "Delete anyway"
      const orphanRow = rows.find(
        (r) => r.querySelector('[data-catalog-key="ui.orphan"]') !== null,
      )!;
      const orphanDeleteBtn = orphanRow
        .querySelectorAll("button")
        .find((b) => (b.getAttribute("aria-label") ?? "").includes("Delete key"))!;
      expect(orphanDeleteBtn.disabled || orphanDeleteBtn.hasAttribute("disabled")).toBe(false);
      await act(async () => {
        orphanDeleteBtn.click();
      });
      const deleteAnywayBtn = (dom.doc.body as MiniDomNode)
        .querySelectorAll("button")
        .find((b) => b.textContent === "Delete anyway");
      expect(deleteAnywayBtn).toBeDefined();
      await act(async () => {
        deleteAnywayBtn!.click();
      });
      expect(calls).toContainEqual({
        name: "i18n.key.delete",
        input: { key: "ui.orphan", allowIncompleteCoverage: true },
      });
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });
});
