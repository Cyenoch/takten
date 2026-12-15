import type { UnknownCodeReason } from "@takten/tools-host/lsp";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import type * as AssetsDetailsModule from "../plugins/assets/details";
import { Store } from "./store";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../ui/testBundle";
import {
  cssRulesForClasses,
  installTestDom,
  loadTestCreateRoot,
  type MiniDomNode,
} from "../ui/testDomHarness";
import type * as PopoverUiModule from "../ui";
import type * as CodeIntelModule from "./codeIntel";
import type * as CodeUsagesModule from "./codeUsages";
import type * as CoveragePopoverModule from "./coveragePopover";
import type * as HooksModule from "./hooks";
import type * as AssetsMessagesModule from "./messages/assets";

interface CompiledMods {
  readonly coverage: typeof CoveragePopoverModule;
  readonly usages: typeof CodeUsagesModule;
  readonly details: typeof AssetsDetailsModule;
  readonly hooks: typeof HooksModule;
  readonly codeIntel: typeof CodeIntelModule;
  readonly assetsMessages: typeof AssetsMessagesModule;
  readonly ui: typeof PopoverUiModule;
  readonly css: string;
}

let mods: CompiledMods;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  const clientDir = import.meta.dir;
  const uiDir = join(clientDir, "..", "ui");
  const detailsPath = join(clientDir, "..", "plugins", "assets", "details.tsx");
  const { mods: imported, css } = await compileEditorTestModule<Omit<CompiledMods, "css">>({
    resolveFrom: clientDir,
    code: `
export * as coverage from ${JSON.stringify(join(clientDir, "coveragePopover.tsx"))};
export * as usages from ${JSON.stringify(join(clientDir, "codeUsages.tsx"))};
export * as details from ${JSON.stringify(detailsPath)};
export * as hooks from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export * as codeIntel from ${JSON.stringify(join(clientDir, "codeIntel.ts"))};
export * as assetsMessages from ${JSON.stringify(join(clientDir, "messages", "assets.ts"))};
export * as ui from ${JSON.stringify(join(uiDir, "index.ts"))};
`,
  });
  mods = { ...imported, css };
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

function makeReasons(count: number, files = ["src/a.ts", "src/b.ts"]): UnknownCodeReason[] {
  return Array.from({ length: count }, (_, idx) => {
    const file = files[idx % files.length]!;
    return {
      scope: "table-rows" as const,
      table: "weapons",
      kind: "unclosed-expression" as const,
      file,
      message: `Dynamic lookup #${idx + 1}`,
      location: { file, line: idx + 10, column: 4 },
    };
  });
}

function findTextContent(node: MiniDomNode): string {
  return node.textContent;
}

function makeStubEditor(reasons: readonly UnknownCodeReason[]) {
  const refsState = {
    status: "unknown-code" as const,
    revision: 1,
    epoch: 1,
    messagesCoverage: "unknown-code" as const,
    tablesCoverage: { weapons: { rows: "unknown-code" as const, columns: "complete" as const } },
    unknownReasons: reasons,
    snapshot: null,
    byTarget: new Map(),
    get: () => ({
      target: { kind: "table" as const, table: "weapons", key: "fork" },
      confirmedCode: 0,
      possibleCode: 1,
      dataRefs: [],
      sceneRefs: [],
      totalCount: 1,
      coverage: "unknown-code" as const,
      unknownReasons: [],
      codeSites: [
        {
          file: "src/main.ts",
          line: 12,
          column: 3,
          preview: "tables.get(weapons, id)",
          confidence: "possible" as const,
        },
      ],
    }),
    getColumn: () => ({
      table: "weapons",
      column: "damage",
      confirmedCode: 0,
      possibleCode: 0,
      totalCount: 0,
      coverage: "unknown-code" as const,
      unknownReasons: [],
      codeSites: [],
    }),
  };
  return {
    project: {
      name: "test",
      root: "/tmp/test",
      assetsFolder: "assets/",
      startScene: "scenes/main.scene",
      registry: { names: {} },
      commands: new Set(),
      dataKinds: [],
      generatedFiles: [],
    },
    document: { kind: "none" as const },
    codeRefSnapshot: new Store({ current: null }),
    contentMeta: new Store({ tables: [], i18n: null }),
    getContentReferences: () => refsState,
    contentReferences: new Store(refsState),
    connection: new Store({
      documents: new Map(),
      data: new Map(),
      status: { unsaved: [] },
    }),
    kindOf: () => undefined,
    assetPathOf: () => null,
    assetUrl: (p: string) => p,
    canOpen: () => false,
    attempt: <T,>(p: Promise<T>) => p,
    report: () => {},
    service: {
      post: async (path: string) => {
        if (path === "/_editor/assetUses") return { places: [], lines: [] };
        if (path === "/_editor/assetSize") return 128;
        return {};
      },
      get: async () => ({}),
    },
  };
}

function installInputValueDescriptor(): () => void {
  const HtmlEl = globalThis.HTMLElement as { prototype: object };
  const prevValueDesc = Object.getOwnPropertyDescriptor(HtmlEl.prototype, "value");
  const prevInputCtor = Object.getOwnPropertyDescriptor(globalThis, "HTMLInputElement");
  const origCreateElement = document.createElement.bind(document);
  const values = new WeakMap<object, string>();
  Object.defineProperty(HtmlEl.prototype, "value", {
    configurable: true,
    get() {
      return values.get(this) ?? "";
    },
    set(next: string) {
      values.set(this, String(next));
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
  return () => {
    document.createElement = origCreateElement;
    if (prevValueDesc) Object.defineProperty(HtmlEl.prototype, "value", prevValueDesc);
    else Reflect.deleteProperty(HtmlEl.prototype, "value");
    if (prevInputCtor) Object.defineProperty(globalThis, "HTMLInputElement", prevInputCtor);
    else Reflect.deleteProperty(globalThis, "HTMLInputElement");
  };
}

describe("CoveragePopover, CodeUsagesContent, and quiet managed-file Details", () => {
  let cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) fn();
  });

  test("dedupes, groups by file, filters, and caps at 100 items", () => {
    const {
      dedupeCoverageReasons,
      filterCoverageReasons,
      capAndGroupCoverageReasons,
      COVERAGE_POPOVER_MAX_ITEMS,
    } = mods.coverage;

    const duped = [
      ...makeReasons(3, ["src/a.ts"]),
      ...makeReasons(3, ["src/a.ts"]),
      ...makeReasons(2, ["src/b.ts"]),
    ];
    const deduped = dedupeCoverageReasons(duped);
    expect(deduped).toHaveLength(5);

    const filtered = filterCoverageReasons(deduped, "src/b.ts");
    expect(filtered).toHaveLength(2);
    expect(filtered.every((r) => r.file === "src/b.ts")).toBe(true);

    const many = makeReasons(135, ["src/alpha.ts", "src/beta.ts"]);
    const capped = capAndGroupCoverageReasons(many);
    expect(capped.displayedCount).toBe(COVERAGE_POPOVER_MAX_ITEMS);
    expect(capped.remainder).toBe(35);
    expect(capped.groups.map(([f]) => f)).toEqual(["src/alpha.ts", "src/beta.ts"]);
  });

  test("renders filter (>12), 100-item cap, sticky headers, and jumps to file:line via openCodeLocation", async () => {
    const dom = installTestDom({
      clientWidth: () => 800,
      clientHeight: () => 600,
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 440,
        bottom: 320,
        width: 440,
        height: 320,
      }),
    });
    cleanups.push(dom.cleanup);
    cleanups.push(installInputValueDescriptor());

    const jumped: Array<{ file: string; line?: number; column?: number }> = [];
    const unregister = mods.codeIntel.registerInternalCodeOpener((loc) => {
      jumped.push(loc);
    });
    cleanups.push(unregister);

    const reasons120 = makeReasons(120, ["src/first.ts", "src/second.ts"]);
    const editor = makeStubEditor(reasons120);
    const { EditorProvider } = mods.hooks;
    const { PopupRoot, TooltipProvider } = mods.ui;
    const { CoveragePopover } = mods.coverage;

    const host = document.createElement("div") as unknown as MiniDomNode;
    document.body.appendChild(host as unknown as Node);
    const root: Root = createRoot(host as unknown as Element);
    cleanups.push(() => act(() => root.unmount()));

    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(
            PopupRoot,
            { value: document.body },
            createElement(
              EditorProvider,
              { value: editor as never },
              createElement(CoveragePopover, {
                coverage: "unknown-code",
                reasons: reasons120,
                label: "Table code coverage",
              }),
            ),
          ),
        ),
      );
    });

    const trigger = host.querySelector("button")!;
    expect(trigger).not.toBeNull();
    expect(findTextContent(trigger)).toContain("? Unanalyzed code · 120");

    // Click to open popover
    await act(async () => {
      trigger.click();
    });

    const popup = (document.body as unknown as MiniDomNode)
      .querySelectorAll("[aria-label]")
      .find((el) => el.getAttribute("aria-label") === "Table code coverage") as MiniDomNode;
    expect(popup).not.toBeNull();
    expect(findTextContent(popup)).toContain("120 sites · 2 files");
    expect(findTextContent(popup)).toContain("+20 more — filter to narrow");

    // Search input appears because reasons.length > 12 and filtering narrows rows
    const searchInput = popup
      .querySelectorAll("input")
      .find((el) => el.getAttribute("aria-label") === "Filter unanalyzed sites")!;
    expect(searchInput).toBeDefined();
    const setInputValue = (val: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        globalThis.HTMLElement.prototype,
        "value",
      )?.set;
      setter?.call(searchInput, val);
      searchInput.dispatchEvent({ type: "input", bubbles: true, cancelable: true });
      searchInput.dispatchEvent({ type: "change", bubbles: true, cancelable: true });
    };
    await act(async () => {
      setInputValue("Dynamic lookup #120");
    });
    const filteredRows = popup.querySelectorAll("section button");
    expect(filteredRows).toHaveLength(1);
    expect(findTextContent(filteredRows[0]!)).toContain("Dynamic lookup #120");

    // Clear filter and click first item row inside first section
    await act(async () => {
      setInputValue("");
    });

    // Verify sticky header styles + scroll-margin-top on rows
    const stickyHeaders = popup.querySelectorAll('[data-sticky-header="true"]');
    expect(stickyHeaders).toHaveLength(2);
    const stickyCss = cssRulesForClasses(mods.css, stickyHeaders[0]!.className);
    expect(stickyCss).toContain("position:sticky");
    expect(stickyCss).toContain("top:0");
    expect(stickyCss).toContain("background-color:");

    // Click first item row inside first section
    const rowBtns = popup.querySelectorAll("section button");
    expect(rowBtns).toHaveLength(100);
    const rowCss = cssRulesForClasses(mods.css, rowBtns[0]!.className);
    expect(rowCss).toContain("scroll-margin-top:32px");

    await act(async () => {
      rowBtns[0]!.click();
    });
    expect(jumped).toEqual([{ file: "src/first.ts", line: 10, column: 4 }]);
  });

  test("omits search input when reasons <= 12", async () => {
    const dom = installTestDom();
    cleanups.push(dom.cleanup);
    cleanups.push(installInputValueDescriptor());

    const reasons = makeReasons(5, ["src/only.ts"]);
    const editor = makeStubEditor(reasons);
    const { EditorProvider } = mods.hooks;
    const { PopupRoot, TooltipProvider } = mods.ui;
    const { CoveragePopover } = mods.coverage;

    const host = document.createElement("div") as unknown as MiniDomNode;
    document.body.appendChild(host as unknown as Node);
    const root: Root = createRoot(host as unknown as Element);
    cleanups.push(() => act(() => root.unmount()));

    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(
            PopupRoot,
            { value: document.body },
            createElement(
              EditorProvider,
              { value: editor as never },
              createElement(CoveragePopover, {
                coverage: "unknown-code",
                reasons,
                label: "Small coverage",
              }),
            ),
          ),
        ),
      );
    });

    await act(async () => {
      host.querySelector("button")!.click();
    });

    const popup = (document.body as unknown as MiniDomNode)
      .querySelectorAll("[aria-label]")
      .find((el) => el.getAttribute("aria-label") === "Small coverage") as MiniDomNode;
    expect(
      popup
        .querySelectorAll("input")
        .find((el) => el.getAttribute("aria-label") === "Filter unanalyzed sites"),
    ).toBeUndefined();
  });

  test("CodeUsagesContent uses consistent English copy and keeps banner compact with 120 reasons", () => {
    const reasons = makeReasons(120, ["src/tables.ts"]);
    const editor = makeStubEditor(reasons);
    const { EditorProvider } = mods.hooks;
    const { PopupRoot, TooltipProvider } = mods.ui;
    const { CodeUsagesContent } = mods.usages;

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          PopupRoot,
          { value: null },
          createElement(
            EditorProvider,
            { value: editor as never },
            createElement(CodeUsagesContent, {
              editor: editor as never,
              title: "Code Usages for weapons (1)",
              onClose: () => {},
              state: {
                status: "ready",
                kind: "target",
                requestId: 1,
                revision: 1,
                label: "fork",
                target: { kind: "table", table: "weapons", key: "fork" },
              },
            }),
          ),
        ),
      ),
    );

    expect(html).toContain("Incomplete reference coverage (Unanalyzed code)");
    expect(html).toContain("? Unanalyzed code · 120");
    expect(html).toContain("Code Usages (1)");
    expect(html).toContain("Possible");
    expect(html).toContain("Open in External Editor");
    expect(html).not.toContain("Dynamic lookup #120");
  });

  test("Details renders quiet muted managed-file row with tooltip and inline jump link without amber warning", async () => {
    const dom = installTestDom();
    cleanups.push(dom.cleanup);
    cleanups.push(installInputValueDescriptor());

    const jumped: Array<{ file: string; line?: number; column?: number }> = [];
    cleanups.push(
      mods.codeIntel.registerInternalCodeOpener((loc) => {
        jumped.push(loc);
      }),
    );

    const editor = makeStubEditor([]);
    const { EditorProvider } = mods.hooks;
    const { PopupRoot, TooltipProvider } = mods.ui;
    const { Details } = mods.details;
    const owner = mods.assetsMessages.formatOwnedFile({
      kind: "tables",
      schemaFile: "src/balance/tables.ts",
    });

    const host = document.createElement("div") as unknown as MiniDomNode;
    document.body.appendChild(host as unknown as Node);
    const root: Root = createRoot(host as unknown as Element);
    cleanups.push(() => act(() => root.unmount()));

    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(
            PopupRoot,
            { value: document.body },
            createElement(
              EditorProvider,
              { value: editor as never },
              createElement(Details, {
                file: "balance/weapons.csv",
                isFolder: false,
                owner,
                renamed: undefined,
                onRename: () => {},
                onDelete: () => {},
              }),
            ),
          ),
        ),
      );
    });

    // No permanent amber warning paragraph
    expect(host.querySelector("p")).toBeNull();
    expect(findTextContent(host)).toContain("Managed by src/balance/tables.ts");
    expect(findTextContent(host)).toContain("Open tables.ts");

    // Disabled rename/delete buttons carry distinct action-prefixed localized labels
    const buttons = host.querySelectorAll("button");
    expect(buttons[0]!.getAttribute("aria-label")).toBe(
      mods.assetsMessages.ownedActionLabel("Rename", owner.reason),
    );
    expect(buttons[1]!.getAttribute("aria-label")).toBe(
      mods.assetsMessages.ownedActionLabel("Delete", owner.reason),
    );
    expect(buttons[0]!.getAttribute("aria-label")).not.toBe(buttons[1]!.getAttribute("aria-label"));

    // Inline jump link calls openCodeLocation with configured schemaFile
    const jumpBtn = buttons.find((b: MiniDomNode) => findTextContent(b) === "Open tables.ts")!;
    expect(jumpBtn).toBeDefined();
    await act(async () => {
      jumpBtn.click();
    });
    expect(jumped).toEqual([{ file: "src/balance/tables.ts" }]);
  });
});
