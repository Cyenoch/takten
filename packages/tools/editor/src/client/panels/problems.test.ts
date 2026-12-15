import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import type { DiskConflict, DiskProblem } from "@takten/session";
import type { SessionClient } from "@takten/session/client";
import type { CodeDiagnostic } from "@takten/tools-host/lsp";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";

import type { TooltipProvider as TooltipProviderType } from "../../ui";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom } from "../../ui/testDomHarness";
import type { CodeBridgeProvider as CodeBridgeProviderType } from "../code/context";
import type { CodeLspBridge } from "../code/lspBridge";
import type { CodeWorkspaceStore as CodeWorkspaceStoreType } from "../code/store";
import type { registerInternalCodeOpener as RegisterInternalCodeOpenerType } from "../codeIntel";
import type { EditorService as EditorServiceType, Problem } from "../editor";
import type { EditorProvider as EditorProviderType } from "../hooks";
import type {
  extractStickyRange as ExtractStickyRangeType,
  filterAndGroupProblems as FilterAndGroupType,
  findActiveStickyIndex as FindActiveStickyIndexType,
  ProblemVirtualRow as ProblemVirtualRowType,
  ProblemRow,
} from "./problems";

let filterAndGroupProblems: typeof FilterAndGroupType;
let findActiveStickyIndex: typeof FindActiveStickyIndexType;
let extractStickyRange: typeof ExtractStickyRangeType;
let ProblemVirtualRow: typeof ProblemVirtualRowType;
let EditorService: typeof EditorServiceType;
let EditorProvider: typeof EditorProviderType;
let CodeBridgeProvider: typeof CodeBridgeProviderType;
let CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
let TooltipProvider: typeof TooltipProviderType;
let registerInternalCodeOpener: typeof RegisterInternalCodeOpenerType;
let createRootFn: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  const domBoot = installTestDom();
  ({ createRoot: createRootFn } = await import("react-dom/client"));
  domBoot.cleanup();

  const panelsDir = import.meta.dir;
  const clientDir = dirname(panelsDir);
  const uiDir = join(dirname(clientDir), "ui");
  ({
    mods: {
      filterAndGroupProblems,
      findActiveStickyIndex,
      extractStickyRange,
      ProblemVirtualRow,
      EditorService,
      EditorProvider,
      CodeBridgeProvider,
      CodeWorkspaceStore,
      TooltipProvider,
      registerInternalCodeOpener,
    },
  } = await compileEditorTestModule<{
    readonly filterAndGroupProblems: typeof FilterAndGroupType;
    readonly findActiveStickyIndex: typeof FindActiveStickyIndexType;
    readonly extractStickyRange: typeof ExtractStickyRangeType;
    readonly ProblemVirtualRow: typeof ProblemVirtualRowType;
    readonly EditorService: typeof EditorServiceType;
    readonly EditorProvider: typeof EditorProviderType;
    readonly CodeBridgeProvider: typeof CodeBridgeProviderType;
    readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
    readonly TooltipProvider: typeof TooltipProviderType;
    readonly registerInternalCodeOpener: typeof RegisterInternalCodeOpenerType;
  }>({
    resolveFrom: panelsDir,
    code: `
export {
  filterAndGroupProblems,
  findActiveStickyIndex,
  extractStickyRange,
  ProblemVirtualRow,
} from ${JSON.stringify(join(panelsDir, "problems.tsx"))};
export { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code", "context.ts"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code", "store.ts"))};
export { registerInternalCodeOpener } from ${JSON.stringify(join(clientDir, "codeIntel.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(uiDir, "index.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

const tsRow = (
  file: string,
  severity: "error" | "warning",
  message: string,
  line = 1,
  code = "TS2307",
): ProblemRow => {
  const diagnostic: CodeDiagnostic = {
    file,
    line,
    column: 1,
    endLine: line,
    endColumn: 1,
    severity,
    message,
    code,
    source: "ts",
  };
  return {
    kind: "ts",
    key: `ts:${file}:${line}:${code}`,
    diagnostic,
  };
};

const contentRow = (
  file: string,
  severity: "error" | "warning",
  message: string,
  path = "/entities/hero/Sprite/texture",
): ProblemRow => {
  const problem: Problem = { file, severity, path, message };
  return {
    kind: "problem",
    key: `problem:${file}:${path}:${message}`,
    problem,
  };
};

const conflictRow = (file: string): ProblemRow => {
  const conflict: DiskConflict = {
    file,
    version: "v1",
    reason: "changed",
    issues: [],
    steps: 1,
    places: [],
    answers: ["editor", "disk"],
  };
  return { kind: "conflict", key: `conflict:${file}`, conflict };
};

const diskRow = (file: string): ProblemRow => {
  const problem: DiskProblem = {
    file,
    reason: "unwritten",
    message: "file is read-only",
  };
  return { kind: "disk", key: `disk:${file}`, problem };
};

describe("ProblemsPanel filtering, source classification, and file grouping", () => {
  const sampleRows: readonly ProblemRow[] = [
    { kind: "lsp-unavailable", key: "lsp:unavailable", reason: "tsgo exited" },
    { kind: "refused", key: "refused:global", file: undefined, message: "atlas overflow" },
    conflictRow("scenes/main.scene"),
    diskRow("data/enemies.csv"),
    tsRow("src/player.ts", "error", "Cannot find module './missing'", 12, "TS2307"),
    tsRow(
      "src/player.ts",
      "warning",
      "'unused' is declared but its value is never read",
      20,
      "TS6133",
    ),
    contentRow("scenes/main.scene", "error", 'expected a texture path, got ""'),
    contentRow("data/enemies.csv", "warning", "unused row in table"),
  ];

  test("groups file-scoped items by file with per-file counts and keeps file-less items standalone", () => {
    const result = filterAndGroupProblems(
      sampleRows,
      { query: "", severity: "all", source: "all" },
      new Set(),
    );

    expect(result.counts).toEqual({ total: 8, error: 5, warning: 3 });
    expect(result.files).toEqual(["scenes/main.scene", "data/enemies.csv", "src/player.ts"]);

    const groups = result.items.filter((item) => item.kind === "group");
    expect(groups).toEqual([
      {
        kind: "group",
        key: "group:scenes/main.scene",
        file: "scenes/main.scene",
        count: 2,
        errorCount: 2,
        warningCount: 0,
        collapsed: false,
      },
      {
        kind: "group",
        key: "group:data/enemies.csv",
        file: "data/enemies.csv",
        count: 2,
        errorCount: 1,
        warningCount: 1,
        collapsed: false,
      },
      {
        kind: "group",
        key: "group:src/player.ts",
        file: "src/player.ts",
        count: 2,
        errorCount: 1,
        warningCount: 1,
        collapsed: false,
      },
    ]);

    // Standalone entries (lsp-unavailable + global refused) appear first without a file group.
    expect(result.items.slice(0, 2).map((item) => item.kind)).toEqual(["entry", "entry"]);
    expect(result.items).toHaveLength(2 + 3 + 6);
  });

  test("collapsing a file hides its child entries while preserving the group header and count", () => {
    const collapsed = new Set(["src/player.ts"]);
    const result = filterAndGroupProblems(
      sampleRows,
      { query: "", severity: "all", source: "all" },
      collapsed,
    );

    expect(result.items.some((item) => item.kind === "entry" && item.row.kind === "ts")).toBe(
      false,
    );
    const playerGroup = result.items.find(
      (item) => item.kind === "group" && item.file === "src/player.ts",
    );
    expect(playerGroup).toMatchObject({ kind: "group", count: 2, collapsed: true });
    expect(result.items).toHaveLength(2 + 3 + 4);
  });

  test("filters by source (content / code / conflict) and severity (error / warning)", () => {
    const contentOnly = filterAndGroupProblems(
      sampleRows,
      { query: "", severity: "all", source: "content" },
      new Set(),
    );
    expect(contentOnly.counts).toEqual({ total: 3, error: 2, warning: 1 });
    expect(
      contentOnly.items.filter((item) => item.kind === "entry").map((item) => item.row.kind),
    ).toEqual(["refused", "problem", "problem"]);

    const codeWarnings = filterAndGroupProblems(
      sampleRows,
      { query: "", severity: "warning", source: "code" },
      new Set(),
    );
    // Counts reflect all code items matching query so error badge remains informative.
    expect(codeWarnings.counts).toEqual({ total: 3, error: 1, warning: 2 });
    expect(codeWarnings.matchedCount).toBe(2);
    expect(
      codeWarnings.items.filter((item) => item.kind === "entry").map((item) => item.row.kind),
    ).toEqual(["lsp-unavailable", "ts"]);

    const conflictsOnly = filterAndGroupProblems(
      sampleRows,
      { query: "", severity: "all", source: "conflict" },
      new Set(),
    );
    expect(
      conflictsOnly.items.filter((item) => item.kind === "entry").map((item) => item.row.kind),
    ).toEqual(["conflict", "disk"]);
  });

  test("filters by search query across file path and error text case-insensitively", () => {
    const byFile = filterAndGroupProblems(
      sampleRows,
      { query: "PLAYER.TS", severity: "all", source: "all" },
      new Set(),
    );
    expect(byFile.files).toEqual(["src/player.ts"]);
    expect(byFile.matchedCount).toBe(2);

    const byCodeNumber = filterAndGroupProblems(
      sampleRows,
      { query: "ts2307", severity: "all", source: "all" },
      new Set(),
    );
    expect(byCodeNumber.matchedCount).toBe(1);
    expect(byCodeNumber.files).toEqual(["src/player.ts"]);
  });

  test("sticky range extractor keeps the active file group header mounted while scrolling mid-group", () => {
    const groupIndices = [2, 12, 24];

    // Before first group header (standalone rows 0..1 visible at top)
    expect(findActiveStickyIndex(groupIndices, 0)).toBe(-1);
    expect(
      extractStickyRange(
        { startIndex: 0, endIndex: 5, overscan: 2, count: 30, lanes: 1 },
        groupIndices,
      ),
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    // Scrolled deep inside group 2 (startIndex 8, overscan 2 -> base starts at 6, missing 2)
    expect(findActiveStickyIndex(groupIndices, 8)).toBe(2);
    expect(
      extractStickyRange(
        { startIndex: 8, endIndex: 11, overscan: 2, count: 30, lanes: 1 },
        groupIndices,
      ),
    ).toEqual([2, 6, 7, 8, 9, 10, 11, 12, 13]);

    // Exactly on next group header 12 -> active sticky switches to 12 without duplicating
    expect(findActiveStickyIndex(groupIndices, 12)).toBe(12);
    expect(
      extractStickyRange(
        { startIndex: 12, endIndex: 18, overscan: 2, count: 30, lanes: 1 },
        groupIndices,
      ),
    ).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  });
});

describe("ProblemsPanel cross-mode jump and standalone CodeBridge safety", () => {
  let root: Root | null = null;
  let cleanupDom: (() => void) | null = null;
  let prevLocalStorage: Storage | undefined;
  let prevSessionStorage: Storage | undefined;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    cleanupDom?.();
    cleanupDom = null;
    if (prevLocalStorage !== undefined) globalThis.localStorage = prevLocalStorage;
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (prevSessionStorage !== undefined) globalThis.sessionStorage = prevSessionStorage;
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  });

  function makeStorage(): Storage {
    const map = new Map<string, string>();
    return {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      getItem: (k) => map.get(k) ?? null,
      key: (i) => [...map.keys()][i] ?? null,
      removeItem: (k) => void map.delete(k),
      setItem: (k, v) => void map.set(k, v),
    };
  }

  function makeMountedFixture() {
    prevLocalStorage = globalThis.localStorage;
    prevSessionStorage = globalThis.sessionStorage;
    globalThis.localStorage = makeStorage();
    globalThis.sessionStorage = makeStorage();
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const registry = new ComponentRegistry();
    const mainDoc = parseDocument(
      JSON.stringify({ entities: { hero: {} } }),
      "scenes/main.scene",
      registry,
    );
    const otherDoc = parseDocument(
      JSON.stringify({ entities: { boss: {} } }),
      "scenes/other.scene",
      registry,
    );
    const documents = new Map([
      ["scenes/main.scene", mainDoc],
      ["scenes/other.scene", otherDoc],
    ]);
    const conn = {
      subscribe: () => () => {},
      state: {
        connection: "open",
        source: "user:test",
        documents,
        startScene: "scenes/main.scene",
        data: new Map(),
        assets: [],
        history: [],
        status: {
          conflicts: [],
          diskProblems: [],
          unsaved: [],
          canUndo: false,
          canRedo: false,
        },
      },
      async run() {},
      async request() {
        return {};
      },
    } as unknown as SessionClient;

    const editor = new EditorService({
      connection: conn,
      project: {
        name: "test",
        startScene: "scenes/main.scene",
        codeHash: "h",
        assetsFolder: "assets/",
        playedByCode: [],
        generatedFiles: [],
        viewSize: { width: 800, height: 600 },
        registry,
        dataKinds: [],
        commands: new Set(),
        animationEvents: [],
        game: {} as never,
      },
      service: {
        get: async () => ({}),
        post: async () => ({}),
      } as unknown as EditorServiceType["service"],
    });
    const host = dom.doc.createElement("div");
    dom.doc.body.appendChild(host);
    root = createRootFn(host as unknown as Element);
    return { dom, host, editor };
  }

  test("clicking visual problem, refused visual file, or conflict entity in code mode switches to visual mode and works without CodeBridgeProvider", async () => {
    const { host, editor } = makeMountedFixture();
    const codeStore = new CodeWorkspaceStore();
    const openedCode: Array<{ file: string; line?: number; column?: number }> = [];
    const unregisterOpener = registerInternalCodeOpener((loc) => {
      openedCode.push(loc);
      codeStore.setMode("code");
    });

    const bridge = {
      store: codeStore,
      handoffCleanManagedTabs: async () => {},
    } as unknown as CodeLspBridge;

    const goToCalls: Array<{ file: string; ids: readonly string[] }> = [];
    const origGoTo = editor.goTo.bind(editor);
    editor.goTo = (file, ids, focus) => {
      goToCalls.push({ file, ids });
      origGoTo(file, ids, focus);
    };
    const openCalls: string[] = [];
    const origOpen = editor.open.bind(editor);
    editor.open = (file, opts) => {
      openCalls.push(file);
      origOpen(file, opts);
    };

    const conflict: DiskConflict = {
      file: "scenes/main.scene",
      version: "v1",
      reason: "changed",
      issues: [],
      steps: 1,
      places: [{ path: ["entities", "hero"], editor: { a: 1 }, disk: { a: 2 } }],
      answers: ["editor", "disk"],
    };

    try {
      // 1. With CodeBridgeProvider in "code" mode: clicking visual problem switches to "visual".
      codeStore.setMode("code");
      await act(async () => {
        root!.render(
          createElement(
            TooltipProvider,
            null,
            createElement(
              EditorProvider,
              { value: editor },
              createElement(
                CodeBridgeProvider,
                { value: bridge },
                createElement(
                  "ul",
                  null,
                  createElement(ProblemVirtualRow, {
                    item: {
                      kind: "entry",
                      key: "problem:1",
                      grouped: false,
                      row: contentRow("scenes/main.scene", "error", "bad texture"),
                    },
                    index: 0,
                    start: 0,
                    isSticky: false,
                    onToggleFile: () => {},
                  }),
                  createElement(ProblemVirtualRow, {
                    item: {
                      kind: "entry",
                      key: "refused:1",
                      grouped: false,
                      row: {
                        kind: "refused",
                        key: "refused:1",
                        file: "scenes/other.scene",
                        message: "bad import",
                      },
                    },
                    index: 1,
                    start: 30,
                    isSticky: false,
                    onToggleFile: () => {},
                  }),
                  createElement(ProblemVirtualRow, {
                    item: {
                      kind: "entry",
                      key: "conflict:1",
                      grouped: false,
                      row: { kind: "conflict", key: "conflict:1", conflict },
                    },
                    index: 2,
                    start: 60,
                    isSticky: false,
                    onToggleFile: () => {},
                  }),
                  createElement(ProblemVirtualRow, {
                    item: {
                      kind: "entry",
                      key: "ts:1",
                      grouped: false,
                      row: tsRow("src/player.ts", "error", "type mismatch", 9, "TS2322"),
                    },
                    index: 3,
                    start: 90,
                    isSticky: false,
                    onToggleFile: () => {},
                  }),
                ),
              ),
            ),
          ),
        );
      });

      const buttons = host.querySelectorAll("button");
      const problemBtn = buttons.find((b) => b.textContent.includes("bad texture"))!;
      const refusedBtn = buttons.find((b) => b.textContent.includes("bad import"))!;
      const conflictEntityBtn = buttons.find((b) => b.textContent.includes("hero"))!;
      const tsBtn = buttons.find((b) => b.textContent.includes("type mismatch"))!;

      // Visual document problem -> switches from code to visual and navigates.
      await act(async () => {
        problemBtn.click();
      });
      expect(codeStore.state.mode).toBe("visual");
      expect(openCalls.at(-1)).toBe("scenes/main.scene");
      expect(goToCalls.at(-1)).toEqual({ file: "scenes/main.scene", ids: ["hero"] });

      // Refused visual file -> switches from code to visual and opens file.
      codeStore.setMode("code");
      await act(async () => {
        refusedBtn.click();
      });
      expect(codeStore.state.mode).toBe("visual");
      expect(openCalls.at(-1)).toBe("scenes/other.scene");

      // Conflict entity target -> switches from code to visual and navigates to entity.
      codeStore.setMode("code");
      await act(async () => {
        conflictEntityBtn.click();
      });
      expect(codeStore.state.mode).toBe("visual");
      expect(goToCalls.at(-1)).toEqual({ file: "scenes/main.scene", ids: ["hero"] });

      // TS diagnostic -> opens code location and enters code mode.
      await act(async () => {
        tsBtn.click();
      });
      expect(codeStore.state.mode).toBe("code");
      expect(openedCode.at(-1)).toMatchObject({ file: "src/player.ts", line: 9 });

      // 2. Standalone without CodeBridgeProvider: mounts and clicks safely without throwing.
      await act(async () => {
        root!.render(
          createElement(
            TooltipProvider,
            null,
            createElement(
              EditorProvider,
              { value: editor },
              createElement(
                "ul",
                null,
                createElement(ProblemVirtualRow, {
                  item: {
                    kind: "entry",
                    key: "problem:standalone",
                    grouped: false,
                    row: contentRow("scenes/main.scene", "error", "standalone error"),
                  },
                  index: 0,
                  start: 0,
                  isSticky: false,
                  onToggleFile: () => {},
                }),
              ),
            ),
          ),
        );
      });
      const standaloneBtn = host.querySelector("button")!;
      await act(async () => {
        standaloneBtn.click();
      });
      expect(openCalls.at(-1)).toBe("scenes/main.scene");
    } finally {
      unregisterOpener();
    }
  });
});
