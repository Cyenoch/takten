import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import type { TableColumnMeta } from "../../client/api";
import type { EditorService } from "../../client/editor";
import type { EditorProvider as EditorProviderType } from "../../client/hooks";
import { Store } from "../../client/store";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import {
  cssRulesForClasses,
  installTestDom,
  loadTestCreateRoot,
  type MiniDomNode,
} from "../../ui/testDomHarness";
import type { TableDataCell as TableDataCellType } from "./cellEditor";
import { IDLE_ACTIVE_CELL, type TableRowEntry } from "./tableState";
import type {
  TableView as TableViewType,
  autoFitColumnWidth as AutoFitType,
  centeredTableScrollTop as CenteredTableScrollTopType,
  clampColumnWidth as ClampType,
  minWidthForColumn as MinWidthType,
  startColumnResize as StartResizeType,
  widthForColumn as WidthForColType,
} from "./view";

interface CompiledTableViewMods {
  readonly TableView: typeof TableViewType;
  readonly TableDataCell: typeof TableDataCellType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly autoFitColumnWidth: typeof AutoFitType;
  readonly centeredTableScrollTop: typeof CenteredTableScrollTopType;
  readonly clampColumnWidth: typeof ClampType;
  readonly minWidthForColumn: typeof MinWidthType;
  readonly startColumnResize: typeof StartResizeType;
  readonly widthForColumn: typeof WidthForColType;
  readonly css: string;
}

let mods: CompiledTableViewMods;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  const tablesDir = import.meta.dir;
  const hooksPath = join(tablesDir, "..", "..", "client", "hooks.ts");
  const { mods: imported, css } = await compileEditorTestModule<Omit<CompiledTableViewMods, "css">>(
    {
      resolveFrom: tablesDir,
      code: `export { TableView, autoFitColumnWidth, centeredTableScrollTop, clampColumnWidth, minWidthForColumn, startColumnResize, widthForColumn } from ${JSON.stringify(join(tablesDir, "view.tsx"))};
export { TableDataCell } from ${JSON.stringify(join(tablesDir, "cellEditor.tsx"))};
export { EditorProvider } from ${JSON.stringify(hooksPath)};\n`,
    },
  );
  mods = { ...imported, css };
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

type MiniNode = MiniDomNode;

function installTableDom(viewportHeight: number) {
  return installTestDom({
    clientWidth: () => 600,
    clientHeight: (el) => (el.getAttribute("role") === "grid" ? viewportHeight : 26),
    scrollWidth: () => 600,
    scrollHeight: (el) => {
      if (el.getAttribute("role") !== "grid") return 26;
      const vBody = el
        .querySelectorAll("div")
        .find((d) => Boolean(d.style.height && String(d.style.height).endsWith("px")));
      const bodyHeight = vBody?.style.height ? Number.parseFloat(String(vBody.style.height)) : 0;
      return 36 + bodyHeight;
    },
    offsetHeight: (el) =>
      el.getAttribute("role") === "row" && !el.hasAttribute("aria-rowindex") ? 36 : 26,
    clampScrollTop: true,
    getBoundingClientRect: (el) => {
      const h = el.getAttribute("role") === "grid" ? viewportHeight : el.offsetHeight;
      return { left: 0, top: 0, right: 600, bottom: h, width: 600, height: h };
    },
    getComputedStyle: () => ({ overflowX: "auto", overflowY: "auto" }),
  });
}

describe("TableView column default width, auto-fit, and pointer resize lifecycle", () => {
  test("sizes narrow kinds to accommodate full header labels without truncation", () => {
    const { widthForColumn } = mods;
    const hiddenBool: TableColumnMeta = { name: "hidden", kind: "bool", optional: false };
    const damageInt: TableColumnMeta = { name: "contact_damage", kind: "int", optional: false };
    const telegraphNum: TableColumnMeta = { name: "telegraph_ms", kind: "num", optional: false };
    const refCol: TableColumnMeta = {
      name: "drop",
      kind: "ref",
      optional: true,
      refTable: "enemy_loot",
    };
    const hugeTitle: TableColumnMeta = {
      name: "long_col",
      title: "a".repeat(80),
      kind: "string",
      optional: false,
    };

    expect(widthForColumn(hiddenBool)).toBeGreaterThan(72);
    expect(widthForColumn(damageInt)).toBeGreaterThan(150);
    expect(widthForColumn(telegraphNum)).toBeGreaterThan(140);
    expect(widthForColumn(refCol)).toBeGreaterThan(156);
    expect(widthForColumn(hugeTitle)).toBe(360);
  });

  test("autoFitColumnWidth expands to fit long numeric/text cell contents and clamps to bounds", () => {
    const { autoFitColumnWidth, clampColumnWidth, minWidthForColumn, widthForColumn } = mods;
    const angleCol: TableColumnMeta = { name: "shot_spread", kind: "num", optional: false };
    const rows: readonly TableRowEntry[] = [
      { id: "slime", order: 0, cells: { shot_spread: 6.283185307179586 } },
      { id: "bat", order: 1, cells: { shot_spread: 0.5 } },
    ];
    const fitted = autoFitColumnWidth(angleCol, rows);
    expect(fitted).toBeGreaterThan(widthForColumn(angleCol));

    const pkCol: TableColumnMeta = { name: "id", kind: "id", optional: false };
    expect(autoFitColumnWidth(pkCol, [{ id: "a", order: 0, cells: {} }])).toBe(
      minWidthForColumn(pkCol),
    );
    expect(
      autoFitColumnWidth({ name: "note", kind: "devNote", optional: true }, [
        { id: "x", order: 0, cells: { note: "z".repeat(200) } },
      ]),
    ).toBe(640);
    expect(clampColumnWidth(angleCol, 10)).toBe(72);
  });

  describe("startColumnResize window listener lifecycle", () => {
    let prevWindow: unknown;
    let activeListeners: Map<string, Set<EventListener>>;

    beforeEach(() => {
      prevWindow = (globalThis as { window?: unknown }).window;
      activeListeners = new Map();
      const target = new EventTarget();
      const origAdd = target.addEventListener.bind(target);
      const origRemove = target.removeEventListener.bind(target);
      target.addEventListener = (type, listener, options) => {
        if (typeof listener === "function") {
          let set = activeListeners.get(type);
          if (!set) {
            set = new Set();
            activeListeners.set(type, set);
          }
          set.add(listener);
          if (typeof options === "object" && options?.signal) {
            options.signal.addEventListener(
              "abort",
              () => activeListeners.get(type)?.delete(listener),
              { once: true },
            );
          }
        }
        origAdd(type, listener, options);
      };
      target.removeEventListener = (type, listener, options) => {
        if (typeof listener === "function") activeListeners.get(type)?.delete(listener);
        origRemove(type, listener, options);
      };
      Object.assign(globalThis, { window: target });
    });

    afterEach(() => {
      if (prevWindow === undefined) Reflect.deleteProperty(globalThis, "window");
      else Object.assign(globalThis, { window: prevWindow });
    });

    const pointerEvent = (type: string, pointerId: number, clientX: number) =>
      Object.assign(new Event(type), { pointerId, clientX });

    test("tracks matching pointerId, clamps widths, and cleans up listeners on pointerup or blur", () => {
      const { startColumnResize } = mods;
      const widths: number[] = [];
      let ended = 0;

      const stop = startColumnResize({
        pointerId: 1,
        startX: 100,
        startWidth: 140,
        minWidth: 72,
        onWidth: (w) => widths.push(w),
        onEnd: () => {
          ended += 1;
        },
      });

      expect(activeListeners.get("pointermove")?.size).toBe(1);
      expect(activeListeners.get("pointerup")?.size).toBe(1);
      expect(activeListeners.get("pointercancel")?.size).toBe(1);
      expect(activeListeners.get("blur")?.size).toBe(1);

      // Ignore secondary pointer.
      window.dispatchEvent(pointerEvent("pointermove", 2, 300));
      expect(widths).toEqual([]);

      // Move active pointer +50px -> 190, then far left -> clamped at 72.
      window.dispatchEvent(pointerEvent("pointermove", 1, 150));
      window.dispatchEvent(pointerEvent("pointermove", 1, -200));
      expect(widths).toEqual([190, 72]);

      // Pointerup with wrong pointerId must not end drag.
      window.dispatchEvent(pointerEvent("pointerup", 2, 150));
      expect(ended).toBe(0);

      // Pointerup with active pointerId ends drag and removes all listeners.
      window.dispatchEvent(pointerEvent("pointerup", 1, 150));
      expect(ended).toBe(1);
      for (const set of activeListeners.values()) {
        expect(set.size).toBe(0);
      }

      // Calling cleanup again is idempotent; later moves are ignored.
      stop();
      window.dispatchEvent(pointerEvent("pointermove", 1, 250));
      expect(widths).toEqual([190, 72]);
      expect(ended).toBe(1);

      // Window blur also ends an in-progress drag and removes listeners.
      startColumnResize({
        pointerId: 3,
        startX: 200,
        startWidth: 150,
        minWidth: 72,
        onWidth: (w) => widths.push(w),
        onEnd: () => {
          ended += 1;
        },
      });
      window.dispatchEvent(new Event("blur"));
      expect(ended).toBe(2);
      for (const set of activeListeners.values()) {
        expect(set.size).toBe(0);
      }
    });
  });

  test("renders opaque sticky 36px column headers without cursor:pointer and makes values, list items, and inline errors selectable", () => {
    const { TableView, TableDataCell, EditorProvider, css } = mods;

    const file = "tables/items.csv";
    const editor = {
      connection: new Store({
        documents: new Map(),
        data: new Map([[file, { potion: { id: "potion", hp: 50 } }]]),
        assets: [],
      }),
      ui: new Store({ file, selection: [], propertySearch: "" }),
      extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
      contentMeta: new Store({
        tables: [
          {
            name: "items",
            file,
            boundToNameList: false,
            columns: [{ name: "hp", kind: "int", optional: false }],
          },
        ],
        i18n: null,
      }),
      codeRefSnapshot: new Store({ current: null }),
      focusedCell: new Store({ current: null }),
      view: new Store({ current: null }),
      registerLocalDraftGuard: () => () => {},
      notifyLocalDraftChanged: () => {},
      getContentReferences: () => ({
        status: "complete",
        coverage: "complete",
        messagesCoverage: "complete",
        tablesCoverage: { items: { rows: "complete", columns: {} } },
        unknownReasons: [],
        get: () => ({ coverage: "complete", totalCount: 1, sites: [] }),
        getColumn: () => ({ coverage: "complete", totalCount: 1, sites: [] }),
      }),
      assetNames: () => new Set(),
      assetPathOf: () => null,
    } as unknown as EditorService;

    const viewHtml = renderToStaticMarkup(
      createElement(EditorProvider, { value: editor }, createElement(TableView, { file })),
    );
    const toolbarMatch = viewHtml.match(/<div role="group" aria-label="items" class="([^"]+)">/);
    expect(toolbarMatch).not.toBeNull();
    const toolbarCss = cssRulesForClasses(css, toolbarMatch![1]!);
    expect(toolbarCss).toContain("min-height:36px");

    const headerRowMatch = viewHtml.match(/<div role="row" class="([^"]+)">/);
    expect(headerRowMatch).not.toBeNull();
    const headerRowCss = cssRulesForClasses(css, headerRowMatch![1]!);
    expect(headerRowCss).toContain("position:sticky");
    expect(headerRowCss).toContain("height:36px");
    expect(headerRowCss).toContain("background-color:var(");
    expect(headerRowCss).not.toContain("cursor:pointer");

    const colHeaderMatches = [...viewHtml.matchAll(/<div role="columnheader" class="([^"]+)"/g)];
    expect(colHeaderMatches.length).toBeGreaterThanOrEqual(3);
    for (const m of colHeaderMatches) {
      const cellCss = cssRulesForClasses(css, m[1]!);
      expect(cellCss).toContain("background-color:var(");
      expect(cellCss).not.toContain("cursor:pointer");
    }

    const noop = () => {};
    const cellLookup = {
      refRowIdsByTable: new Map(),
      refFileByTable: new Map(),
      messageFile: null,
      messageEntries: new Map(),
    };

    const valueHtml = renderToStaticMarkup(
      createElement(TableDataCell, {
        editor,
        tableMeta: undefined,
        column: { name: "hp", kind: "int", optional: false },
        rowId: "potion",
        value: 50,
        expected: { kind: "value", value: 50 },
        activeCell: IDLE_ACTIVE_CELL,
        isSelected: false,
        isHighlighted: false,
        lookup: cellLookup,
        onSelect: noop,
        onStartEdit: noop,
        onChangeDraft: noop,
        onCommitDraft: noop,
        onCommitActiveValue: noop,
        onToggleBool: noop,
        onCancel: noop,
        onKeepExternal: noop,
        onOverwriteConflict: noop,
      }),
    );
    const valueLeaf = valueHtml.match(/<span data-selectable="true" class="([^"]+)">50<\/span>/);
    expect(valueLeaf).not.toBeNull();
    expect(cssRulesForClasses(css, valueLeaf![1]!)).toContain("user-select:text");

    // Empty placeholder "—" stays unselectable.
    const emptyHtml = renderToStaticMarkup(
      createElement(TableDataCell, {
        editor,
        tableMeta: undefined,
        column: { name: "note", kind: "string", optional: true },
        rowId: "potion",
        value: undefined,
        expected: { kind: "absent" },
        activeCell: IDLE_ACTIVE_CELL,
        isSelected: false,
        isHighlighted: false,
        lookup: cellLookup,
        onSelect: noop,
        onStartEdit: noop,
        onChangeDraft: noop,
        onCommitDraft: noop,
        onCommitActiveValue: noop,
        onToggleBool: noop,
        onCancel: noop,
        onKeepExternal: noop,
        onOverwriteConflict: noop,
      }),
    );
    expect(emptyHtml).toContain(">—</span>");
    expect(emptyHtml).not.toContain('data-selectable="true"');

    // List items are selectable, overflow "+1" badge is not.
    const listHtml = renderToStaticMarkup(
      createElement(TableDataCell, {
        editor,
        tableMeta: undefined,
        column: { name: "tags", kind: "list", optional: false, item: { kind: "string" } },
        rowId: "potion",
        value: ["heal", "mana", "buff", "rare"],
        expected: { kind: "value", value: ["heal", "mana", "buff", "rare"] },
        activeCell: IDLE_ACTIVE_CELL,
        isSelected: false,
        isHighlighted: false,
        lookup: cellLookup,
        onSelect: noop,
        onStartEdit: noop,
        onChangeDraft: noop,
        onCommitDraft: noop,
        onCommitActiveValue: noop,
        onToggleBool: noop,
        onCancel: noop,
        onKeepExternal: noop,
        onOverwriteConflict: noop,
      }),
    );
    for (const item of ["heal", "mana", "buff"]) {
      const chip = listHtml.match(
        new RegExp(`<span data-selectable="true" class="([^"]+)">${item}<\\/span>`),
      );
      expect(chip).not.toBeNull();
      expect(cssRulesForClasses(css, chip![1]!)).toContain("user-select:text");
    }
    const overflowChip = listHtml.match(/<span class="([^"]+)">\+1<\/span>/);
    expect(overflowChip).not.toBeNull();
    expect(cssRulesForClasses(css, overflowChip![1]!)).not.toContain("user-select:text");

    // Inline editing error is selectable.
    const errorHtml = renderToStaticMarkup(
      createElement(TableDataCell, {
        editor,
        tableMeta: undefined,
        column: { name: "hp", kind: "int", optional: false },
        rowId: "potion",
        value: 50,
        expected: { kind: "value", value: 50 },
        activeCell: {
          kind: "editing",
          file,
          rowId: "potion",
          column: "hp",
          baseExpected: { kind: "value", value: 50 },
          draftText: "abc",
          error: "Must be an integer",
        },
        isSelected: true,
        isHighlighted: false,
        lookup: cellLookup,
        onSelect: noop,
        onStartEdit: noop,
        onChangeDraft: noop,
        onCommitDraft: noop,
        onCommitActiveValue: noop,
        onToggleBool: noop,
        onCancel: noop,
        onKeepExternal: noop,
        onOverwriteConflict: noop,
      }),
    );
    const errLeaf = errorHtml.match(
      /<div data-selectable="true" class="([^"]+)">Must be an integer<\/div>/,
    );
    expect(errLeaf).not.toBeNull();
    expect(cssRulesForClasses(css, errLeaf![1]!)).toContain("user-select:text");

    // Conflict comparison: placeholders ("(empty)", "(empty string)") and labels are NOT selectable,
    // while real conflict actual and draft values ARE selectable.
    const absentConflictHtml = renderToStaticMarkup(
      createElement(TableDataCell, {
        editor,
        tableMeta: undefined,
        column: { name: "note", kind: "string", optional: true },
        rowId: "potion",
        value: "hi",
        expected: { kind: "value", value: "hi" },
        activeCell: {
          kind: "conflict",
          file,
          rowId: "potion",
          column: "note",
          actual: { kind: "absent" },
          draftText: "",
          message: "conflict",
        },
        isSelected: true,
        isHighlighted: false,
        lookup: cellLookup,
        onSelect: noop,
        onStartEdit: noop,
        onChangeDraft: noop,
        onCommitDraft: noop,
        onCommitActiveValue: noop,
        onToggleBool: noop,
        onCancel: noop,
        onKeepExternal: noop,
        onOverwriteConflict: noop,
      }),
    );
    const absentPopover = absentConflictHtml.slice(absentConflictHtml.indexOf('role="alert"'));
    expect(absentPopover).toContain("(empty)");
    expect(absentPopover).not.toContain('data-selectable="true"');
    const absentDiffMatch = absentPopover.match(
      /<span class="([^"]+)">External value<\/span><span class="([^"]+)">\(empty\)<\/span>/,
    );
    expect(absentDiffMatch).not.toBeNull();
    expect(cssRulesForClasses(css, absentDiffMatch![1]!)).not.toContain("user-select:text");
    expect(cssRulesForClasses(css, absentDiffMatch![2]!)).not.toContain("user-select:text");

    const emptyStringConflictHtml = renderToStaticMarkup(
      createElement(TableDataCell, {
        editor,
        tableMeta: undefined,
        column: { name: "note", kind: "string", optional: true },
        rowId: "potion",
        value: "hi",
        expected: { kind: "value", value: "hi" },
        activeCell: {
          kind: "conflict",
          file,
          rowId: "potion",
          column: "note",
          actual: { kind: "value", value: "" },
          draftText: "",
          message: "conflict",
        },
        isSelected: true,
        isHighlighted: false,
        lookup: cellLookup,
        onSelect: noop,
        onStartEdit: noop,
        onChangeDraft: noop,
        onCommitDraft: noop,
        onCommitActiveValue: noop,
        onToggleBool: noop,
        onCancel: noop,
        onKeepExternal: noop,
        onOverwriteConflict: noop,
      }),
    );
    const emptyPopover = emptyStringConflictHtml.slice(
      emptyStringConflictHtml.indexOf('role="alert"'),
    );
    expect(emptyPopover).toContain("(empty string)");
    expect(emptyPopover).not.toContain('data-selectable="true"');
    const emptyDiffMatch = emptyPopover.match(
      /<span class="([^"]+)">External value<\/span><span class="([^"]+)">\(empty string\)<\/span>/,
    );
    expect(emptyDiffMatch).not.toBeNull();
    expect(cssRulesForClasses(css, emptyDiffMatch![2]!)).not.toContain("user-select:text");

    const realConflictHtml = renderToStaticMarkup(
      createElement(TableDataCell, {
        editor,
        tableMeta: undefined,
        column: { name: "hp", kind: "int", optional: false },
        rowId: "potion",
        value: 50,
        expected: { kind: "value", value: 50 },
        activeCell: {
          kind: "conflict",
          file,
          rowId: "potion",
          column: "hp",
          actual: { kind: "value", value: 99 },
          draftText: "42",
          message: "conflict",
        },
        isSelected: true,
        isHighlighted: false,
        lookup: cellLookup,
        onSelect: noop,
        onStartEdit: noop,
        onChangeDraft: noop,
        onCommitDraft: noop,
        onCommitActiveValue: noop,
        onToggleBool: noop,
        onCancel: noop,
        onKeepExternal: noop,
        onOverwriteConflict: noop,
      }),
    );
    const actualLeaf = realConflictHtml.match(
      /<span data-selectable="true" class="([^"]+)">99<\/span>/,
    );
    expect(actualLeaf).not.toBeNull();
    expect(cssRulesForClasses(css, actualLeaf![1]!)).toContain("user-select:text");
    const draftLeaf = realConflictHtml.match(
      /<span data-selectable="true" class="([^"]+)">42<\/span>/,
    );
    expect(draftLeaf).not.toBeNull();
    expect(cssRulesForClasses(css, draftLeaf![1]!)).toContain("user-select:text");
  });

  test("mounted TableView compensates row transforms for 36px sticky header and aligns keyboard and cross-panel jumps at viewport edges", async () => {
    const { TableView, EditorProvider } = mods;
    const dom = installTableDom(260);
    let root: Root | null = null;
    try {
      const file = "tables/items.csv";
      const tableData: Record<string, Record<string, unknown>> = {};
      for (let i = 0; i < 20; i++) {
        const id = `row_${String(i).padStart(2, "0")}`;
        tableData[id] = { id, hp: (i + 1) * 10 };
      }
      const focusedCell = new Store<{
        readonly current: {
          readonly file: string;
          readonly rowId?: string;
          readonly column?: string;
          readonly seq: number;
        } | null;
      }>({ current: null });
      const editor = {
        connection: new Store({
          documents: new Map(),
          data: new Map([[file, tableData]]),
          assets: [],
        }),
        ui: new Store({ file, selection: [], propertySearch: "" }),
        extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
        contentMeta: new Store({
          tables: [
            {
              name: "items",
              file,
              boundToNameList: false,
              columns: [{ name: "hp", kind: "int", optional: false }],
            },
          ],
          i18n: null,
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
          tablesCoverage: { items: { rows: "complete", columns: {} } },
          unknownReasons: [],
          get: () => ({ coverage: "complete", totalCount: 0, sites: [] }),
          getColumn: () => ({ coverage: "complete", totalCount: 1, sites: [] }),
        }),
        assetNames: () => new Set(),
        assetPathOf: () => null,
      } as unknown as EditorService;

      const container = (
        dom.doc as unknown as { createElement(t: string): MiniNode }
      ).createElement("div");
      (dom.doc.body as MiniNode & { appendChild(c: MiniNode): void }).appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(EditorProvider, { value: editor }, createElement(TableView, { file })),
        );
      });

      const grid = container.querySelector('[role="grid"]')!;
      expect(grid).not.toBeNull();
      const rows = grid.querySelectorAll('[role="row"][aria-rowindex]');
      expect(rows.length).toBeGreaterThanOrEqual(10);
      // Production row transform compensates for scrollMargin = 36: row 0 starts at translateY(0px).
      expect(rows[0]!.style.transform).toBe("translateY(0px)");
      expect(rows[9]!.style.transform).toBe("translateY(234px)");

      // Click row_08 hp cell, then ArrowDown to row_09 (real scroller offsets [270, 296] > 260px viewport).
      const cell8 = grid.querySelector('[data-row-id="row_08"][data-col="hp"]')!;
      await act(async () => {
        cell8.click();
      });
      await act(async () => {
        grid.dispatchEvent({
          type: "keydown",
          key: "ArrowDown",
          shiftKey: false,
          altKey: false,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
        await dom.flushRaf();
      });
      expect(grid.scrollTop).toBe(36);

      // Scroll down to 100 and ArrowUp from row_04 to row_03 (real offsets [114, 140]): clears 36px header.
      grid.scrollTop = 100;
      const cell4 = grid.querySelector('[data-row-id="row_04"][data-col="hp"]')!;
      await act(async () => {
        cell4.click();
        await dom.flushRaf();
      });
      await act(async () => {
        grid.dispatchEvent({
          type: "keydown",
          key: "ArrowUp",
          shiftKey: false,
          altKey: false,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
        await dom.flushRaf();
      });
      expect(grid.scrollTop).toBe(78);

      // Cross-panel focus jump to row_12 centers inside [36, 260].
      await act(async () => {
        focusedCell.set({ current: { file, rowId: "row_12", column: "hp", seq: 1 } });
        await dom.flushRaf();
      });
      const row12Top = 36 + 12 * 26;
      const viewportTop = row12Top - grid.scrollTop;
      expect(viewportTop).toBeGreaterThanOrEqual(36);
      expect(viewportTop + 26).toBeLessThanOrEqual(260);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test("mounted TableView supports type-to-edit, Shift range selection, atomic TSV paste, 3-state sort, Mod+D duplicate, and error tooltips", async () => {
    const { TableView, EditorProvider } = mods;
    const dom = installTableDom(260);
    let root: Root | null = null;
    try {
      const file = "tables/items.csv";
      const connectionRunCalls: { readonly name: string; readonly input: unknown }[] = [];
      const sendAllCalls: { readonly label: string; readonly commands: readonly unknown[] }[] = [];
      const dataStore = new Store({
        documents: new Map(),
        data: new Map<string, Record<string, unknown>>([
          [
            file,
            {
              potion: { id: "potion", $row: 0, hp: 50, tier: "common" },
              elixir: { id: "elixir", $row: 1, hp: 20, tier: "mythic" },
              tonic: { id: "tonic", $row: 2, hp: 90, tier: "rare" },
            },
          ],
        ]),
        assets: [],
      });
      Object.assign(dataStore, {
        run: async (name: string, input: Record<string, unknown>) => {
          connectionRunCalls.push({ name, input });
          if (name === "table.row.insert") {
            const cur = new Map(dataStore.state.data);
            const table = { ...(cur.get(file) as Record<string, unknown>) };
            const newId = String(input.id);
            const values = (input.values as Record<string, unknown> | undefined) ?? {};
            table[newId] = { ...values, id: newId, $row: 0.5 };
            cur.set(file, table);
            dataStore.set({ data: cur });
          }
          return {};
        },
      });
      const editor = {
        connection: dataStore,
        ui: new Store({ file, selection: [], propertySearch: "" }),
        extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
        contentMeta: new Store({
          tables: [
            {
              name: "items",
              file,
              boundToNameList: false,
              columns: [
                { name: "hp", kind: "int", optional: false },
                { name: "tier", kind: "enum", optional: false, enumValues: ["common", "rare"] },
              ],
            },
          ],
          i18n: null,
        }),
        codeRefSnapshot: new Store({ current: null }),
        focusedCell: new Store({ current: null }),
        view: new Store({ current: null }),
        registerLocalDraftGuard: () => () => {},
        notifyLocalDraftChanged: () => {},
        sendAll: async (label: string, commands: readonly unknown[]) => {
          sendAllCalls.push({ label, commands });
          return true;
        },
        getContentReferences: () => ({
          status: "complete",
          coverage: "complete",
          messagesCoverage: "complete",
          tablesCoverage: { items: { rows: "complete", columns: {} } },
          unknownReasons: [],
          get: () => ({ coverage: "complete", totalCount: 0, sites: [] }),
          getColumn: () => ({ coverage: "complete", totalCount: 1, sites: [] }),
        }),
        assetNames: () => new Set(),
        assetPathOf: () => null,
      } as unknown as EditorService;

      const container = (
        dom.doc as unknown as { createElement(t: string): MiniNode }
      ).createElement("div");
      (dom.doc.body as MiniNode & { appendChild(c: MiniNode): void }).appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(EditorProvider, { value: editor }, createElement(TableView, { file })),
        );
      });

      const grid = container.querySelector('[role="grid"]')!;

      // 1. Resting validation error tooltip on invalid enum cell ("mythic").
      const invalidTierCell = grid.querySelector('[data-row-id="elixir"][data-col="tier"]')!;
      expect(invalidTierCell.getAttribute("title")).toContain("mythic");
      expect(invalidTierCell.getAttribute("aria-invalid")).toBe("true");

      // 2. 3-state column sort: click "hp" header -> asc -> desc -> none.
      const hpHeader = grid
        .querySelectorAll('[role="columnheader"]')
        .find((el) => el.textContent.includes("hp"))!;
      const rowOrder = () =>
        grid
          .querySelectorAll('[role="row"][aria-rowindex]')
          .map((rowEl) => rowEl.querySelector('[data-col="id"]')?.getAttribute("data-row-id"));
      expect(rowOrder()).toEqual(["potion", "elixir", "tonic"]);

      await act(async () => {
        hpHeader.click();
      });
      expect(hpHeader.getAttribute("aria-sort")).toBe("ascending");
      expect(rowOrder()).toEqual(["elixir", "potion", "tonic"]);

      await act(async () => {
        hpHeader.click();
      });
      expect(hpHeader.getAttribute("aria-sort")).toBe("descending");
      expect(rowOrder()).toEqual(["tonic", "potion", "elixir"]);

      await act(async () => {
        hpHeader.click();
      });
      expect(hpHeader.getAttribute("aria-sort")).toBe("none");
      expect(rowOrder()).toEqual(["potion", "elixir", "tonic"]);

      // 3. Shift+Click & Shift+Arrow rectangular selection + TSV Copy + atomic Paste.
      const potionHp = grid.querySelector('[data-row-id="potion"][data-col="hp"]')!;
      await act(async () => {
        potionHp.click();
      });
      await act(async () => {
        grid.dispatchEvent({
          type: "keydown",
          key: "ArrowDown",
          shiftKey: true,
          altKey: false,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      const copiedData: Record<string, string> = {};
      await act(async () => {
        grid.dispatchEvent({
          type: "copy",
          bubbles: true,
          cancelable: true,
          clipboardData: {
            setData: (mime: string, val: string) => {
              copiedData[mime] = val;
            },
          },
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(copiedData["text/plain"]).toBe("50\n20");

      // Invalid TSV paste surfaces error alert without calling sendAll.
      await act(async () => {
        grid.dispatchEvent({
          type: "paste",
          bubbles: true,
          cancelable: true,
          clipboardData: { getData: () => "75\nnot_an_int" },
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(sendAllCalls).toHaveLength(0);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("elixir");

      // Valid multi-cell TSV paste calls sendAll once as an atomic step.
      await act(async () => {
        grid.dispatchEvent({
          type: "paste",
          bubbles: true,
          cancelable: true,
          clipboardData: { getData: () => "75\n35" },
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(sendAllCalls).toHaveLength(1);
      expect(sendAllCalls[0]!.label).toBe("table.paste");
      expect(sendAllCalls[0]!.commands).toHaveLength(2);

      // 4. Mod+D Duplicate Row allocates clean unique ID (`potion_copy`).
      await act(async () => {
        potionHp.click();
      });
      await act(async () => {
        grid.dispatchEvent({
          type: "keydown",
          key: "d",
          shiftKey: false,
          altKey: false,
          metaKey: true,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(connectionRunCalls).toHaveLength(1);
      expect(connectionRunCalls[0]!.name).toBe("table.row.insert");
      expect(connectionRunCalls[0]!.input).toMatchObject({
        file,
        id: "potion_copy",
        after: "potion",
        values: { hp: 50, tier: "common" },
      });

      // 5. Type-to-edit on focused idle cell enters edit mode seeded with typed character
      //    (and Mod+C / Mod+V / Mod+D chords did not trigger type-to-edit).
      await act(async () => {
        grid.querySelector('[data-row-id="potion"][data-col="hp"]')!.click();
      });
      await act(async () => {
        grid.dispatchEvent({
          type: "keydown",
          key: "9",
          shiftKey: false,
          altKey: false,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      // The frames in which the focus was still on its way to the copied row: the cell that is typed in keeps it.
      await act(async () => {
        await dom.flushRaf();
      });
      const input = grid.querySelector('input[aria-label="potion.hp"]') as
        (MiniNode & { value?: string }) | null;
      expect(input).not.toBeNull();
      expect((input as unknown as { value?: string }).value ?? input!.getAttribute("value")).toBe(
        "9",
      );
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test("mounted TableView suppresses stray header sort after resize drag and ignores grid shortcuts on buttons", async () => {
    const { TableView, EditorProvider } = mods;
    const dom = installTableDom(260);
    const winTarget = new EventTarget();
    Object.assign(globalThis.window, {
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    });
    let root: Root | null = null;
    try {
      const file = "tables/items.csv";
      const dataStore = new Store({
        documents: new Map(),
        data: new Map<string, Record<string, unknown>>([
          [
            file,
            {
              potion: { id: "potion", $row: 0, hp: 50 },
              elixir: { id: "elixir", $row: 1, hp: 20 },
            },
          ],
        ]),
        assets: [],
      });
      const editor = {
        connection: dataStore,
        ui: new Store({ file, selection: [], propertySearch: "" }),
        extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
        contentMeta: new Store({
          tables: [
            {
              name: "items",
              file,
              boundToNameList: false,
              columns: [{ name: "hp", kind: "int", optional: false }],
            },
          ],
          i18n: null,
        }),
        codeRefSnapshot: new Store({ current: null }),
        focusedCell: new Store({ current: null }),
        view: new Store({ current: null }),
        registerLocalDraftGuard: () => () => {},
        notifyLocalDraftChanged: () => {},
        getContentReferences: () => ({
          status: "complete",
          coverage: "complete",
          messagesCoverage: "complete",
          tablesCoverage: { items: { rows: "complete", columns: {} } },
          unknownReasons: [],
          get: () => ({ coverage: "complete", totalCount: 0, sites: [] }),
          getColumn: () => ({ coverage: "complete", totalCount: 1, sites: [] }),
        }),
        assetNames: () => new Set(),
        assetPathOf: () => null,
      } as unknown as EditorService;

      const container = (
        dom.doc as unknown as { createElement(t: string): MiniNode }
      ).createElement("div");
      (dom.doc.body as MiniNode & { appendChild(c: MiniNode): void }).appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(EditorProvider, { value: editor }, createElement(TableView, { file })),
        );
      });

      const grid = container.querySelector('[role="grid"]')!;
      const hpHeader = grid
        .querySelectorAll('[role="columnheader"]')
        .find((el) => el.textContent.includes("hp"))!;
      const hpHandle = hpHeader.querySelector('[role="separator"]')!;

      // Drag resize handle leftward (pointerup occurs over header): must not sort.
      await act(async () => {
        hpHandle.dispatchEvent({
          type: "pointerdown",
          pointerId: 11,
          button: 0,
          clientX: 220,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      await act(async () => {
        window.dispatchEvent(
          Object.assign(new Event("pointermove"), { pointerId: 11, clientX: 160 }),
        );
      });
      await act(async () => {
        window.dispatchEvent(
          Object.assign(new Event("pointerup"), { pointerId: 11, clientX: 160 }),
        );
        hpHeader.click();
      });
      expect(hpHeader.getAttribute("aria-sort")).toBe("none");

      // Normal click after drag cleanup sorts normally.
      await act(async () => {
        await dom.flushRaf();
        hpHeader.click();
      });
      expect(hpHeader.getAttribute("aria-sort")).toBe("ascending");

      // Select a data cell, then focus a row button inside the grid: Enter/typing must not edit cell.
      const potionHp = grid.querySelector('[data-row-id="potion"][data-col="hp"]')!;
      await act(async () => {
        potionHp.click();
      });
      const deleteBtn = grid
        .querySelectorAll("button")
        .find((b) => b.getAttribute("aria-label") === "Delete row")!;
      await act(async () => {
        deleteBtn.dispatchEvent({
          type: "keydown",
          key: "Enter",
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
        deleteBtn.dispatchEvent({
          type: "keydown",
          key: "9",
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(grid.querySelector("input")).toBeNull();
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test("mounted TableView auto-fits narrow-table long id, resizes id, renders enum Select & field-scoped errors in New Row, supports overridable Delete, and displays visible cell error popovers", async () => {
    const dom = installTableDom(260);
    const HtmlEl = globalThis.HTMLElement as { prototype: object };
    const prevValueDesc = Object.getOwnPropertyDescriptor(HtmlEl.prototype, "value");
    const prevInputCtor = Object.getOwnPropertyDescriptor(globalThis, "HTMLInputElement");
    const origCreateElement = document.createElement.bind(document);
    const inputValues = new WeakMap<object, string>();
    Object.defineProperty(HtmlEl.prototype, "value", {
      configurable: true,
      get() {
        return inputValues.get(this) ?? "";
      },
      set(next: string) {
        inputValues.set(this, String(next));
      },
    });
    Object.defineProperty(globalThis, "HTMLInputElement", {
      configurable: true,
      writable: true,
      value: HtmlEl,
    });
    document.createElement = ((tag: string) => {
      const el = origCreateElement(tag) as unknown as { type: string };
      if (tag.toLowerCase() === "input" && !el.type) el.type = "text";
      return el as unknown as HTMLElement;
    }) as typeof document.createElement;
    const winTarget = new EventTarget();
    Object.assign(globalThis.window, {
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    });
    let root: Root | null = null;
    try {
      const { TableView, EditorProvider } = mods;
      const file = "tables/constants.csv";
      const calls: { readonly name: string; readonly input: unknown }[] = [];
      let rejectInsert = true;
      const dataStore = new Store({
        documents: new Map(),
        data: new Map<string, Record<string, unknown>>([
          [
            file,
            {
              low_hp_hurt_shrink: {
                id: "low_hp_hurt_shrink",
                $row: 0,
                hp: 5,
                rarity: "mythic",
                icon: "",
              },
              used_row: { id: "used_row", $row: 1, hp: 10, rarity: "rare", icon: "a.png" },
            },
          ],
        ]),
        assets: [],
      });
      Object.assign(dataStore, {
        run: async (name: string, input: unknown) => {
          calls.push({ name, input });
          if (name === "table.row.insert" && rejectInsert) {
            throw new Error(
              'table.row.insert: [scene] tables/constants.csv#qa.icon: [table "constants", row 2] (icon): Required icon path',
            );
          }
          return {};
        },
      });
      const editor = {
        connection: dataStore,
        ui: new Store({ file, selection: [], propertySearch: "" }),
        extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
        contentMeta: new Store({
          tables: [
            {
              name: "constants",
              file,
              boundToNameList: false,
              columns: [
                { name: "hp", kind: "int", min: 0, optional: false },
                { name: "rarity", kind: "enum", optional: false, enumValues: ["common", "rare"] },
                { name: "icon", kind: "string", optional: false },
              ],
            },
          ],
          i18n: null,
        }),
        codeRefSnapshot: new Store({ current: null }),
        focusedCell: new Store({ current: null }),
        view: new Store({ current: null }),
        registerLocalDraftGuard: () => () => {},
        notifyLocalDraftChanged: () => {},
        getContentReferences: () => ({
          status: "unknown-code",
          coverage: "unknown-code",
          messagesCoverage: "complete",
          tablesCoverage: { constants: { rows: "unknown-code", columns: {} } },
          unknownReasons: ["src/main.ts: dynamic key"],
          get: (target: { readonly kind: string; readonly key?: string }) =>
            target.key === "used_row"
              ? {
                  coverage: "complete",
                  confirmedCode: 1,
                  possibleCode: 0,
                  totalCount: 1,
                  sites: [],
                }
              : {
                  coverage: "unknown-code",
                  confirmedCode: 0,
                  possibleCode: 0,
                  totalCount: 0,
                  sites: [],
                  unknownReasons: ["src/main.ts: dynamic key"],
                },
          getColumn: () => ({ coverage: "complete", totalCount: 0, sites: [] }),
        }),
        assetNames: () => new Set(),
        assetPathOf: () => null,
      } as unknown as EditorService;

      const container = (
        dom.doc as unknown as { createElement(t: string): MiniDomNode }
      ).createElement("div");
      (dom.doc.body as MiniDomNode & { appendChild(c: MiniDomNode): void }).appendChild(container);
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(
          createElement(EditorProvider, { value: editor }, createElement(TableView, { file })),
        );
      });

      const grid = container.querySelector('[role="grid"]')!;
      // 1. Auto-fit widens narrow-table `id` column past default 156px for `low_hp_hurt_shrink`
      const idHeader = grid
        .querySelectorAll('[role="columnheader"]')
        .find((el) => el.textContent.includes("id"))!;
      const initialIdWidth = Number.parseFloat(String(idHeader.style.width));
      expect(initialIdWidth).toBeGreaterThan(156);

      // Dragging the `id` column resize handle updates `id` width
      const idResizeHandle = idHeader.querySelector('[data-resize-handle="id"]')!;
      await act(async () => {
        idResizeHandle.dispatchEvent({
          type: "pointerdown",
          pointerId: 3,
          button: 0,
          clientX: 200,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      await act(async () => {
        window.dispatchEvent(
          Object.assign(new Event("pointermove"), { pointerId: 3, clientX: 240 }),
        );
      });
      await act(async () => {
        window.dispatchEvent(Object.assign(new Event("pointerup"), { pointerId: 3, clientX: 240 }));
      });
      expect(Number.parseFloat(String(idHeader.style.width))).toBe(initialIdWidth + 40);

      // 2. Hard-blocked row Delete has DOM disabled=true; unknown-code row Delete opens "Delete anyway"
      const usedIdCell = grid.querySelector('[data-row-id="used_row"][data-col="id"]')!;
      const usedBtns = usedIdCell.querySelectorAll("button");
      const usedRowDelete = usedBtns[usedBtns.length - 1]!;
      expect(usedRowDelete.disabled || usedRowDelete.hasAttribute("disabled")).toBe(true);

      const orphanIdCell = grid.querySelector('[data-row-id="low_hp_hurt_shrink"][data-col="id"]')!;
      const orphanBtns = orphanIdCell.querySelectorAll("button");
      const orphanRowDelete = orphanBtns[orphanBtns.length - 1]!;
      expect(orphanRowDelete.disabled || orphanRowDelete.hasAttribute("disabled")).toBe(false);
      await act(async () => {
        orphanRowDelete.click();
      });
      const deleteAnywayBtn = (dom.doc.body as MiniDomNode)
        .querySelectorAll("button")
        .find((b) => b.textContent === "Delete anyway")!;
      expect(deleteAnywayBtn).toBeDefined();
      await act(async () => {
        deleteAnywayBtn.click();
      });
      expect(calls).toContainEqual({
        name: "table.row.delete",
        input: { file, id: "low_hp_hurt_shrink", allowIncompleteCoverage: true },
      });

      // 3. Focusing an invalid resting cell reveals visible [data-cell-error]
      const badRarityCell = grid.querySelector(
        '[data-row-id="low_hp_hurt_shrink"][data-col="rarity"]',
      )!;
      await act(async () => {
        badRarityCell.click();
      });
      expect(badRarityCell.querySelector("[data-cell-error]")?.textContent).toContain("mythic");

      // 4. New Row renders enum Select and formats/highlights offending field (`icon`, not `id`)
      const newRowBtn = container
        .querySelectorAll("button")
        .find((b) => b.textContent.includes("New Row"))!;
      await act(async () => {
        newRowBtn.click();
      });
      const body = dom.doc.body as MiniDomNode;
      expect(body.querySelectorAll('[role="combobox"]').length).toBeGreaterThanOrEqual(1);
      const idInput = body.querySelector('input[aria-label="New row primary key ID"]')!;
      const iconInput = body.querySelector('input[aria-label="icon"]')!;
      expect(idInput).not.toBeNull();
      expect(iconInput).not.toBeNull();

      // Submit while rejectInsert is true -> error highlights `icon` only and strips `[scene]`
      const addRowBtn = body.querySelectorAll("button").find((b) => b.textContent === "Create")!;
      // Fill required id using the HTMLElement.prototype value setter so React tracks the input change
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HtmlEl.prototype, "value")?.set;
        setter?.call(idInput, "qa");
        idInput.dispatchEvent({ type: "input", bubbles: true, cancelable: true });
        idInput.dispatchEvent({ type: "change", bubbles: true, cancelable: true });
      });
      await act(async () => {
        addRowBtn.click();
      });
      const dialogEl = body.querySelector('[role="dialog"]')!;
      const errBanner = dialogEl.querySelector('[role="alert"]');
      expect(errBanner?.textContent).toContain("icon: Required icon path");
      expect(errBanner?.textContent).not.toContain("[scene]");
      expect(iconInput.getAttribute("aria-invalid")).toBe("true");
      expect(idInput.getAttribute("aria-invalid")).not.toBe("true");
      rejectInsert = false;
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      document.createElement = origCreateElement;
      if (prevValueDesc) Object.defineProperty(HtmlEl.prototype, "value", prevValueDesc);
      else Reflect.deleteProperty(HtmlEl.prototype, "value");
      if (prevInputCtor) Object.defineProperty(globalThis, "HTMLInputElement", prevInputCtor);
      else Reflect.deleteProperty(globalThis, "HTMLInputElement");
      dom.cleanup();
    }
  });
});
