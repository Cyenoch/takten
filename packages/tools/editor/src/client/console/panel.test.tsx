import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom, loadTestCreateRoot } from "../../ui/testDomHarness";
import type { TooltipProvider as TooltipProviderType } from "../../ui";
import type { registerInternalCodeOpener as RegisterInternalCodeOpenerType } from "../codeIntel";
import type { EditorProvider as EditorProviderType } from "../hooks";
import type { Store as StoreType } from "../store";
import type { ConsoleLog as ConsoleLogType } from "./log";
import type { ConsolePanel as ConsolePanelType } from "./panel";
import type { PlayService as PlayServiceType } from "../play/plugin";

interface CompiledConsoleMods {
  readonly ConsolePanel: typeof ConsolePanelType;
  readonly ConsoleLog: typeof ConsoleLogType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly Store: typeof StoreType;
  readonly registerInternalCodeOpener: typeof RegisterInternalCodeOpenerType;
}

let mods: CompiledConsoleMods;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  const consoleDir = import.meta.dir;
  const clientDir = dirname(consoleDir);
  ({ mods } = await compileEditorTestModule<CompiledConsoleMods>({
    resolveFrom: consoleDir,
    code: `
export { ConsolePanel } from ${JSON.stringify(join(consoleDir, "panel.tsx"))};
export { ConsoleLog } from ${JSON.stringify(join(consoleDir, "log.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(dirname(clientDir), "ui/index.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
export { registerInternalCodeOpener } from ${JSON.stringify(join(clientDir, "codeIntel.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

describe("ConsolePanel stack frame column jump", () => {
  let root: Root | null = null;
  let cleanupDom: (() => void) | null = null;
  let unregisterOpener: (() => void) | null = null;

  afterEach(async () => {
    unregisterOpener?.();
    unregisterOpener = null;
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    cleanupDom?.();
    cleanupDom = null;
  });

  test("displays file:line:column and forwards exact line and column to openCodeLocation on main and expanded frames", async () => {
    const {
      ConsolePanel,
      ConsoleLog,
      EditorProvider,
      TooltipProvider,
      Store,
      registerInternalCodeOpener,
    } = mods;
    const dom = installTestDom({
      clientWidth: () => 640,
      clientHeight: () => 300,
      scrollWidth: () => 640,
      scrollHeight: () => 300,
      offsetHeight: () => 26,
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 640,
        bottom: 300,
        width: 640,
        height: 300,
      }),
    });
    cleanupDom = dom.cleanup;

    const opened: Array<{
      readonly file: string;
      readonly line?: number;
      readonly column?: number;
    }> = [];
    unregisterOpener = registerInternalCodeOpener((loc) => {
      opened.push(loc);
    });

    const editor = {
      connection: new Store({
        connection: "open",
        documents: new Map(),
        data: new Map(),
        assets: [],
        history: [],
        status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
      }),
      ui: new Store({ file: null, selection: [], propertySearch: "" }),
      running: new Store({ resolved: null, before: null }),
      extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
      attempt: (work: Promise<unknown>) => work,
      report: () => {},
      service: {
        post: async (path: string) => {
          if (path === "/_editor/stack") {
            return {
              main: {
                at: "/code/game.js:12:44",
                name: "updateHero",
                file: "src/hero.ts",
                line: 27,
                column: 19,
              },
              frames: [
                {
                  at: "/code/game.js:12:44",
                  name: "updateHero",
                  file: "src/hero.ts",
                  line: 27,
                  column: 19,
                },
                {
                  at: "/code/game.js:40:8",
                  name: "runLoop",
                  file: "src/loop.ts",
                  line: 88,
                  column: 5,
                },
              ],
            };
          }
          return {};
        },
      },
    };

    const consoleLog = new ConsoleLog();
    consoleLog.state.set({
      entries: [
        {
          id: 1,
          place: "play",
          stack: "Error: hit\n    at updateHero (/code/game.js:12:44)",
          count: 1,
          past: false,
          rewound: false,
          record: {
            timestamp: 1_700_000_000_000,
            level: "error",
            category: ["takten", "game"],
            message: ["Hero collision fault"],
            rawMessage: "Hero collision fault",
            properties: {},
          },
        },
      ],
    });

    const play = {
      state: new Store({ run: null, starting: false }),
    } as unknown as PlayServiceType;

    const host = document.createElement("div");
    document.body.appendChild(host);

    await act(async () => {
      root = createRoot(host);
      root.render(
        createElement(
          EditorProvider,
          { value: editor as never },
          createElement(
            TooltipProvider,
            null,
            createElement(ConsolePanel, { log: consoleLog, play }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const buttons = [...host.querySelectorAll("button")];
    const mainFrameBtn = buttons.find((btn) => btn.textContent === "src/hero.ts:27:19");
    expect(mainFrameBtn).toBeDefined();

    await act(async () => {
      mainFrameBtn!.click();
    });
    expect(opened).toEqual([{ file: "src/hero.ts", line: 27, column: 19 }]);

    // Expand entry details and click the secondary stack frame button.
    const expandBtn = host.querySelector(
      'li button[aria-expanded="false"]',
    ) as HTMLButtonElement | null;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
    });

    const secondaryBtn = [...host.querySelectorAll("button")].find(
      (btn) => btn.textContent === "src/loop.ts:88:5",
    );
    expect(secondaryBtn).toBeDefined();

    await act(async () => {
      secondaryBtn!.click();
    });
    expect(opened).toEqual([
      { file: "src/hero.ts", line: 27, column: 19 },
      { file: "src/loop.ts", line: 88, column: 5 },
    ]);
  });

  test("routes Windows absolute frame paths to /_editor/open rather than editor.goTo", async () => {
    const { ConsolePanel, ConsoleLog, EditorProvider, TooltipProvider, Store } = mods;
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const openedInCode: Array<{ file: string; line?: number; column?: number }> = [];
    const openedExternally: Array<unknown> = [];
    const editor = {
      project: { name: "console-winpath-test", assetsFolder: "public/assets/" },
      ui: new Store({ focus: null, file: null }),
      connection: new Store({
        connection: "open",
        documents: new Map(),
        data: new Map(),
        assets: [],
      }),
      problems: new Store({ list: [] }),
      focusedAsset: new Store({ current: null }),
      canOpen: () => true,
      goTo: (file: string, line?: number, column?: number) => {
        openedInCode.push({ file, line, column });
      },
      open: () => {},
      clearRunningNotice: () => {},
      running: new Store({ resolved: null, before: null }),
      extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
      attempt: (work: Promise<unknown>) => work,
      report: () => {},
      service: {
        post: async (path: string, body: unknown) => {
          if (path === "/_editor/stack") {
            return {
              main: {
                at: "/code/game.js:5:2",
                name: "stepEngine",
                file: "C:\\takten\\engine\\core.ts",
                line: 14,
                column: 8,
              },
              frames: [
                {
                  at: "/code/game.js:5:2",
                  name: "stepEngine",
                  file: "C:\\takten\\engine\\core.ts",
                  line: 14,
                  column: 8,
                },
              ],
            };
          }
          if (path === "/_editor/open") {
            openedExternally.push(body);
          }
          return {};
        },
      },
    };

    const consoleLog = new ConsoleLog();
    consoleLog.state.set({
      entries: [
        {
          id: 1,
          place: "play",
          stack: "Error: engine fault\n    at stepEngine (/code/game.js:5:2)",
          count: 1,
          past: false,
          rewound: false,
          record: {
            timestamp: 1_700_000_000_000,
            level: "error",
            category: ["takten", "engine"],
            message: ["Engine assert"],
            rawMessage: "Engine assert",
            properties: {},
          },
        },
      ],
    });

    const play = {
      state: new Store({ run: null, starting: false }),
    } as unknown as PlayServiceType;

    const host = document.createElement("div");
    document.body.appendChild(host);

    await act(async () => {
      root = createRoot(host);
      root.render(
        createElement(
          EditorProvider,
          { value: editor as never },
          createElement(
            TooltipProvider,
            null,
            createElement(ConsolePanel, { log: consoleLog, play }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const frameBtn = [...host.querySelectorAll("button")].find(
      (btn) => btn.textContent === "C:\\takten\\engine\\core.ts:14:8",
    );
    expect(frameBtn).toBeDefined();

    await act(async () => {
      frameBtn!.click();
    });
    expect(openedInCode).toEqual([]);
    expect(openedExternally).toEqual([{ at: "/code/game.js:5:2" }]);

    // Clicking anywhere on the row message body toggles details expansion, while non-empty text selection preserves text copy.
    const msgEl = [...host.querySelectorAll("span")].find(
      (el) => el.textContent === "Engine assert",
    );
    expect(msgEl).toBeDefined();
    expect(host.querySelector("pre")).toBeNull();

    await act(async () => {
      msgEl!.dispatchEvent({ type: "click", bubbles: true } as unknown as Event);
      await Promise.resolve();
    });
    expect(host.querySelector("pre")?.textContent).toBe("Engine assert");

    // Non-empty text selection ignores row click toggle.
    const win = msgEl!.ownerDocument.defaultView!;
    const origGetSelection = win.getSelection;
    (win as unknown as { getSelection: () => { toString(): string } }).getSelection = () => ({
      toString: () => "Engine",
    });
    try {
      await act(async () => {
        msgEl!.dispatchEvent({ type: "click", bubbles: true } as unknown as Event);
        await Promise.resolve();
      });
      expect(host.querySelector("pre")?.textContent).toBe("Engine assert");
    } finally {
      win.getSelection = origGetSelection;
    }

    // Clicking inside message with collapsed selection toggles back closed.
    await act(async () => {
      msgEl!.dispatchEvent({ type: "click", bubbles: true } as unknown as Event);
      await Promise.resolve();
    });
    expect(host.querySelector("pre")).toBeNull();
  });
});
