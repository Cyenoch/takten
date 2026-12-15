import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Debug } from "@takten/debug";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import {
  Box,
  inspect,
  Row,
  setDebugStyleOverride,
  signal,
  Text,
  UiApi,
  uiPlugin,
  type UiNode,
} from "@takten/ui";
import { createUiDebug } from "@takten/ui/debug";
import { jsxDEV } from "@takten/ui/jsx-dev-runtime";
import { Effect, Exit, Scope } from "effect";

import type { PlayRun, PlayService } from "../../client/api";
import type { registerInternalCodeOpener as RegisterOpenerType } from "../../client/codeIntel";
import type { EditorService } from "../../client/editor";
import type { EditorProvider as EditorProviderType } from "../../client/hooks";
import { editorDebugPlugin } from "../../client/play/debug";
import { Store } from "../../client/store";
import type { UiPickOverlay as UiPickOverlayType } from "../../client/viewport/plugin";
import { editorStyles } from "../../styles";
import { CATPPUCCIN, type ThemeFlavor } from "../../ui/catppuccin";
import { installTestDom } from "../../ui/testDomHarness";
import type * as ThemeModule from "../../ui/theme";
import type { color as ColorTokens } from "../../ui/tokens.stylex";
import type { UiInspectorPanel as UiInspectorPanelType } from "./panel";
import {
  dispatchUiWriteback,
  formatStyleOverridesAsCode,
  selectUiWritebackAdapter,
  type UiStyleWritebackAdapter,
  type UiStyleWritebackTarget,
} from "./codeFormat";
import {
  createUiPickStore,
  findUiNodeById,
  pickUiNodeAt,
  syncUiDebugTargets,
  uiPickOverlayPlugin,
} from "./overlay";
import type { buildUiTreeRows as BuildUiTreeRowsType } from "./tree";
import type {
  setActivePreviewUiTarget as SetActivePreviewUiTargetType,
  TsxUiPreviewSession as TsxUiPreviewSessionType,
} from "../uiPreview/model";
import { createTsxUiWritebackAdapter } from "./tsxWriteback";

let tempDir = "";
let mods: {
  readonly UiInspectorPanel: typeof UiInspectorPanelType;
  readonly UiPickOverlay: typeof UiPickOverlayType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly registerInternalCodeOpener: typeof RegisterOpenerType;
  readonly buildUiTreeRows: typeof BuildUiTreeRowsType;
  readonly setActivePreviewUiTarget: typeof SetActivePreviewUiTargetType;
  readonly TsxUiPreviewSession: typeof TsxUiPreviewSessionType;
  readonly theme: typeof ThemeModule;
  readonly color: typeof ColorTokens;
  readonly css: string;
};

function setInputAndNotifyChange(input: HTMLInputElement, value: string): void {
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
  input.value = value;
  if (propsKey) {
    const props = (
      input as unknown as Record<string, { readonly onChange?: (ev: unknown) => void }>
    )[propsKey];
    props?.onChange?.({ target: input, currentTarget: input });
    return;
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "takten-ui-inspector-test-"));
  const dir = import.meta.dir;
  const clientDir = join(dir, "..", "..", "client");
  const entry = join(tempDir, "entry.ts");
  await Bun.write(
    entry,
    `
export { UiInspectorPanel } from ${JSON.stringify(join(dir, "panel.tsx"))};
export { UiPickOverlay } from ${JSON.stringify(join(clientDir, "viewport", "plugin.tsx"))};
export { buildUiTreeRows } from ${JSON.stringify(join(dir, "tree.tsx"))};
export { setActivePreviewUiTarget, TsxUiPreviewSession } from ${JSON.stringify(join(dir, "..", "uiPreview", "model.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { registerInternalCodeOpener } from ${JSON.stringify(join(clientDir, "codeIntel.ts"))};
export * as theme from ${JSON.stringify(join(dir, "..", "..", "ui", "theme.ts"))};
export { color } from ${JSON.stringify(join(dir, "..", "..", "ui", "tokens.stylex.ts"))};
`,
  );
  const styles = editorStyles();
  const resolveExternal: import("bun").BunPlugin = {
    name: "resolve-ui-inspector-externals",
    setup(build) {
      build.onResolve(
        {
          filter:
            /^(?:effect(?:\/.*)?|@takten\/.*|react(?:-dom)?(?:\/.*)?|@base-ui\/react(?:\/.*)?|@tanstack\/.*)$/,
        },
        (args) => ({
          path: Bun.resolveSync(args.path, dir),
          external: true,
        }),
      );
    },
  };
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: tempDir,
    naming: "bundle.mjs",
    target: "bun",
    plugins: [resolveExternal, styles.plugin],
  });
  if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
  const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
  if (!outFile) throw new Error("missing compiled uiInspector entry");
  const imported = (await import(outFile)) as Omit<typeof mods, "css">;
  mods = { ...imported, css: await styles.css() };
});

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

describe("UiInspector tree filtering, viewport pick, and live inspection panel", () => {
  let cleanupDom: (() => void) | undefined;
  let cleanupOpener: (() => void) | undefined;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    cleanupOpener?.();
    cleanupOpener = undefined;
    cleanupDom?.();
    cleanupDom = undefined;
  });

  test("buildUiTreeRows filters cleanly and auto-expands matching branches without mutating expandedIds", () => {
    const scope = Scope.makeUnsafe();
    const platform = headlessForTests({ viewport: { width: 640, height: 480 } }, scope);
    try {
      const app = buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(textPlugin())
          .use(uiPlugin({ platform })),
        scope,
      );
      const ui = app.get(UiApi);
      ui.mount(
        () =>
          Row({ width: 400, height: 200 }, [
            Box({ width: 120, height: 60 }, Text("Play Score")),
            Box({ width: 120, height: 60 }, Text("Inventory")),
          ]),
        { safeArea: false },
      );
      app.frame(1 / 60);

      const snapshot = inspect(ui.root);
      const collapsed = new Set<number>([snapshot.id]);
      const baseRows = mods.buildUiTreeRows(snapshot, collapsed, "");
      expect(baseRows.length).toBe(3); // Root + Content (collapsed) + Overlays

      const filteredRows = mods.buildUiTreeRows(snapshot, collapsed, "Score");
      expect(filteredRows.some((r) => r.node.text === "Play Score")).toBe(true);
      expect(filteredRows.some((r) => r.node.text === "Inventory")).toBe(false);
      // Original expanded set remains untouched after filtering.
      expect(collapsed.size).toBe(1);
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  });

  test("pickUiNodeAt + uiPickOverlayPlugin highlights hovered nodes at 60 FPS with zero simulation steps", () => {
    const scope = Scope.makeUnsafe();
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } }, scope);
    try {
      const uiDebug = createUiDebug();
      const uiPick = createUiPickStore();
      const app = buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(textPlugin())
          .use(uiPlugin({ platform }))
          .use(editorDebugPlugin(platform, { uiDebug }))
          .use(uiPickOverlayPlugin(uiDebug, uiPick)),
        scope,
      );
      const ui = app.get(UiApi);
      let targetBox!: UiNode;
      ui.mount(
        () =>
          Box({
            width: 160,
            height: 80,
            x: 20,
            y: 30,
            background: "#223344",
            ref: (n) => {
              targetBox = n;
            },
          }),
        { safeArea: false },
      );
      app.frame(1 / 60);

      const stepBefore = app.stepIndex;
      const picked = pickUiNodeAt(ui, 60, 50);
      expect(picked?.id).toBe(targetBox.id);

      uiPick.set({ active: true, hoveredId: picked!.id, selectedId: null });
      app.frame(0);
      expect(uiDebug.hovered?.id).toBe(targetBox.id);
      expect(findUiNodeById(ui.root, targetBox.id)).toBe(targetBox);
      expect(app.stepIndex).toBe(stepBefore);

      // Clicking locks selection in uiPick and syncs to uiDebug.
      uiPick.set({ active: true, hoveredId: picked!.id, selectedId: picked!.id });
      syncUiDebugTargets(ui, uiDebug, uiPick.state);
      expect(uiDebug.selected?.id).toBe(targetBox.id);
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  });

  test("UiInspectorPanel renders empty states, inspects details/signals/tracks, edits & resets debug overrides, updates timeScale, and jumps to debugSource", async () => {
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const openedLocations: Array<{ file: string; line?: number; column?: number }> = [];
    cleanupOpener = mods.registerInternalCodeOpener((loc) => {
      openedLocations.push(loc);
    });

    const editor = {
      ui: new Store({}),
      service: { post: async () => ({}) },
      attempt: (p: Promise<unknown>) => p,
    } as unknown as EditorService;

    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    // 1. Idle state when no PlayRun is active.
    const playStore = new Store<{ readonly run: PlayRun | null; readonly starting: boolean }>({
      run: null,
      starting: false,
    });
    const play = { state: playStore } as unknown as PlayService;

    await act(async () => {
      root!.render(
        createElement(
          mods.EditorProvider,
          { value: editor },
          createElement(mods.UiInspectorPanel, { play }),
        ),
      );
    });
    expect(container.textContent).toContain("Start Play mode to inspect live UI");

    // 2. Active run with UiApi.
    const scope = Scope.makeUnsafe();
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } }, scope);
    try {
      const uiDebug = createUiDebug();
      const uiPick = createUiPickStore();
      const app = buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(textPlugin())
          .use(uiPlugin({ platform }))
          .use(editorDebugPlugin(platform, { uiDebug })),
        scope,
      );
      const ui = app.get(UiApi);
      const health = signal(42, { name: "health" });
      let cardNode!: UiNode;
      ui.mount(
        () =>
          jsxDEV(
            Box,
            {
              width: 140,
              height: 64,
              margin: 6,
              padding: 8,
              borderWidth: 2,
              overflow: "hidden" as const,
              rotate: 0.2,
              opacity: () => (health() > 0 ? 0.9 : 0.2),
              background: "#334455" as const,
              ref: (n: UiNode) => {
                cardNode = n;
              },
              children: Text(() => `HP ${health()}`),
            },
            undefined,
            false,
            { fileName: "src/hud.tsx", lineNumber: 24, columnNumber: 9 },
          ),
        { safeArea: false },
      );
      cardNode.animate({ x: 100 }, { duration: 0.4, ease: "linear" });
      app.frame(1 / 60);

      uiPick.set({ active: false, hoveredId: null, selectedId: cardNode.id });

      const run = {
        app,
        isDisposed: false,
        timeline: {},
        state: new Store({ revision: 1 }),
        uiDebug,
        uiPick,
      } as unknown as PlayRun;

      await act(async () => {
        playStore.set({ run, starting: false });
      });

      expect(container.querySelector("[data-ui-tree]")).not.toBeNull();
      expect(container.querySelector("[data-ui-box-model]")).not.toBeNull();
      expect(container.textContent).toContain("src/hud.tsx:24:9");
      expect(container.textContent).toContain("health");
      expect(container.textContent).toContain("42");
      expect(container.textContent).toContain("mask");

      // Click debugSource -> invokes openCodeLocation.
      const sourceBtn = container.querySelector("[data-ui-debug-source]") as HTMLElement;
      await act(async () => {
        sourceBtn.click();
      });
      expect(openedLocations).toEqual([{ file: "src/hud.tsx", line: 24, column: 9 }]);

      // Click ui.timeScale 0.25x preset -> updates ui.timeScale.
      const tsBtn = container.querySelector('[data-ui-timescale="0.25"]') as HTMLElement;
      await act(async () => {
        tsBtn.click();
      });
      expect(ui.timeScale.peek()).toBe(0.25);

      // Live non-destructive style override + Reset button restores authored style cleanly.
      const opacityInput = container.querySelector(
        'input[aria-label="opacity"]',
      ) as HTMLInputElement;
      expect(opacityInput).not.toBeNull();
      await act(async () => {
        setDebugStyleOverride(cardNode, { opacity: 0.35 });
        app.frame(0);
        run.state.set({ revision: 2 });
      });
      expect(cardNode.sources.debug?.opacity).toBe(0.35);
      expect(cardNode.resolved.opacity).toBe(0.35);
      expect(opacityInput.value).toBe("0.35");

      // Must-Fix #2: partial/invalid style overrides must never throw or dirty liveNode.sources.debug.
      const bgInput = container.querySelector('input[aria-label="background"]') as HTMLInputElement;
      const widthInput = container.querySelector('input[aria-label="width"]') as HTMLInputElement;
      const paddingInput = container.querySelector(
        'input[aria-label="padding"]',
      ) as HTMLInputElement;
      expect(bgInput).not.toBeNull();
      expect(widthInput).not.toBeNull();
      expect(paddingInput).not.toBeNull();

      for (const [input, draft] of [
        [bgInput, "#"],
        [widthInput, "a"],
        [widthInput, "50p"],
        [paddingInput, "10px"],
      ] as const) {
        await act(async () => {
          setInputAndNotifyChange(input, draft);
          ui.update(0);
        });
        expect(input.value).toBe(draft);
        expect(cardNode.sources.debug?.background).toBeUndefined();
        expect(cardNode.sources.debug?.width).toBeUndefined();
        expect(cardNode.sources.debug?.padding).toBeUndefined();
      }

      // Valid hex color commits cleanly and triggers Reset availability.
      await act(async () => {
        setInputAndNotifyChange(bgInput, "#336699");
        ui.update(0);
      });
      expect(cardNode.sources.debug?.background).toBe("#336699");

      // Click Reset -> clearDebugStyleOverride restores authored opacity & clears valid overrides.
      const resetBtn = container.querySelector("[data-ui-reset-overrides]") as HTMLElement;
      await act(async () => {
        resetBtn.click();
      });
      expect(cardNode.sources.debug).toBeUndefined();
      expect(cardNode.resolved.opacity).toBe(0.9);

      // Must-Fix #3: Escape closes UiPickOverlay in capture phase even when document stops bubble propagation.
      const pickRootContainer = document.createElement("div");
      document.body.appendChild(pickRootContainer);
      const pickRoot = createRoot(pickRootContainer as unknown as Element);
      const winKeyListeners: Array<{
        readonly fn: (ev: unknown) => void;
        readonly capture: boolean;
      }> = [];
      const origWinAdd = window.addEventListener;
      const origWinRemove = window.removeEventListener;
      (
        window as unknown as {
          addEventListener: (type: string, fn: (ev: unknown) => void, opts?: unknown) => void;
          removeEventListener: (type: string, fn: (ev: unknown) => void, opts?: unknown) => void;
        }
      ).addEventListener = (type, fn, opts) => {
        if (type === "keydown") {
          const capture =
            typeof opts === "boolean" ? opts : Boolean((opts as { capture?: boolean })?.capture);
          winKeyListeners.push({ fn, capture });
        }
      };
      (
        window as unknown as {
          removeEventListener: (type: string, fn: (ev: unknown) => void, opts?: unknown) => void;
        }
      ).removeEventListener = (type, fn, opts) => {
        if (type === "keydown") {
          const capture =
            typeof opts === "boolean" ? opts : Boolean((opts as { capture?: boolean })?.capture);
          const idx = winKeyListeners.findIndex(
            (entry) => entry.fn === fn && entry.capture === capture,
          );
          if (idx >= 0) winKeyListeners.splice(idx, 1);
        }
      };
      let docListenerReached = false;
      const docBubbleStop = () => {
        docListenerReached = true;
      };
      document.addEventListener("keydown", docBubbleStop);
      try {
        await act(async () => {
          uiPick.set({ active: true, hoveredId: cardNode.id, selectedId: cardNode.id });
          pickRoot.render(
            createElement(
              mods.EditorProvider,
              { value: editor },
              createElement(mods.UiPickOverlay, { run }),
            ),
          );
        });
        expect(pickRootContainer.querySelector("[data-ui-pick-overlay]")).not.toBeNull();
        expect(winKeyListeners.some((entry) => entry.capture)).toBe(true);

        let escapeDefaultPrevented = false;
        let escapeStopped = false;
        const captureEvent = {
          type: "keydown",
          key: "Escape",
          preventDefault() {
            escapeDefaultPrevented = true;
          },
          stopPropagation() {
            escapeStopped = true;
          },
        };
        await act(async () => {
          for (const entry of winKeyListeners.slice()) {
            if (entry.capture) entry.fn(captureEvent);
          }
        });
        expect(escapeDefaultPrevented).toBe(true);
        expect(escapeStopped).toBe(true);
        expect(docListenerReached).toBe(false);
        expect(uiPick.state.active).toBe(false);
        expect(pickRootContainer.querySelector("[data-ui-pick-overlay]")).toBeNull();
      } finally {
        document.removeEventListener("keydown", docBubbleStop);
        window.addEventListener = origWinAdd;
        window.removeEventListener = origWinRemove;
        await act(async () => {
          pickRoot.unmount();
        });
      }

      // Verify Debug layer "ui" exists and can be toggled.
      const uiLayer = app.get(Debug).layers.find((l) => l.name === "ui");
      expect(uiLayer).toBeDefined();
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  });

  test("UiInspectorPanel, UiTree, and BoxModelDiagram resolve all colors via Catppuccin theme tokens across all 4 flavors", async () => {
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const rootBlocks = mods.css.match(/(?:^|\n):root(?:,\s*\.[\w-]+)?\{[^}]+\}/g) ?? [];
    expect(rootBlocks.length).toBeGreaterThan(0);

    const extractVars = (cssChunk: string): Map<string, string> => {
      const out = new Map<string, string>();
      for (const match of cssChunk.matchAll(/(--x[\w-]+):([^;{}]+)/g)) {
        if (match[1] && match[2]) out.set(match[1], match[2].trim());
      }
      return out;
    };
    const rootVars = extractVars(rootBlocks.join("\n"));

    const rulesForClasses = (classAttr: string): string[] => {
      const rules: string[] = [];
      for (const cls of classAttr.split(/\s+/).filter(Boolean)) {
        const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`\\.${escaped}(?![\\w-])[^{]*\\{([^}]*)\\}`, "g");
        for (const m of mods.css.matchAll(re)) {
          if (m[1]) rules.push(m[1]);
        }
      }
      return rules;
    };

    const resolveLightDark = (raw: string, side: "light" | "dark"): string => {
      const match = raw.match(/^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/);
      if (!match) return raw.trim();
      return (side === "light" ? match[1] : match[2])?.trim() ?? raw.trim();
    };

    const resolveFlavorVars = (flavor: ThemeFlavor) => {
      mods.theme.applyTheme(
        flavor === "latte" ? "light" : "dark",
        "compact",
        document,
        flavor === "latte" ? "mocha" : flavor,
      );
      const merged = new Map(rootVars);
      // Match createTheme double-class overrides (.cls.cls) so lower-specificity base :root rules in body.className do not shadow active flavor overrides.
      for (const cls of document.body.className.split(/\s+/).filter(Boolean)) {
        const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`\\.${escaped}\\.${escaped}(?![\\w-])[^{]*\\{([^}]*)\\}`, "g");
        for (const m of mods.css.matchAll(re)) {
          if (m[1]) {
            for (const [k, v] of extractVars(m[1])) merged.set(k, v);
          }
        }
      }
      const side = flavor === "latte" ? "light" : "dark";
      const resolveRef = (ref: string): string => {
        const match = ref.match(/^var\((--x[\w-]+)\)$/);
        if (!match?.[1]) {
          throw new Error(`Expected StyleX var(--x...) reference, got ${JSON.stringify(ref)}`);
        }
        const raw = merged.get(match[1]);
        if (!raw) throw new Error(`Unresolved StyleX CSS var ${match[1]} in flavor ${flavor}`);
        return resolveLightDark(raw, side);
      };
      return { resolveRef };
    };

    const editor = {
      ui: new Store({}),
      service: { post: async () => ({}) },
      attempt: (p: Promise<unknown>) => p,
    } as unknown as EditorService;

    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    const scope = Scope.makeUnsafe();
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } }, scope);
    try {
      const uiDebug = createUiDebug();
      const uiPick = createUiPickStore();
      const app = buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(textPlugin())
          .use(uiPlugin({ platform }))
          .use(editorDebugPlugin(platform, { uiDebug })),
        scope,
      );
      const ui = app.get(UiApi);
      const mana = signal(10, { name: "mana" });
      let panelNode!: UiNode;
      ui.mount(
        () =>
          jsxDEV(
            Box,
            {
              width: 120,
              height: 48,
              margin: 4,
              padding: 6,
              borderWidth: 1,
              overflow: "hidden" as const,
              rotate: 0.2,
              ref: (n: UiNode) => {
                panelNode = n;
              },
              children: Text(() => `MP ${mana()}`),
            },
            undefined,
            false,
            { fileName: "src/hud.tsx", lineNumber: 12, columnNumber: 4 },
          ),
        { safeArea: false },
      );
      app.frame(1 / 60);
      uiPick.set({ active: false, hoveredId: null, selectedId: panelNode.id });

      const run = {
        app,
        isDisposed: false,
        timeline: {},
        state: new Store({ revision: 1 }),
        uiDebug,
        uiPick,
      } as unknown as PlayRun;
      const play = {
        state: new Store<{ readonly run: PlayRun | null; readonly starting: boolean }>({
          run,
          starting: false,
        }),
      } as unknown as PlayService;

      await act(async () => {
        root!.render(
          createElement(
            mods.EditorProvider,
            { value: editor },
            createElement(mods.UiInspectorPanel, { play }),
          ),
        );
      });

      const inspectorRoot = container.querySelector("[data-ui-inspector]") as HTMLElement | null;
      expect(inspectorRoot).not.toBeNull();

      const expandBtn = inspectorRoot!.querySelector("[data-ui-expand-all]") as HTMLElement | null;
      const collapseBtn = inspectorRoot!.querySelector(
        "[data-ui-collapse-all]",
      ) as HTMLElement | null;
      expect(expandBtn).not.toBeNull();
      expect(collapseBtn).not.toBeNull();
      expect(expandBtn!.getAttribute("aria-label")).toBe("Expand All");
      expect(collapseBtn!.getAttribute("aria-label")).toBe("Collapse All");
      const treeToolbar = inspectorRoot!.querySelector("[data-ui-tree-toolbar]");
      expect(treeToolbar).not.toBeNull();
      expect(treeToolbar!.querySelector('input[aria-label="Search UI nodes"]')).not.toBeNull();
      expect(treeToolbar!.querySelector("[data-ui-expand-all]")).toBe(expandBtn);
      expect(treeToolbar!.querySelector("[data-ui-collapse-all]")).toBe(collapseBtn);
      await act(async () => {
        expandBtn!.click();
      });

      // Collect all color declarations across every element rendered inside the UI Inspector panel.
      const colorPropPattern = /(?:^|-)color$/i;
      const hardcodedColorPattern = /#[0-9a-f]{3,8}|rgba?\(|hsla?\(/i;
      const inlineColorProps = [
        "color",
        "backgroundColor",
        "borderColor",
        "borderTopColor",
        "borderRightColor",
        "borderBottomColor",
        "borderLeftColor",
        "borderInlineStartColor",
        "borderInlineEndColor",
        "outlineColor",
        "background",
        "border",
      ] as const;
      const findInlineHardcodedColor = (el: HTMLElement): string | null => {
        const attrStyle = el.getAttribute("style") ?? "";
        if (hardcodedColorPattern.test(attrStyle)) return `style="${attrStyle}"`;
        const styleObj = el.style as unknown as Record<string, string | undefined>;
        for (const prop of inlineColorProps) {
          const camelVal = styleObj[prop] ?? "";
          if (hardcodedColorPattern.test(camelVal)) return `${prop}: ${camelVal}`;
          const kebab = prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          const kebabVal = el.style.getPropertyValue?.(kebab) ?? "";
          if (hardcodedColorPattern.test(kebabVal)) return `${kebab}: ${kebabVal}`;
        }
        return null;
      };

      // Self-check that inline style inspection catches both camelCase assignment and setProperty in MiniDOM.
      const probe = document.createElement("div") as unknown as HTMLElement;
      expect(findInlineHardcodedColor(probe)).toBeNull();
      probe.style.color = "#ff0000";
      expect(findInlineHardcodedColor(probe)).toContain("#ff0000");
      probe.style.color = "";
      probe.style.setProperty("background-color", "rgba(1, 2, 3, 0.5)");
      expect(findInlineHardcodedColor(probe)).toContain("rgba(1, 2, 3, 0.5)");

      const collectSubtreeElements = (rootEl: HTMLElement): HTMLElement[] => {
        const out: HTMLElement[] = [rootEl];
        for (let i = 0; i < out.length; i++) {
          const kids = out[i]!.children;
          for (let j = 0; j < kids.length; j++) {
            out.push(kids[j] as HTMLElement);
          }
        }
        return out;
      };

      const colorRefs = new Set<string>();
      const allEls = collectSubtreeElements(inspectorRoot!);
      expect(allEls.length).toBeGreaterThan(20);
      for (const el of allEls) {
        expect(findInlineHardcodedColor(el)).toBeNull();
        for (const declBlock of rulesForClasses(el.className)) {
          for (const rawDecl of declBlock.split(";")) {
            const colon = rawDecl.indexOf(":");
            if (colon < 0) continue;
            const prop = rawDecl.slice(0, colon).trim();
            const val = rawDecl.slice(colon + 1).trim();
            if (!colorPropPattern.test(prop) || val === "transparent") continue;
            expect(val).toMatch(/^var\(--x[\w-]+\)$/);
            colorRefs.add(val);
          }
        }
      }
      expect(colorRefs.size).toBeGreaterThanOrEqual(10);

      const readElementColor = (
        el: Element | null,
        propName: string,
        resolveRef: (ref: string) => string,
      ): string => {
        expect(el).not.toBeNull();
        const refs: string[] = [];
        for (const declBlock of rulesForClasses((el as HTMLElement).className)) {
          for (const rawDecl of declBlock.split(";")) {
            const colon = rawDecl.indexOf(":");
            if (colon < 0) continue;
            if (rawDecl.slice(0, colon).trim() === propName) {
              refs.push(rawDecl.slice(colon + 1).trim());
            }
          }
        }
        const last = refs.at(-1);
        expect(last).toBeDefined();
        return resolveRef(last!);
      };

      const selectedRow = inspectorRoot!.querySelector('[aria-selected="true"]');
      const activePreset = inspectorRoot!.querySelector('[data-ui-timescale="1"]');
      const marginLayer = inspectorRoot!.querySelector('[data-box-layer="margin"]');
      const paddingLayer = inspectorRoot!.querySelector('[data-box-layer="padding"]');
      const sourceLink = inspectorRoot!.querySelector("[data-ui-debug-source]");
      const clipValue = inspectorRoot!.querySelector('[data-ui-clip-mode="mask"]');

      const resolvedAccentsByFlavor = new Set<string>();
      for (const flavor of ["latte", "mocha", "macchiato", "frappe"] as const) {
        const { resolveRef } = resolveFlavorVars(flavor);
        expect(document.documentElement.dataset.flavor).toBe(flavor);
        expect(document.documentElement.style.colorScheme).toBe(
          flavor === "latte" ? "light" : "dark",
        );
        for (const ref of colorRefs) {
          expect(resolveRef(ref)).not.toBe("");
        }

        expect(readElementColor(inspectorRoot, "background-color", resolveRef)).toBe(
          CATPPUCCIN[flavor].base,
        );
        expect(readElementColor(inspectorRoot, "color", resolveRef)).toBe(CATPPUCCIN[flavor].text);
        expect(readElementColor(marginLayer, "background-color", resolveRef)).toBe(
          CATPPUCCIN[flavor].mantle,
        );
        expect(readElementColor(paddingLayer, "background-color", resolveRef)).toBe(
          CATPPUCCIN[flavor].base,
        );
        expect(readElementColor(clipValue, "color", resolveRef)).toBe(
          resolveRef(mods.color.warning),
        );
        expect(readElementColor(selectedRow, "background-color", resolveRef)).toBe(
          resolveRef(mods.color.accentSoft),
        );
        const accentHex = readElementColor(activePreset, "color", resolveRef);
        expect(accentHex).toBe(resolveRef(mods.color.accent));
        expect(readElementColor(sourceLink, "color", resolveRef)).toBe(accentHex);
        resolvedAccentsByFlavor.add(accentHex);
      }
      // Every Catppuccin flavor produces its own distinct accent token value.
      expect(resolvedAccentsByFlavor.size).toBe(4);
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  });

  test("formatStyleOverridesAsCode handles empty/reset, nested styles, tokens, arrays, and deterministic ordering", () => {
    expect(formatStyleOverridesAsCode(undefined)).toBeNull();
    expect(formatStyleOverridesAsCode({})).toBeNull();
    expect(formatStyleOverridesAsCode({ opacity: undefined, width: undefined })).toBeNull();

    const first = formatStyleOverridesAsCode({
      padding: "md",
      opacity: 0.75,
      x: -0,
      background: {
        kind: "linear",
        angle: 90,
        stops: [
          { at: 0, color: "surface/50" },
          { at: 1, color: "#112233" },
        ],
      },
      borderWidth: [1, 2, 1, 2],
      textOutline: { width: 2, color: "text" },
      width: "50%",
      display: "flex",
    });
    const reordered = formatStyleOverridesAsCode({
      display: "flex",
      width: "50%",
      textOutline: { color: "text", width: 2 },
      borderWidth: [1, 2, 1, 2],
      background: {
        stops: [
          { color: "surface/50", at: 0 },
          { color: "#112233", at: 1 },
        ],
        angle: 90,
        kind: "linear",
      },
      x: 0,
      opacity: 0.75,
      padding: "md",
    });

    expect(first).toBe(reordered);
    expect(first).toBe(`{
  background: {
    angle: 90,
    kind: "linear",
    stops: [
      {
        at: 0,
        color: "surface/50",
      },
      {
        at: 1,
        color: "#112233",
      },
    ],
  },
  borderWidth: [1, 2, 1, 2],
  display: "flex",
  opacity: 0.75,
  padding: "md",
  textOutline: {
    color: "text",
    width: 2,
  },
  width: "50%",
  x: 0,
}`);
    expect(formatStyleOverridesAsCode({ opacity: 0.5 }, { mode: "jsxProp" })).toBe(
      `style={{\n  opacity: 0.5,\n}}`,
    );
  });

  test("UiInspectorPanel copies active overrides as code, preserves debugSource jump, and dispatches pluggable writeback adapters", async () => {
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const copiedTexts: string[] = [];
    const prevClipboard = (navigator as unknown as { clipboard?: unknown }).clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });

    const openedLocations: Array<{ file: string; line?: number; column?: number }> = [];
    cleanupOpener = () => {
      if (prevClipboard === undefined) {
        Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, "clipboard");
      } else {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: prevClipboard,
        });
      }
    };
    const stopOpener = mods.registerInternalCodeOpener((loc) => {
      openedLocations.push(loc);
    });

    const reportedErrors: unknown[] = [];
    const extensionsStore = new Store({
      uiWritebacks: [] as readonly UiStyleWritebackAdapter[],
    });
    const editor = {
      ui: new Store({}),
      extensions: extensionsStore,
      service: { post: async () => ({}) },
      attempt: (p: Promise<unknown>) => p,
      report: (err: unknown) => {
        reportedErrors.push(err);
      },
    } as unknown as EditorService;

    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    const scope = Scope.makeUnsafe();
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } }, scope);
    try {
      const uiDebug = createUiDebug();
      const uiPick = createUiPickStore();
      const app = buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(textPlugin())
          .use(uiPlugin({ platform }))
          .use(editorDebugPlugin(platform, { uiDebug })),
        scope,
      );
      const ui = app.get(UiApi);
      let boxNode!: UiNode;
      ui.mount(
        () =>
          jsxDEV(
            Box,
            {
              width: 120,
              height: 48,
              background: "#223344" as const,
              ref: (n: UiNode) => {
                boxNode = n;
              },
              children: Text("Card"),
            },
            undefined,
            false,
            { fileName: "src/hud.ui.json", lineNumber: 10, columnNumber: 2 },
          ),
        { safeArea: false },
      );
      app.frame(1 / 60);
      uiPick.set({ active: false, hoveredId: null, selectedId: boxNode.id });

      const run = {
        app,
        isDisposed: false,
        timeline: {},
        state: new Store({ revision: 1 }),
        uiDebug,
        uiPick,
      } as unknown as PlayRun;
      const play = {
        state: new Store<{ readonly run: PlayRun | null; readonly starting: boolean }>({
          run,
          starting: false,
        }),
      } as unknown as PlayService;

      const writebackCalls: UiStyleWritebackTarget[] = [];
      const lowPriority: UiStyleWritebackAdapter = {
        id: "low",
        title: "Low",
        order: 1,
        canWriteBack: () => true,
        writeBack: () => {},
      };
      const uiJsonAdapter: UiStyleWritebackAdapter = {
        id: "ui-json",
        title: "Apply to .ui.json",
        order: 10,
        canWriteBack: (target) => target.debugSource?.file.endsWith(".ui.json") ?? false,
        writeBack: async (target) => {
          writebackCalls.push(target);
          return { applied: true };
        },
      };
      extensionsStore.set({ uiWritebacks: [lowPriority, uiJsonAdapter] });

      await act(async () => {
        root!.render(
          createElement(
            mods.EditorProvider,
            { value: editor },
            createElement(mods.UiInspectorPanel, { play }),
          ),
        );
      });

      const isDisabled = (el: HTMLButtonElement) =>
        el.disabled || el.hasAttribute("disabled") || el.hasAttribute("data-disabled");

      const copyBtn = container.querySelector("[data-ui-copy-code]") as HTMLButtonElement;
      expect(copyBtn).not.toBeNull();
      expect(isDisabled(copyBtn)).toBe(true);
      expect(container.querySelector("[data-ui-writeback]")).toBeNull();

      // Apply live overrides and verify copy + writeback + debugSource jump.
      await act(async () => {
        setDebugStyleOverride(boxNode, { opacity: 0.6, background: "#445566" });
        app.frame(0);
        run.state.set({ revision: 2 });
      });

      expect(isDisabled(copyBtn)).toBe(false);
      await act(async () => {
        copyBtn.click();
      });
      expect(copiedTexts).toEqual([`{\n  background: "#445566",\n  opacity: 0.6,\n}`]);
      expect(copyBtn.textContent).toContain("Copied");

      const sourceBtn = container.querySelector("[data-ui-debug-source]") as HTMLElement;
      await act(async () => {
        sourceBtn.click();
      });
      expect(openedLocations).toEqual([{ file: "src/hud.ui.json", line: 10, column: 2 }]);

      const writebackBtn = container.querySelector(
        '[data-ui-writeback="ui-json"]',
      ) as HTMLButtonElement;
      expect(writebackBtn).not.toBeNull();
      expect(writebackBtn.textContent).toContain("Apply to .ui.json");
      await act(async () => {
        writebackBtn.click();
      });
      expect(writebackCalls).toHaveLength(1);
      expect(writebackCalls[0]?.nodeId).toBe(boxNode.id);
      expect(writebackCalls[0]?.overrides).toEqual({ opacity: 0.6, background: "#445566" });
      expect(writebackCalls[0]?.code).toBe(`{\n  background: "#445566",\n  opacity: 0.6,\n}`);
      expect(writebackCalls[0]?.debugSource).toEqual({
        file: "src/hud.ui.json",
        line: 10,
        column: 2,
      });

      // Reset clears overrides and disables Copy as code / hides writeback again.
      const resetBtn = container.querySelector("[data-ui-reset-overrides]") as HTMLElement;
      await act(async () => {
        resetBtn.click();
      });
      expect(isDisabled(copyBtn)).toBe(true);
      expect(container.querySelector("[data-ui-writeback]")).toBeNull();

      // Direct helper tests for adapter priority & error propagation.
      const failingAdapter: UiStyleWritebackAdapter = {
        id: "fail",
        title: "Fail",
        order: 20,
        canWriteBack: () => true,
        writeBack: () => {
          throw new Error("writeback failed");
        },
      };
      const picked = selectUiWritebackAdapter(
        [lowPriority, uiJsonAdapter, failingAdapter],
        writebackCalls[0]!,
        editor,
      );
      expect(picked?.id).toBe("fail");
      await expect(dispatchUiWriteback(picked!, writebackCalls[0]!, editor)).rejects.toThrow(
        "writeback failed",
      );
      expect(reportedErrors).toEqual([]);

      // Throwing canWriteBack and NaN order must be isolated rather than crashing selection or panel.
      const callbackErrors: Array<{ id: string; message: string }> = [];
      const nanOrderAdapter: UiStyleWritebackAdapter = {
        id: "nan-order",
        title: "NaN Order",
        order: Number.NaN,
        canWriteBack: () => true,
        writeBack: () => ({ applied: true }),
      };
      const throwingEligibilityAdapter: UiStyleWritebackAdapter = {
        id: "broken-check",
        title: "Broken Check",
        order: 99,
        canWriteBack: () => {
          throw new Error("bad predicate");
        },
        writeBack: () => ({ applied: true }),
      };
      const healthyFallback: UiStyleWritebackAdapter = {
        id: "healthy-fallback",
        title: "Healthy Fallback",
        order: 5,
        canWriteBack: () => true,
        writeBack: () => ({ applied: true }),
      };
      const isolatedPick = selectUiWritebackAdapter(
        [nanOrderAdapter, throwingEligibilityAdapter, healthyFallback],
        writebackCalls[0]!,
        editor,
        (adapter, err) => {
          callbackErrors.push({
            id: adapter.id,
            message: err instanceof Error ? err.message : String(err),
          });
        },
      );
      expect(isolatedPick?.id).toBe("healthy-fallback");
      expect(callbackErrors).toEqual([{ id: "broken-check", message: "bad predicate" }]);

      // Panel renders cleanly with throwing canWriteBack sibling and surfaces { applied: false, message }.
      const rejectedAdapter: UiStyleWritebackAdapter = {
        id: "rejected-writeback",
        title: "Try Writeback",
        order: 25,
        canWriteBack: () => true,
        writeBack: async () => ({ applied: false, message: "Target source is read-only" }),
      };
      extensionsStore.set({
        uiWritebacks: [throwingEligibilityAdapter, nanOrderAdapter, rejectedAdapter],
      });
      await act(async () => {
        setDebugStyleOverride(boxNode, { opacity: 0.4 });
        app.frame(0);
        run.state.set({ revision: 3 });
      });

      const rejectedBtn = container.querySelector(
        '[data-ui-writeback="rejected-writeback"]',
      ) as HTMLButtonElement;
      expect(rejectedBtn).not.toBeNull();
      await act(async () => {
        rejectedBtn.click();
      });

      const statusBanner = container.querySelector('[data-ui-writeback-status="rejected"]');
      expect(statusBanner).not.toBeNull();
      expect(statusBanner?.textContent).toBe("Target source is read-only");
      expect(reportedErrors.length).toBeGreaterThanOrEqual(1);
      expect(String(reportedErrors.at(-1))).toContain("Target source is read-only");

      await act(async () => {
        (container.querySelector("[data-ui-reset-overrides]") as HTMLElement).click();
      });
      expect(container.querySelector("[data-ui-writeback-status]")).toBeNull();
    } finally {
      stopOpener();
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  });

  test("Pick Mode expands ancestor branches, scrolls picked row into view, disarms Pick, and keeps tree scroll stable during live refreshes", async () => {
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const editor = {
      ui: new Store({}),
      service: { post: async () => ({}) },
      attempt: (p: Promise<unknown>) => p,
    } as unknown as EditorService;

    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    const scope = Scope.makeUnsafe();
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } }, scope);
    try {
      const uiDebug = createUiDebug();
      const uiPick = createUiPickStore();
      const app = buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(textPlugin())
          .use(uiPlugin({ platform }))
          .use(editorDebugPlugin(platform, { uiDebug })),
        scope,
      );
      const ui = app.get(UiApi);
      let deepLeaf!: UiNode;
      const manyBoxes: UiNode[] = [];
      ui.mount(
        () =>
          Box({ width: 400, height: 400 }, [
            ...Array.from({ length: 20 }, (_, idx) =>
              Box({ width: 100, height: 18, ref: (n) => manyBoxes.push(n) }, Text(`Row ${idx}`)),
            ),
            Box(
              { width: 200, height: 80 },
              Box(
                { width: 180, height: 60 },
                Text("Deep Target", {
                  ref: (n) => {
                    deepLeaf = n;
                  },
                }),
              ),
            ),
          ]),
        { safeArea: false },
      );
      app.frame(1 / 60);

      const run = {
        app,
        isDisposed: false,
        timeline: {},
        state: new Store({ revision: 1 }),
        uiDebug,
        uiPick,
      } as unknown as PlayRun;
      const play = {
        state: new Store<{ readonly run: PlayRun | null; readonly starting: boolean }>({
          run,
          starting: false,
        }),
      } as unknown as PlayService;

      await act(async () => {
        root!.render(
          createElement(
            mods.EditorProvider,
            { value: editor },
            createElement(mods.UiInspectorPanel, { play }),
          ),
        );
      });

      // Initially deepLeaf is collapsed inside nested Box ancestors.
      expect(container.querySelector(`[data-ui-node-id="${deepLeaf.id}"]`)).toBeNull();

      // Simulate user scrolling the tree down before a live Play refresh ticks.
      const treeEl = container.querySelector("[data-ui-tree]") as HTMLDivElement;
      expect(treeEl).not.toBeNull();
      treeEl.scrollTop = 180;
      await act(async () => {
        run.state.set({ revision: 2 });
        await new Promise((r) => setTimeout(r, 200));
      });
      // Live Play refresh must NOT reset scrollTop back to 0.
      expect(treeEl.scrollTop).toBe(180);

      // Arm Pick Mode via toolbar toggle.
      const pickBtn = container.querySelector("[data-ui-pick-toggle]") as HTMLButtonElement;
      await act(async () => {
        pickBtn.click();
      });
      expect(uiPick.state.active).toBe(true);

      // Intercept scrollIntoView on newly created MiniDOM tree row elements.
      const scrolledTargetIds: Array<string | null> = [];
      const origCreate = document.createElement.bind(document);
      (document as unknown as { createElement: (tag: string) => HTMLElement }).createElement = (
        tag: string,
      ) => {
        const el = origCreate(tag) as unknown as HTMLElement;
        el.scrollIntoView = function (this: HTMLElement) {
          scrolledTargetIds.push(this.getAttribute("data-ui-node-id"));
        };
        return el;
      };

      try {
        // Simulate viewport click picking deepLeaf while Pick Mode is active.
        await act(async () => {
          uiPick.set({ active: true, hoveredId: deepLeaf.id, selectedId: deepLeaf.id });
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });

        // Ancestors expanded, row mounted, scrollIntoView called, and Pick Mode disarmed!
        const pickedRow = container.querySelector(`[data-ui-node-id="${deepLeaf.id}"]`);
        expect(pickedRow).not.toBeNull();
        expect(pickedRow?.getAttribute("aria-selected")).toBe("true");
        expect(scrolledTargetIds).toContain(String(deepLeaf.id));
        expect(uiPick.state.active).toBe(false);
        expect(uiPick.state.hoveredId).toBeNull();
      } finally {
        (document as unknown as { createElement: typeof document.createElement }).createElement =
          origCreate;
      }
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  });

  test("UiInspectorPanel inspects active UI Preview session when Play Mode is stopped and dispatches TSX AST writeback", async () => {
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const project = await mkdtemp(join(tmpdir(), "takten-inspector-preview-"));
    const hudRel = "src/ui/Hud.tsx";
    const hudAbs = join(project, hudRel);
    await Bun.write(
      hudAbs,
      [
        `import { Box, Text } from "@takten/ui";`,
        `export function Hud() {`,
        `  return <Box sourceId="hud-box" style={{ width: 120, height: 40 }}><Text>Hi</Text></Box>;`,
        `}`,
      ].join("\n") + "\n",
    );

    const session = await mods.TsxUiPreviewSession.make(
      (eff) => Effect.runPromise(Effect.scoped(eff)),
      "desktop",
      true,
    );

    let boxNode!: UiNode;
    session.mountFactory(
      () =>
        jsxDEV(
          Box,
          {
            sourceId: "hud-box",
            style: { width: 120, height: 40 },
            ref: (n: UiNode) => {
              boxNode = n;
            },
            children: jsxDEV(
              Text,
              { children: "Hi" },
              undefined,
              false,
              { fileName: hudRel, lineNumber: 3, columnNumber: 71 },
              undefined,
            ),
          },
          undefined,
          false,
          { fileName: hudRel, lineNumber: 3, columnNumber: 10 },
          undefined,
        ),
      "desktop",
      true,
    );
    session.uiPick.set({ active: false, hoveredId: null, selectedId: boxNode.id });

    const extensionsStore = new Store({
      uiWritebacks: [createTsxUiWritebackAdapter()],
    });
    const editor = {
      ui: new Store({}),
      extensions: extensionsStore,
      service: {
        post: async () => ({}),
        requestJson: async (
          _m: string,
          path: string,
          body?: { overrides?: Record<string, unknown> },
        ) => {
          if (path === "/_editor/ui/writeback") {
            return {
              ok: true,
              status: 200,
              text: "",
              data: {
                applied: true,
                message: `Updated ${Object.keys(body?.overrides ?? {}).join(", ")}`,
              },
            };
          }
          return { ok: true, status: 200, text: "", data: {} };
        },
      },
      attempt: (p: Promise<unknown>) => p,
    } as unknown as EditorService;

    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    const play = {
      state: new Store<{ readonly run: PlayRun | null; readonly starting: boolean }>({
        run: null,
        starting: false,
      }),
    } as unknown as PlayService;

    mods.setActivePreviewUiTarget({
      file: hudRel,
      ui: session.ui,
      uiPick: session.uiPick,
      revision: session.revision,
      bumpRevision: () => session.bumpRevision(),
      isDisposed: () => session.isDisposed,
    });

    try {
      await act(async () => {
        root!.render(
          createElement(
            mods.EditorProvider,
            { value: editor },
            createElement(mods.UiInspectorPanel, { play }),
          ),
        );
      });

      // Even with Play Mode stopped, UI Inspector inspects the UI Preview tree & debugSource!
      expect(container.querySelector("[data-ui-inspector-empty]")).toBeNull();
      expect(container.querySelector("[data-ui-preview-source]")?.textContent).toContain("Hud.tsx");
      expect(container.querySelector("[data-ui-debug-source]")?.textContent).toBe(
        "src/ui/Hud.tsx:3:10",
      );

      // Apply live style override -> "Apply to .tsx" AST writeback button appears and succeeds.
      const opacityInput = container.querySelector(
        'input[aria-label="opacity"]',
      ) as HTMLInputElement;
      await act(async () => {
        setInputAndNotifyChange(opacityInput, "0.5");
      });
      const writebackBtn = container.querySelector(
        '[data-ui-writeback="builtin.tsx-ast"]',
      ) as HTMLButtonElement;
      expect(writebackBtn).not.toBeNull();
      await act(async () => {
        writebackBtn.click();
      });
      expect(
        container.querySelector('[data-ui-writeback-status="applied"]')?.textContent,
      ).toContain("opacity");

      // Bug #3: Replacing PreviewUiTarget with same ui+file (or bumping revision) keeps writeback status & search query!
      const searchInput = container.querySelector(
        'input[aria-label="Search UI nodes"]',
      ) as HTMLInputElement;
      await act(async () => {
        setInputAndNotifyChange(searchInput, "Hi");
      });
      await act(async () => {
        mods.setActivePreviewUiTarget({
          file: hudRel,
          ui: session.ui,
          uiPick: session.uiPick,
          revision: session.revision,
          bumpRevision: () => session.bumpRevision(),
          isDisposed: () => session.isDisposed,
        });
        session.bumpRevision();
      });
      expect(searchInput.value).toBe("Hi");
      expect(
        container.querySelector('[data-ui-writeback-status="applied"]')?.textContent,
      ).toContain("opacity");
    } finally {
      mods.setActivePreviewUiTarget(null);
      await session.dispose();
      await rm(project, { recursive: true, force: true });
    }
  });

  test("UiPickOverlay disarms Pick Mode on re-pick, opens hidden inspector, expands/scrolls on mount, and ignores stale tree clicks", async () => {
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const shownPanels: string[] = [];
    const editor = {
      ui: new Store({}),
      service: { post: async () => ({}) },
      attempt: (p: Promise<unknown>) => p,
      showPanel: (id: string) => shownPanels.push(id),
    } as unknown as EditorService;

    const container = document.createElement("div");
    const overlayContainer = document.createElement("div");
    document.body.appendChild(container);
    document.body.appendChild(overlayContainer);
    root = createRoot(container as unknown as Element);
    const overlayRoot = createRoot(overlayContainer as unknown as Element);

    const scope = Scope.makeUnsafe();
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } }, scope);
    try {
      const uiDebug = createUiDebug();
      const uiPick = createUiPickStore();
      const app = buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(textPlugin())
          .use(uiPlugin({ platform }))
          .use(editorDebugPlugin(platform, { uiDebug })),
        scope,
      );
      const ui = app.get(UiApi);
      let nestedBox!: UiNode;
      ui.mount(
        () =>
          Box(
            { width: 300, height: 200 },
            Box(
              { width: 240, height: 160 },
              Box({
                x: 0,
                y: 0,
                width: 120,
                height: 80,
                background: "#223344",
                ref: (n) => {
                  nestedBox = n;
                },
              }),
            ),
          ),
        { safeArea: false },
      );
      app.frame(1 / 60);

      const run = {
        app,
        isDisposed: false,
        timeline: {},
        state: new Store({ revision: 1 }),
        uiDebug,
        uiPick,
      } as unknown as PlayRun;
      const play = {
        state: new Store<{ readonly run: PlayRun | null; readonly starting: boolean }>({
          run,
          starting: false,
        }),
      } as unknown as PlayService;

      // 1. Re-picking the ALREADY-selected node in UiPickOverlay disarms Pick Mode immediately.
      uiPick.set({ active: true, hoveredId: nestedBox.id, selectedId: nestedBox.id });
      await act(async () => {
        overlayRoot.render(
          createElement(
            mods.EditorProvider,
            { value: editor },
            createElement(mods.UiPickOverlay, { run }),
          ),
        );
      });
      const overlayEl = overlayContainer.querySelector("[data-ui-pick-overlay]") as HTMLElement;
      expect(overlayEl).not.toBeNull();
      await act(async () => {
        overlayEl.dispatchEvent({
          type: "mousedown",
          button: 0,
          clientX: 40,
          clientY: 40,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        } as unknown as Event);
      });
      expect(uiPick.state.active).toBe(false);
      expect(uiPick.state.hoveredId).toBeNull();
      expect(uiPick.state.selectedId).toBe(nestedBox.id);
      expect(shownPanels).toContain("uiInspector");

      // 2. When UiInspectorPanel mounts AFTER a hidden-tab viewport pick, it auto-expands ancestors & scrolls row into view!
      const scrolledIds: Array<string | null> = [];
      const origCreate = document.createElement.bind(document);
      (document as unknown as { createElement: (tag: string) => HTMLElement }).createElement = (
        tag: string,
      ) => {
        const el = origCreate(tag) as unknown as HTMLElement;
        el.scrollIntoView = function (this: HTMLElement) {
          scrolledIds.push(this.getAttribute("data-ui-node-id"));
        };
        return el;
      };
      try {
        await act(async () => {
          root!.render(
            createElement(
              mods.EditorProvider,
              { value: editor },
              createElement(mods.UiInspectorPanel, { play }),
            ),
          );
        });
        expect(container.querySelector(`[data-ui-node-id="${nestedBox.id}"]`)).not.toBeNull();
        expect(scrolledIds).toContain(String(nestedBox.id));

        // 3. Stale treeClickSelectRef check: clicking the already-selected row in tree, clearing selection,
        //    then re-picking the same node via UiPickOverlay must still expand/scroll and disarm!
        const treeRow = container.querySelector(
          `[data-ui-node-id="${nestedBox.id}"]`,
        ) as HTMLElement;
        await act(async () => {
          treeRow.click();
        });
        await act(async () => {
          uiPick.set({ active: true, hoveredId: null, selectedId: null });
        });
        scrolledIds.length = 0;
        const overlayEl2 = overlayContainer.querySelector("[data-ui-pick-overlay]") as HTMLElement;
        await act(async () => {
          overlayEl2.dispatchEvent({
            type: "mousedown",
            button: 0,
            clientX: 40,
            clientY: 40,
            bubbles: true,
            preventDefault() {},
            stopPropagation() {},
          } as unknown as Event);
        });
        expect(uiPick.state.active).toBe(false);
        expect(scrolledIds).toContain(String(nestedBox.id));
      } finally {
        (document as unknown as { createElement: typeof document.createElement }).createElement =
          origCreate;
      }
    } finally {
      await act(async () => {
        overlayRoot.unmount();
      });
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  });
});
