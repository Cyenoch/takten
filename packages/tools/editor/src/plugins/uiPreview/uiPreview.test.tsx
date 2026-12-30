import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Box, signal, Text } from "@takten/ui";
import { Render } from "@takten/render";
import { hotMountIds, hotSignal } from "@takten/ui/hmr";
import { jsxDEV } from "@takten/ui/jsx-dev-runtime";
import { Effect, Layer, ManagedRuntime, Scope } from "effect";

import type { EditorService } from "../../client/editor";
import { ServiceClient } from "../../client/service";
import { openEditor } from "../../run";
import { createEditorTestHost } from "../../testing";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom } from "../../ui/testDomHarness";
import { createTsxUiWritebackAdapter } from "../uiInspector/tsxWriteback";
import {
  chooseNextPreviewStateId,
  resolvePreviewSafeArea,
  resolveTsxPreviewModule,
  TsxUiPreviewSession,
  UI_PREVIEW_PRESETS,
} from "./model";
import { registerEditorUiSharedRuntime } from "./sharedRuntime";

let tempRoot: string;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "takten-ui-preview-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function createMinimalProject(dir: string): void {
  mkdirSync(join(dir, "src/ui"), { recursive: true });
  mkdirSync(join(dir, "scenes"), { recursive: true });
  writeFileSync(
    join(dir, "takten.json"),
    JSON.stringify(
      { name: "UiPreviewGame", entry: "src/main.ts", startScene: "scenes/main.scene" },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(dir, "src/authoring.ts"),
    'import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const commands = [];\n',
  );
  writeFileSync(join(dir, "src/main.ts"), "export const ready = true;\n");
  writeFileSync(join(dir, "scenes/main.scene"), JSON.stringify({ entities: {} }) + "\n");
}

function createHudModule(versionLabel: string) {
  function HudScreen({ hp = 100 }: { readonly hp?: number }) {
    return jsxDEV(
      Box,
      {
        sourceId: "hud-root",
        style: {
          width: 320,
          height: 120,
          opacity: 0.9,
        },
        children: jsxDEV(
          Text,
          { sourceId: "hud-hp", children: `${versionLabel} HP:${hp}` },
          undefined,
          false,
          { fileName: "src/ui/Hud.ui.tsx", lineNumber: 12, columnNumber: 9 },
          undefined,
        ),
      },
      undefined,
      false,
      { fileName: "src/ui/Hud.ui.tsx", lineNumber: 10, columnNumber: 7 },
      undefined,
    );
  }

  return {
    default: HudScreen,
    preview: {
      component: HudScreen,
      defaultState: "Full",
      states: {
        Full: { hp: 100 },
        LowHealth: { hp: 15 },
        CustomFn: () =>
          jsxDEV(
            Box,
            {
              sourceId: "hud-custom",
              style: { width: 180, height: 60 },
              children: jsxDEV(
                Text,
                { children: `${versionLabel} CUSTOM` },
                undefined,
                false,
                { fileName: "src/ui/Hud.ui.tsx", lineNumber: 24, columnNumber: 11 },
                undefined,
              ),
            },
            undefined,
            false,
            { fileName: "src/ui/Hud.ui.tsx", lineNumber: 22, columnNumber: 9 },
            undefined,
          ),
      },
    },
  };
}

async function createTestSession(
  presetId: import("./model").UiPreviewPresetId = "desktop",
  safeAreaEnabled = true,
): Promise<TsxUiPreviewSession> {
  const runPromise = <A, E>(eff: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(eff));
  return TsxUiPreviewSession.make(runPromise, presetId, safeAreaEnabled);
}

async function flushUi(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

describe("uiPreview model, presets & TSX module resolution", () => {
  test("mounted viewport bindings and findings follow changes after layout", async () => {
    const session = await createTestSession("desktop", false);
    try {
      const ctx = session.createPreviewContext();
      const offset = signal(5);
      const mount = session.mountFactory(
        () =>
          Box({
            width: () => ctx.viewport.width / 2,
            height: () => ctx.height / 10,
            x: offset,
            focusId: "drag",
            focusable: true,
            onPointerDown: () => {},
          }),
        "desktop",
        false,
        { context: ctx },
      );
      expect(mount.ok).toBeTrue();
      const action = () => session.ui.focus.byId("drag")!;
      expect(action().box.width).toBe(640);
      session.setViewport("narrow", false);
      expect(action().box.width).toBe(195);
      expect(action().box.height).toBeCloseTo(84.4);
      let changes = 0;
      const stop = session.revision.subscribe(() => changes++);
      offset.set(550);
      session.renderFrame();
      expect(changes).toBe(1);
      expect(JSON.stringify(session.inspectTree())).toContain("outside-safe-area");
      session.renderFrame();
      expect(changes).toBe(1);
      offset.set(5);
      session.renderFrame();
      expect(changes).toBe(2);
      expect(JSON.stringify(session.inspectTree())).not.toContain("outside-safe-area");
      stop();
    } finally {
      await session.dispose();
    }
  });
  test("resolves desktop (1280x720), portrait (720x1280), safe-area insets, and preset states cleanly", () => {
    expect(UI_PREVIEW_PRESETS.desktop.width).toBe(1280);
    expect(UI_PREVIEW_PRESETS.desktop.height).toBe(720);
    expect(UI_PREVIEW_PRESETS.portrait.width).toBe(720);
    expect(UI_PREVIEW_PRESETS.portrait.height).toBe(1280);

    expect(resolvePreviewSafeArea(UI_PREVIEW_PRESETS.desktop, true)).toEqual(
      UI_PREVIEW_PRESETS.desktop.defaultSafeArea,
    );
    expect(resolvePreviewSafeArea(UI_PREVIEW_PRESETS.portrait, false)).toEqual({
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    });

    const resolved = resolveTsxPreviewModule(createHudModule("v1"));
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.defaultStateId).toBe("Full");
    expect(resolved.states.map((s) => s.id)).toEqual(["Full", "LowHealth", "CustomFn"]);

    expect(chooseNextPreviewStateId(resolved.states, "LowHealth", "Full")).toBe("LowHealth");
    expect(chooseNextPreviewStateId(resolved.states, "RemovedState", "Full")).toBe("Full");

    const invalid = resolveTsxPreviewModule({ helper: 42 });
    expect(invalid.ok).toBe(false);
  });

  test(
    "uiPreviewPlugin and uiInspectorPlugin register UI preview panel, .ui.tsx view inspector, and .tsx writeback adapter",
    async () => {
      const { mods } = await compileEditorTestModule<{
        readonly uiPreviewPlugin: typeof import("./index").uiPreviewPlugin;
        readonly uiInspectorPlugin: typeof import("../uiInspector").uiInspectorPlugin;
        readonly EditorServiceKey: typeof import("../../client/api").EditorServiceKey;
        readonly PlayServiceKey: typeof import("../../client/api").PlayServiceKey;
      }>({
        resolveFrom: import.meta.dir,
        tsx: true,
        code: `
          export { uiPreviewPlugin } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
          export { uiInspectorPlugin } from ${JSON.stringify(join(import.meta.dir, "../uiInspector/index.ts"))};
          export { EditorServiceKey, PlayServiceKey } from ${JSON.stringify(join(import.meta.dir, "../../client/api.ts"))};
        `,
      });

      const panels: Array<{ id: string; area?: string }> = [];
      const documentInspectors: Array<{
        id: string;
        matches: (f: string) => boolean;
        target?: string;
        render: (props: {
          readonly file: string;
          readonly isFolder: boolean;
          readonly kind: undefined;
          readonly mode: "view";
        }) => React.ReactNode;
      }> = [];
      const uiWritebacks: Array<{ id: string }> = [];
      const editor = {
        service: {},
        panel(p: { id: string; area?: string }) {
          panels.push(p);
          return Effect.void;
        },
        documentInspector(d: {
          id: string;
          matches: (f: string) => boolean;
          target?: string;
          render: (props: {
            readonly file: string;
            readonly isFolder: boolean;
            readonly kind: undefined;
            readonly mode: "view";
          }) => React.ReactNode;
        }) {
          documentInspectors.push(d);
          return Effect.void;
        },
        uiWriteback(w: { id: string }) {
          uiWritebacks.push(w);
          return Effect.void;
        },
      } as unknown as EditorService;

      const fakePlay = {
        state: {
          state: { run: null },
          subscribe: () => () => {},
        },
      };

      const runtime = ManagedRuntime.make(
        Layer.mergeAll(
          mods.uiPreviewPlugin.layer(undefined as never),
          mods.uiInspectorPlugin.layer(undefined as never),
        ).pipe(
          Layer.provide(Layer.succeed(mods.EditorServiceKey, editor)),
          Layer.provide(Layer.succeed(mods.PlayServiceKey, fakePlay as never)),
        ),
      );
      await runtime.runPromise(Effect.void);
      await runtime.dispose();

      const previewPanel = panels.find((p) => p.id === "uiPreview");
      const filesPanel = panels.find((p) => p.id === "uiFiles");
      const inspectorPanel = panels.find((p) => p.id === "uiInspector");
      expect(previewPanel?.area).toBe("center");
      expect(filesPanel?.area).toBe("left");
      expect(inspectorPanel?.area).toBe("right");
      const tsxView = documentInspectors.find((d) => d.id === "editor.ui-preview-tsx");
      expect(tsxView?.target).toBe("view");
      expect(tsxView?.matches("src/ui/Hud.ui.tsx")).toBe(true);
      expect(tsxView?.matches("scenes/main.scene")).toBe(false);
      expect(uiWritebacks.some((w) => w.id === "builtin.tsx-ast")).toBe(true);

      // Calling documentInspector.render directly must not mutate uiPreviewTargetStore synchronously.
      const prevStore = await import("./model").then((m) => m.uiPreviewTargetStore.state.tsxFile);
      tsxView!.render({
        file: "src/ui/PureRenderCheck.ui.tsx",
        isFolder: false,
        kind: undefined,
        mode: "view",
      });
      const afterRenderStore = await import("./model").then(
        (m) => m.uiPreviewTargetStore.state.tsxFile,
      );
      expect(afterRenderStore).toBe(prevStore);
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );

  test("TsxUiPreviewSession updates display.deviceClass dynamically, keeps safeArea reactive, and isolates hotSignal across unmount/remount", async () => {
    const session = await createTestSession("desktop", false);
    try {
      expect(session.display.deviceClass).toBe("desktop");
      expect(session.display.width).toBe(1280);
      expect(session.display.height).toBe(720);

      // Mount while safeArea is initially false, placing a full-bleed box inside safeArea.
      const mountScreen = (tag: string, initialCount: number) => () => {
        const count = hotSignal(initialCount, { key: "counter" });
        count.set(count.peek() + 1);
        return jsxDEV(
          Box,
          {
            sourceId: "safe-child",
            style: { width: "100%" as const, height: "100%" as const },
            children: jsxDEV(
              Text,
              { children: `${tag}:${count.peek()}` },
              undefined,
              false,
              { fileName: "src/ui/State.ui.tsx", lineNumber: 2, columnNumber: 9 },
              undefined,
            ),
          },
          undefined,
          false,
          { fileName: "src/ui/State.ui.tsx", lineNumber: 1, columnNumber: 7 },
          undefined,
        );
      };

      expect(
        session.mountFactory(mountScreen("A", 10), "desktop", false, { mode: "mount" }),
      ).toEqual({ ok: true });
      const findBySource = (sourceId: string) => {
        const walk = (
          nodes: ReturnType<typeof session.inspectTree>,
        ): (typeof nodes)[number] | undefined => {
          for (const n of nodes) {
            if (n.sourceId === sourceId) return n;
            const nested = walk(n.children);
            if (nested) return nested;
          }
          return undefined;
        };
        return walk(session.inspectTree());
      };

      // safeArea=false starts child at x=0,y=0; toggling safeArea ON shifts child dynamically to portrait insets.
      expect(findBySource("safe-child")?.rect.x).toBe(0);
      expect(findBySource("safe-child")?.rect.y).toBe(0);

      session.setViewport("portrait", true);
      expect(session.display.deviceClass).toBe("phone");
      expect(session.display.width).toBe(720);
      expect(session.display.height).toBe(1280);
      expect(findBySource("safe-child")?.rect.x).toBe(
        UI_PREVIEW_PRESETS.portrait.defaultSafeArea.left,
      );
      expect(findBySource("safe-child")?.rect.y).toBe(
        UI_PREVIEW_PRESETS.portrait.defaultSafeArea.top,
      );

      const context = session.createPreviewContext();
      session.setViewport("narrow", true);
      expect(context.viewport).toMatchObject({
        width: 390,
        height: 844,
        devicePixelRatio: 3,
        occluded: [UI_PREVIEW_PRESETS.narrow.capsule],
      });
      expect(findBySource("safe-child")?.rect.y).toBe(47);
      session.setTextScale(1.25);
      session.setViewport("rotated", true);
      expect(context.width).toBe(844);
      expect(context.textScale).toBe(1.25);
      expect(session.ui.viewport.peek().occluded[0]?.x).toBe(560);
      expect(session.display.deviceClass).toBe("phone");
      expect(session.app.get(Render).size.pixelRatio).toBe(3);
      expect(findBySource("safe-child")?.rect.x).toBeCloseTo(47 / 1.25);
      session.setTextScale(1);
      session.setViewport("desktop", false);
      expect(context.viewport.occluded).toEqual([]);
      expect(session.display.deviceClass).toBe("desktop");

      // hot-reload preserves hotSignal (10 -> +1 = 11 -> +1 = 12).
      expect(
        session.mountFactory(mountScreen("A", 10), "desktop", false, { mode: "hot-reload" }),
      ).toEqual({ ok: true });
      expect(JSON.stringify(session.inspectTree())).toContain("A:12");

      // Switching file/state with mode="mount" discards hotSignal so File B starts fresh at 50+1=51.
      expect(
        session.mountFactory(mountScreen("B", 50), "desktop", false, { mode: "mount" }),
      ).toEqual({ ok: true });
      expect(JSON.stringify(session.inspectTree())).toContain("B:51");

      // Explicit unmount removes hot mount entry.
      expect(hotMountIds()).toContain(session.mountId);
      session.unmount();
      expect(hotMountIds()).not.toContain(session.mountId);
    } finally {
      await session.dispose();
    }
  });
});

describe("UiPreviewPanel DOM interactions, presets, state switching, hot reload, and error isolation", () => {
  let root: Root | null = null;
  let disposeDom: (() => void) | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    disposeDom?.();
    disposeDom = null;
  });

  test(
    "switches presets/safe-area/states, hot-reloads preserving preset+state, and isolates compile & runtime errors",
    async () => {
      const dom = installTestDom();
      (dom.doc as unknown as { head: unknown }).head = dom.doc.body;
      disposeDom = dom.cleanup;
      const hostEl = dom.doc.createElement("div");
      dom.doc.body.appendChild(hostEl);
      root = createRoot(hostEl as unknown as Element);

      interface CompiledTestMods {
        readonly UiPreviewPanel: (props: {
          readonly editor: EditorService;
          readonly createSession?: (
            presetId?: "desktop" | "portrait",
            safeAreaEnabled?: boolean,
          ) => Promise<TsxUiPreviewSession>;
          readonly importModule?: (moduleUrl: string) => Promise<unknown>;
          readonly initialFile?: string | null;
        }) => React.ReactNode;
        readonly TooltipProvider: (props: {
          readonly children: React.ReactNode;
        }) => React.ReactNode;
        readonly followCode: typeof import("../../client/codeChannel").followCode;
        readonly Store: typeof import("../../client/store").Store;
      }

      const { mods } = await compileEditorTestModule<CompiledTestMods>({
        resolveFrom: import.meta.dir,
        tsx: true,
        code: `
          export { UiPreviewPanel } from ${JSON.stringify(join(import.meta.dir, "panel.tsx"))};
          export { TooltipProvider } from ${JSON.stringify(join(import.meta.dir, "../../ui/tooltip.tsx"))};
          export { followCode } from ${JSON.stringify(join(import.meta.dir, "../../client/codeChannel.ts"))};
          export { Store } from ${JSON.stringify(join(import.meta.dir, "../../client/store.ts"))};
        `,
      });

      let prepareMode: "v1" | "v2" | "compile-error" | "runtime-throw" = "v1";
      const sockets: Array<{
        onmessage?: (ev: { data: string }) => void;
        onopen?: () => void;
        close: () => void;
      }> = [];

      const hadLocation = "location" in globalThis;
      const prevLocation = (globalThis as Record<string, unknown>).location;
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        writable: true,
        value: new URL("http://127.0.0.1:4173/"),
      });

      const shellStore = new mods.Store({ code: null as string | null });
      const stopFollow = mods.followCode(shellStore as never, {
        buildId: "b1",
        onContentUpdated: () => {},
        onReload: () => {},
        createSocket: () => {
          const sock = { close: () => {} };
          sockets.push(sock);
          return sock as unknown as WebSocket;
        },
      });
      sockets.at(-1)?.onopen?.();

      const fakeEditor = {
        service: {
          post: async (path: string) => {
            if (path === "/_editor/code/tree") {
              return {
                entries: [
                  { path: "src/ui/Hud.ui.tsx", name: "Hud.ui.tsx", kind: "file" },
                  { path: "src/main.ts", name: "main.ts", kind: "file" },
                ],
              };
            }
            return {};
          },
          requestJson: async (_method: "GET" | "POST", path: string, body?: { file?: string }) => {
            if (path === "/_editor/ui/preview/prepare") {
              if (prepareMode === "compile-error") {
                return {
                  ok: false,
                  status: 422,
                  text: "",
                  data: {
                    ok: false,
                    diagnostics: [
                      {
                        file: body?.file ?? "src/ui/Hud.ui.tsx",
                        line: 9,
                        message: "Syntax error in JSX",
                      },
                    ],
                  },
                };
              }
              return {
                ok: true,
                status: 200,
                text: "",
                data: {
                  ok: true,
                  file: body?.file ?? "src/ui/Hud.ui.tsx",
                  moduleUrl: `/mod/${prepareMode}.js`,
                  hash: prepareMode,
                  dependencies: ["src/ui/Hud.ui.tsx", "src/ui/theme.ts"],
                },
              };
            }
            return { ok: true, status: 200, text: "", data: {} };
          },
        },
      } as unknown as EditorService;

      const importModule = async (url: string) => {
        if (url === "/mod/v1.js") return createHudModule("v1");
        if (url === "/mod/v2.js") return createHudModule("v2");
        if (url === "/mod/runtime-throw.js") {
          return {
            default: function Broken() {
              throw new Error("Render crash inside TSX");
            },
          };
        }
        throw new Error(`Unexpected module URL ${url}`);
      };

      const sessions: TsxUiPreviewSession[] = [];
      const trackedCreateSession = async (
        presetId: "desktop" | "portrait" = "desktop",
        safeAreaEnabled = true,
      ) => {
        const s = await createTestSession(presetId, safeAreaEnabled);
        sessions.push(s);
        return s;
      };

      try {
        await act(async () => {
          root!.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: trackedCreateSession,
                importModule,
                initialFile: "src/ui/Hud.ui.tsx",
              }),
            ),
          );
        });
        await flushUi();

        const viewport = () => hostEl.querySelector("[data-ui-preview-viewport]")!;
        expect(viewport().getAttribute("data-preview-preset")).toBe("desktop");
        expect(viewport().getAttribute("data-preview-width")).toBe("1280");
        expect(viewport().getAttribute("data-preview-height")).toBe("720");
        expect(viewport().getAttribute("data-safe-area-enabled")).toBe("true");
        expect(hostEl.querySelector("[data-safe-area-overlay]")).not.toBeNull();
        expect(hostEl.textContent).toContain("v1 HP:100");
        expect(sessions[0]!.viewport.width).toBe(1280);

        // Switch to Portrait (720x1280) via resolution menu and toggle Safe Area off.
        const presetMenuBtn = hostEl.querySelector(
          "[data-preview-preset-menu]",
        ) as unknown as HTMLElement;
        expect(presetMenuBtn).not.toBeNull();
        await act(async () => {
          presetMenuBtn.click();
        });
        const portraitBtn = hostEl.ownerDocument.querySelector(
          '[data-preview-preset-btn="portrait"]',
        ) as unknown as HTMLElement;
        expect(portraitBtn).not.toBeNull();
        await act(async () => {
          portraitBtn.click();
        });
        expect(viewport().getAttribute("data-preview-preset")).toBe("portrait");
        expect(viewport().getAttribute("data-preview-width")).toBe("720");
        expect(viewport().getAttribute("data-preview-height")).toBe("1280");
        expect(sessions[0]!.viewport.width).toBe(720);
        expect(sessions[0]!.viewport.height).toBe(1280);

        // Switch Zoom to 50% via zoom menu and back to Fit.
        const zoomMenuBtn = hostEl.querySelector(
          "[data-preview-zoom-menu]",
        ) as unknown as HTMLElement;
        expect(zoomMenuBtn).not.toBeNull();
        await act(async () => {
          zoomMenuBtn.click();
        });
        const zoom50Btn = hostEl.ownerDocument.querySelector(
          "[data-preview-zoom-50-btn]",
        ) as unknown as HTMLElement;
        expect(zoom50Btn).not.toBeNull();
        await act(async () => {
          zoom50Btn.click();
        });
        expect(zoomMenuBtn.textContent).toContain("50%");
        await act(async () => {
          zoomMenuBtn.click();
        });
        const zoomFitBtn = hostEl.ownerDocument.querySelector(
          "[data-preview-zoom-btn]",
        ) as unknown as HTMLElement;
        await act(async () => {
          zoomFitBtn.click();
        });
        expect(zoomMenuBtn.textContent).toContain("Fit");

        const safeBtn = hostEl.querySelector(
          "[data-preview-safe-area-btn]",
        ) as unknown as HTMLElement;
        await act(async () => {
          safeBtn.click();
        });
        expect(viewport().getAttribute("data-safe-area-enabled")).toBe("false");
        expect(hostEl.querySelector("[data-safe-area-overlay]")).toBeNull();
        expect(sessions[0]!.viewport.safeArea).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });

        // Select LowHealth state via preset state button.
        const lowHealthBtn = hostEl.querySelector(
          '[data-preview-state-btn="LowHealth"]',
        ) as unknown as HTMLElement;
        expect(lowHealthBtn).not.toBeNull();
        await act(async () => {
          lowHealthBtn.click();
        });
        expect(hostEl.textContent).toContain("v1 HP:15");

        // Trigger live hot-reload via dependency file change over followCode WS.
        prepareMode = "v2";
        await act(async () => {
          sockets.at(-1)?.onmessage?.({
            data: JSON.stringify({
              treeChanges: { added: [], changed: ["src/ui/theme.ts"], removed: [] },
            }),
          });
        });
        await flushUi();

        // Reload preserves portrait preset, safeArea=false, and LowHealth selected state!
        expect(hostEl.textContent).toContain("v2 HP:15");
        expect(viewport().getAttribute("data-preview-preset")).toBe("portrait");
        expect(viewport().getAttribute("data-safe-area-enabled")).toBe("false");
        expect(hostEl.querySelector("[data-preview-reload-count]")?.textContent).toBe("Reloads: 1");

        // Compile error shows diagnostics without crashing panel.
        prepareMode = "compile-error";
        await act(async () => {
          (hostEl.querySelector("[data-preview-reload-btn]") as unknown as HTMLElement).click();
        });
        await flushUi();
        expect(hostEl.querySelector("[data-preview-diagnostics]")?.textContent).toContain(
          "Syntax error in JSX",
        );

        // Runtime throw in component mount isolates error inside diagnostics.
        prepareMode = "runtime-throw";
        await act(async () => {
          (hostEl.querySelector("[data-preview-reload-btn]") as unknown as HTMLElement).click();
        });
        await flushUi();
        expect(hostEl.querySelector("[data-preview-diagnostics]")?.textContent).toContain(
          "Render crash inside TSX",
        );

        // Recover cleanly when source is fixed.
        prepareMode = "v2";
        await act(async () => {
          (hostEl.querySelector("[data-preview-reload-btn]") as unknown as HTMLElement).click();
        });
        await flushUi();
        expect(hostEl.querySelector("[data-preview-diagnostics]")).toBeNull();
        expect(hostEl.textContent).toContain("v2 HP:15");
      } finally {
        stopFollow();
        for (const s of sessions) {
          await s.dispose();
        }
        if (hadLocation) {
          Object.defineProperty(globalThis, "location", {
            configurable: true,
            writable: true,
            value: prevLocation,
          });
        } else {
          delete (globalThis as Record<string, unknown>).location;
        }
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );
});

describe("End-to-end server TSX preview prepare -> debugSource -> AST writeback + plugin wiring", () => {
  test(
    "compiles project .tsx with debugSource over HTTP, executes with shared @takten/ui runtime, and writes back edits cleanly",
    async () => {
      const project = join(tempRoot, "e2e-preview-writeback");
      createMinimalProject(project);
      const hudRel = "src/ui/Hud.ui.tsx";
      const hudAbs = join(project, hudRel);
      writeFileSync(
        hudAbs,
        [
          `import { Box, Text } from "@takten/ui";`,
          ``,
          `export function Hud() {`,
          `  return (`,
          `    <Box sourceId="hud-root" style={{ width: 240, height: 80 }}>`,
          `      <Text sourceId="hud-label">Ready</Text>`,
          `    </Box>`,
          `  );`,
          `}`,
        ].join("\n") + "\n",
      );

      const env = await createEditorTestHost(project);
      const { url, token, stop } = await openEditor(env.host, 0);
      const origin = new URL(url).origin;
      const hostHeader = new URL(origin).host;

      registerEditorUiSharedRuntime();
      const session = await createTestSession("desktop", true);

      try {
        const requestJson = async (method: "GET" | "POST", path: string, body?: unknown) => {
          const res = await fetch(`${origin}${path}`, {
            method,
            headers: {
              Host: hostHeader,
              Origin: origin,
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            ...(method !== "GET" && body !== undefined ? { body: JSON.stringify(body) } : {}),
          });
          const text = await res.text();
          let data: unknown = null;
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }
          return { ok: res.ok, status: res.status, data, text };
        };

        const prepare = await requestJson("POST", "/_editor/ui/preview/prepare", { file: hudRel });
        expect(prepare.ok).toBe(true);
        const prepared = prepare.data as {
          readonly ok: true;
          readonly moduleUrl: string;
          readonly dependencies: readonly string[];
        };
        expect(prepared.dependencies).toContain(hudRel);

        // Verify shared runtime shim and compiled bundle are served under same-origin 'self'.
        const sharedRes = await fetch(`${origin}/_editor/ui/preview/shared/ui.js`);
        expect(sharedRes.status).toBe(200);
        expect(sharedRes.headers.get("content-type")).toContain("javascript");

        const modRes = await fetch(`${origin}${prepared.moduleUrl}`);
        expect(modRes.status).toBe(200);
        const bundleText = await modRes.text();
        expect(bundleText).toContain("/_editor/ui/preview/shared/");

        // Execute served ESM bundle via disk materialize (rewriting same-origin shared URLs to local shim modules)
        // to verify exact generated ESM exports & jsxDEV debugSource attachment.
        const importSandboxDir = mkdtempSync(join(tmpdir(), "takten-esm-eval-"));
        try {
          const sharedJsxDev = await (
            await fetch(`${origin}/_editor/ui/preview/shared/jsx-dev-runtime.js`)
          ).text();
          const sharedUi = await (await fetch(`${origin}/_editor/ui/preview/shared/ui.js`)).text();
          writeFileSync(join(importSandboxDir, "shared-jsx-dev.mjs"), sharedJsxDev);
          writeFileSync(join(importSandboxDir, "shared-ui.mjs"), sharedUi);
          const rewrittenBundle = bundleText
            .replaceAll("/_editor/ui/preview/shared/jsx-dev-runtime.js", "./shared-jsx-dev.mjs")
            .replaceAll("/_editor/ui/preview/shared/ui.js", "./shared-ui.mjs");
          const entryEvalPath = join(importSandboxDir, "hud.mjs");
          writeFileSync(entryEvalPath, rewrittenBundle);

          const loadedMod = await import(entryEvalPath);
          const resolved = resolveTsxPreviewModule(loadedMod);
          expect(resolved.ok).toBe(true);
          if (!resolved.ok) return;

          const mounted = session.mountFactory(
            resolved.states[0]!.createFactory(),
            "desktop",
            true,
          );
          expect(mounted).toEqual({ ok: true });

          const findBySourceId = (
            list: readonly ReturnType<typeof session.inspectTree>[number][],
            target: string,
          ): ReturnType<typeof session.inspectTree>[number] | undefined => {
            for (const item of list) {
              if (item.sourceId === target) return item;
              const nested = findBySourceId(item.children, target);
              if (nested) return nested;
            }
            return undefined;
          };

          const tree = session.inspectTree();
          const hudRootNode = findBySourceId(tree, "hud-root")!;
          expect(hudRootNode).toBeDefined();
          expect(hudRootNode.sourceId).toBe("hud-root");
          expect(hudRootNode.rect.width).toBe(240);
          expect(hudRootNode.debugSource).toEqual({
            file: hudRel,
            line: 5,
            column: 5,
          });

          // Write back modified width using the inspected debugSource via builtin TSX adapter.
          const client = new ServiceClient(token);
          const editorStub = {
            service: {
              requestJson,
              post: (path: string, body: unknown) => client.post(`${origin}${path}`, body),
            },
          } as unknown as Parameters<
            ReturnType<typeof createTsxUiWritebackAdapter>["writeBack"]
          >[1];

          const adapter = createTsxUiWritebackAdapter();
          const writeResult = (await adapter.writeBack(
            {
              nodeId: hudRootNode.id,
              nodeName: hudRootNode.name,
              debugSource: hudRootNode.debugSource,
              overrides: { width: 420 } as never,
              code: "",
              liveNode: {} as never,
              inspectedNode: hudRootNode,
              run: {} as never,
            },
            editorStub,
          )) as { readonly applied: boolean; readonly message?: string };
          expect(writeResult.applied).toBe(true);
          const modifiedDisk = readFileSync(hudAbs, "utf8");
          expect(modifiedDisk).toContain("style={{ width: 420, height: 80 }}");
        } finally {
          rmSync(importSandboxDir, { recursive: true, force: true });
        }

        // Extensionless import of *.ui.tsx (e.g. `import { Badge } from "./Badge.ui"`) resolves `./Badge.ui.tsx`.
        writeFileSync(
          join(project, "src/ui/Badge.ui.tsx"),
          `import { Box, Text } from "@takten/ui";\nexport function Badge() { return <Box sourceId="badge"><Text>OK</Text></Box>; }\n`,
        );
        writeFileSync(
          join(project, "src/ui/Composed.ui.tsx"),
          `import { Box } from "@takten/ui";\nimport { Badge } from "./Badge.ui";\nexport function Composed() { return <Box><Badge /></Box>; }\n`,
        );
        const composedRes = await requestJson("POST", "/_editor/ui/preview/prepare", {
          file: "src/ui/Composed.ui.tsx",
        });
        expect(composedRes.ok).toBe(true);
        const composedData = composedRes.data as { readonly dependencies: readonly string[] };
        expect(composedData.dependencies).toContain("src/ui/Badge.ui.tsx");

        // Engine packages (@takten/math, @takten/signals) and effect resolve in UI preview while .. traversal remains blocked.
        writeFileSync(
          join(project, "src/ui/EngineDeps.ui.tsx"),
          `import { wrapAngle } from "@takten/math";
import { signal } from "@takten/signals";
import { Box, Text } from "@takten/ui";
import { Option } from "effect";
const hp = signal(Math.round(wrapAngle(1) * 100));
export function EngineDeps() {
  const label = Option.getOrElse(Option.some(\`HP \${hp()}\`), () => "");
  return <Box><Text>{label}</Text></Box>;
}
`,
        );
        const engineDepsRes = await requestJson("POST", "/_editor/ui/preview/prepare", {
          file: "src/ui/EngineDeps.ui.tsx",
        });
        expect(engineDepsRes.ok).toBe(true);
        const engineBundle = await (
          await fetch(
            `${origin}${(engineDepsRes.data as { readonly moduleUrl: string }).moduleUrl}`,
          )
        ).text();
        expect(engineBundle).toContain("/_editor/ui/preview/shared/signals.js");

        writeFileSync(
          join(project, "src/ui/RuntimeAndDocs.ui.tsx"),
          `import { getSubpackage } from "@takten/build/runtime";
import { Box, Text } from "@takten/ui";
import * as docs from "@project/documents";
export function RuntimeAndDocs() {
  void getSubpackage;
  return <Box><Text>{String(Object.keys(docs).length)}</Text></Box>;
}
`,
        );
        const runtimeAndDocsRes = await requestJson("POST", "/_editor/ui/preview/prepare", {
          file: "src/ui/RuntimeAndDocs.ui.tsx",
        });
        expect(runtimeAndDocsRes.ok).toBe(true);

        mkdirSync(join(project, ".takten"), { recursive: true });
        const outsideFile = join(project, "..", "outside.ts");
        writeFileSync(outsideFile, 'export const secret = "OUTSIDE_LEAK";\n');
        symlinkSync(outsideFile, join(project, ".takten/symlink-leak.ts"));
        writeFileSync(
          join(project, "src/ui/EscapeAttempt.ui.tsx"),
          `import { Box } from "@takten/ui";
import { secret } from "../../../outside";
export function EscapeAttempt() { return <Box>{secret}</Box>; }
`,
        );
        const escapeRes = await requestJson("POST", "/_editor/ui/preview/prepare", {
          file: "src/ui/EscapeAttempt.ui.tsx",
        });
        expect(escapeRes.ok).toBe(false);
        expect(escapeRes.status).toBe(422);

        writeFileSync(
          join(project, "src/ui/ProjectEscapeAttempt.ui.tsx"),
          `import { Box } from "@takten/ui";
import { secret } from "@project/../../outside";
export function ProjectEscapeAttempt() { return <Box>{secret}</Box>; }
`,
        );
        const projectEscapeRes = await requestJson("POST", "/_editor/ui/preview/prepare", {
          file: "src/ui/ProjectEscapeAttempt.ui.tsx",
        });
        expect(projectEscapeRes.ok).toBe(false);
        expect(projectEscapeRes.status).toBe(422);

        writeFileSync(
          join(project, "src/ui/SymlinkEscapeAttempt.ui.tsx"),
          `import { Box } from "@takten/ui";
import { secret } from "@project/symlink-leak";
export function SymlinkEscapeAttempt() { return <Box>{secret}</Box>; }
`,
        );
        const symlinkEscapeRes = await requestJson("POST", "/_editor/ui/preview/prepare", {
          file: "src/ui/SymlinkEscapeAttempt.ui.tsx",
        });
        expect(symlinkEscapeRes.ok).toBe(false);
        expect(symlinkEscapeRes.status).toBe(422);
        rmSync(outsideFile, { force: true });
      } finally {
        await session.dispose();
        await stop?.();
        await env.dispose();
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );

  test(
    "UiPreviewPanel deduplicates concurrent ensureSession, disposes on unmount mid-init, clears on null file, and clears stale state on failed switch",
    async () => {
      const dom = installTestDom();
      (dom.doc as unknown as { head: unknown }).head = dom.doc.body;
      const hostEl = dom.doc.createElement("div");
      dom.doc.body.appendChild(hostEl);
      const root = createRoot(hostEl as unknown as Element);

      const { mods } = await compileEditorTestModule<{
        readonly UiPreviewPanel: (props: {
          readonly editor: EditorService;
          readonly createSession?: (
            presetId?: "desktop" | "portrait",
            safeAreaEnabled?: boolean,
          ) => Promise<TsxUiPreviewSession>;
          readonly importModule?: (moduleUrl: string) => Promise<unknown>;
          readonly initialFile?: string | null;
        }) => React.ReactNode;
        readonly TooltipProvider: (props: {
          readonly children: React.ReactNode;
        }) => React.ReactNode;
      }>({
        resolveFrom: import.meta.dir,
        tsx: true,
        code: `
        export { UiPreviewPanel } from ${JSON.stringify(join(import.meta.dir, "panel.tsx"))};
        export { TooltipProvider } from ${JSON.stringify(join(import.meta.dir, "../../ui/tooltip.tsx"))};
      `,
      });

      let createCount = 0;
      let disposeCount = 0;
      let resolveGate: (() => void) | null = null;
      const createdSessions: TsxUiPreviewSession[] = [];

      const gatedCreateSession = async (
        presetId: "desktop" | "portrait" = "desktop",
        safeAreaEnabled = true,
      ) => {
        createCount += 1;
        if (resolveGate) {
          await new Promise<void>((resolve) => {
            const prev = resolveGate;
            resolveGate = () => {
              prev?.();
              resolve();
            };
          });
        }
        const s = await createTestSession(presetId, safeAreaEnabled);
        const origDispose = s.dispose.bind(s);
        s.dispose = async () => {
          disposeCount += 1;
          await origDispose();
        };
        createdSessions.push(s);
        return s;
      };

      const fakeEditor = {
        service: {
          post: async () => ({ entries: [] }),
          requestJson: async (_m: string, _p: string, body?: { file?: string }) => {
            if (body?.file === "src/ui/Broken.ui.tsx") {
              return {
                ok: false,
                status: 422,
                text: "",
                data: {
                  ok: false,
                  diagnostics: [{ file: "src/ui/Broken.ui.tsx", message: "Compile fail" }],
                },
              };
            }
            return {
              ok: true,
              status: 200,
              text: "",
              data: {
                ok: true,
                file: body?.file ?? "src/ui/Hud.ui.tsx",
                moduleUrl: "/mod/hud.js",
                hash: body?.file ?? "hud",
                dependencies: [body?.file ?? "src/ui/Hud.ui.tsx"],
              },
            };
          },
        },
      } as unknown as EditorService;

      const importModule = async () => createHudModule("A");

      try {
        // Trigger two overlapping loads before session finishes -> must deduplicate createSession to 1 call.
        let releaseFirst!: () => void;
        resolveGate = () => {};
        const slowSessionFactory = async (
          presetId: "desktop" | "portrait" = "desktop",
          safeAreaEnabled = true,
        ) => {
          createCount += 1;
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
          const s = await createTestSession(presetId, safeAreaEnabled);
          const origDispose = s.dispose.bind(s);
          s.dispose = async () => {
            disposeCount += 1;
            await origDispose();
          };
          createdSessions.push(s);
          return s;
        };

        await act(async () => {
          root.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: slowSessionFactory,
                importModule,
                initialFile: "src/ui/Hud.ui.tsx",
              }),
            ),
          );
        });
        await flushUi();
        await act(async () => {
          (hostEl.querySelector("[data-preview-reload-btn]") as unknown as HTMLElement).click();
        });
        await flushUi();
        expect(createCount).toBe(1);
        await act(async () => {
          releaseFirst();
        });
        await flushUi();
        expect(hostEl.textContent).toContain("A HP:100");
        expect(hostEl.querySelector('[data-preview-state-btn="LowHealth"]')).not.toBeNull();

        // Switch to failing file -> clears previous nodes AND state buttons!
        await act(async () => {
          root.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: gatedCreateSession,
                importModule,
                initialFile: "src/ui/Broken.ui.tsx",
              }),
            ),
          );
        });
        await flushUi();
        expect(hostEl.querySelector("[data-preview-diagnostics]")?.textContent).toContain(
          "Compile fail",
        );
        expect(hostEl.querySelector("[data-ui-preview-node]")).toBeNull();
        expect(hostEl.querySelector('[data-preview-state-btn="LowHealth"]')).toBeNull();

        // Clear active file -> clears diagnostics & leaves no mounted session nodes.
        await act(async () => {
          root.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: gatedCreateSession,
                importModule,
                initialFile: null,
              }),
            ),
          );
        });
        await flushUi();
        expect(hostEl.querySelector("[data-preview-diagnostics]")).toBeNull();
        expect(hotMountIds()).not.toContain(createdSessions[0]!.mountId);

        await act(async () => {
          root.unmount();
        });
        expect(disposeCount).toBeGreaterThanOrEqual(1);

        // Separate mount unmounting while createSession is still awaiting disposes the newly resolved session.
        const hostEl2 = dom.doc.createElement("div");
        dom.doc.body.appendChild(hostEl2);
        const root2 = createRoot(hostEl2 as unknown as Element);
        let releaseMidUnmount!: () => void;
        let leakedDisposeCalls = 0;
        const midUnmountFactory = async (
          presetId: "desktop" | "portrait" = "desktop",
          safeAreaEnabled = true,
        ) => {
          await new Promise<void>((r) => {
            releaseMidUnmount = r;
          });
          const s = await createTestSession(presetId, safeAreaEnabled);
          const origDispose = s.dispose.bind(s);
          s.dispose = async () => {
            leakedDisposeCalls += 1;
            await origDispose();
          };
          return s;
        };
        await act(async () => {
          root2.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: midUnmountFactory,
                importModule,
                initialFile: "src/ui/Hud.ui.tsx",
              }),
            ),
          );
        });
        await flushUi();
        await act(async () => {
          root2.unmount();
        });
        await act(async () => {
          releaseMidUnmount();
        });
        await flushUi();
        expect(leakedDisposeCalls).toBe(1);
      } finally {
        try {
          await act(async () => {
            root.unmount();
          });
        } catch {
          // Ignore already-unmounted root during failure cleanup.
        }
        for (const s of createdSessions) {
          if (hotMountIds().includes(s.mountId)) {
            await s.dispose();
          }
        }
        dom.cleanup();
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );

  test(
    "serves all shared runtime shims with 200 OK, shows props-required guidance, renders rich node styles, and supports Split Inspector bridge",
    async () => {
      // 1. Verify ALL shared runtime routes return 200 OK JS & unknown runtime returns 404 JSON.
      const externalProject = join(tempRoot, "external-shared-shims");
      createMinimalProject(externalProject);
      const env = await createEditorTestHost(externalProject);
      const { url, stop } = await openEditor(env.host, 0);
      const origin = new URL(url).origin;
      try {
        for (const route of [
          "signals.js",
          "ui.js",
          "jsx-runtime.js",
          "jsx-dev-runtime.js",
          "hmr.js",
        ]) {
          const res = await fetch(`${origin}/_editor/ui/preview/shared/${route}`);
          expect(res.status).toBe(200);
          expect(res.headers.get("content-type")).toContain("javascript");
          const body = await res.text();
          expect(body).toContain("globalThis.__taktenEditorUiShared");
        }
        const unknownRes = await fetch(`${origin}/_editor/ui/preview/shared/missing.js`);
        expect(unknownRes.status).toBe(404);
      } finally {
        await stop?.();
        await env.dispose();
      }

      // 2. Verify filename-matched component discovery + props-required guidance card + rich fidelity + Split Inspector.
      const dom = installTestDom();
      (dom.doc as unknown as { head: unknown }).head = dom.doc.body;
      const hostEl = dom.doc.createElement("div");
      dom.doc.body.appendChild(hostEl);
      const panelRoot = createRoot(hostEl as unknown as Element);

      const { mods } = await compileEditorTestModule<{
        readonly UiPreviewPanel: (props: {
          readonly editor: EditorService;
          readonly createSession?: (
            presetId?: "desktop" | "portrait",
            safeAreaEnabled?: boolean,
          ) => Promise<TsxUiPreviewSession>;
          readonly importModule?: (moduleUrl: string) => Promise<unknown>;
          readonly initialFile?: string | null;
        }) => React.ReactNode;
        readonly TooltipProvider: (props: {
          readonly children: React.ReactNode;
        }) => React.ReactNode;
        readonly activePreviewUiStore: typeof import("./model").activePreviewUiStore;
        readonly selectTsxUiPreviewFile: typeof import("./model").selectTsxUiPreviewFile;
      }>({
        resolveFrom: import.meta.dir,
        tsx: true,
        code: `
          export { UiPreviewPanel } from ${JSON.stringify(join(import.meta.dir, "panel.tsx"))};
          export { TooltipProvider } from ${JSON.stringify(join(import.meta.dir, "../../ui/tooltip.tsx"))};
          export { activePreviewUiStore, selectTsxUiPreviewFile } from ${JSON.stringify(join(import.meta.dir, "model.ts"))};
        `,
      });

      const shownPanels: string[] = [];
      const sessions: TsxUiPreviewSession[] = [];
      const trackedCreateSession = async (
        presetId: "desktop" | "portrait" = "desktop",
        safeAreaEnabled = true,
      ) => {
        const s = await createTestSession(presetId, safeAreaEnabled);
        sessions.push(s);
        return s;
      };

      const fakeEditor = {
        showPanel: (id: string) => shownPanels.push(id),
        service: {
          post: async () => ({ entries: [] }),
          requestJson: async (_m: string, _p: string, body?: { file?: string }) => ({
            ok: true,
            status: 200,
            text: "",
            data: {
              ok: true,
              file: body?.file ?? "src/ui/ShopScreen.tsx",
              moduleUrl: body?.file === "src/ui/Rich.ui.tsx" ? "/mod/rich.js" : "/mod/props.js",
              hash: body?.file ?? "h1",
              dependencies: [body?.file ?? "src/ui/ShopScreen.tsx"],
            },
          }),
        },
      } as unknown as EditorService;

      const importModule = async (modUrl: string) => {
        if (modUrl === "/mod/props.js") {
          return {
            HelperTag: () => jsxDEV(Box, {}, undefined, false, undefined, undefined),
            ShopScreen: ({ tables }: { readonly tables: { all(): unknown[] } }) =>
              jsxDEV(
                Box,
                { children: Text(String(tables.all().length)) },
                undefined,
                false,
                undefined,
                undefined,
              ),
          };
        }
        const { Icon, Image } = await import("@takten/ui");
        return {
          default: () =>
            jsxDEV(
              Box,
              {
                sourceId: "rich-card",
                style: {
                  width: 240,
                  height: 120,
                  color: "#f9e2af" as const,
                  background: {
                    kind: "linear" as const,
                    angle: 90,
                    stops: [
                      { at: 0, color: "#1e1e2e" as const },
                      { at: 1, color: "#313244" as const },
                    ],
                  },
                  shadow: { x: 0, y: 4, blur: 12, color: "#000000" as const },
                },
                children: [
                  jsxDEV(
                    Image,
                    { src: "ui/badge.png" as never, style: { width: 32, height: 32 } },
                    undefined,
                    false,
                    { fileName: "src/ui/Rich.ui.tsx", lineNumber: 4, columnNumber: 7 },
                    undefined,
                  ),
                  jsxDEV(
                    Icon,
                    { name: "check", size: 16 },
                    undefined,
                    false,
                    { fileName: "src/ui/Rich.ui.tsx", lineNumber: 5, columnNumber: 7 },
                    undefined,
                  ),
                  jsxDEV(
                    Text,
                    { children: "Rich Preview" },
                    undefined,
                    false,
                    { fileName: "src/ui/Rich.ui.tsx", lineNumber: 6, columnNumber: 7 },
                    undefined,
                  ),
                ],
              },
              undefined,
              true,
              { fileName: "src/ui/Rich.ui.tsx", lineNumber: 3, columnNumber: 5 },
              undefined,
            ),
        };
      };

      try {
        await act(async () => {
          panelRoot.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: trackedCreateSession,
                importModule,
                initialFile: "src/ui/ShopScreen.tsx",
              }),
            ),
          );
        });
        await flushUi();

        const guidance = hostEl.querySelector("[data-preview-guidance]");
        expect(guidance).not.toBeNull();
        expect(hostEl.querySelector("[data-preview-diagnostics]")).toBeNull();
        expect(guidance?.textContent).toContain("ShopScreen requires props to preview");
        expect(guidance?.textContent).toContain("HelperTag, ShopScreen");
        expect(guidance?.textContent).toContain("component: ShopScreen,");
        expect(guidance?.textContent).toContain("Default: (ctx) =>");

        // Switch to Rich.ui.tsx and verify gradient, shadow, image, icon, Split Inspector, and Inspect button.
        await act(async () => {
          panelRoot.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: trackedCreateSession,
                importModule,
                initialFile: "src/ui/Rich.ui.tsx",
              }),
            ),
          );
        });
        await flushUi();

        const richCard = hostEl.querySelector(
          '[data-ui-source-id="rich-card"]',
        ) as unknown as HTMLElement;
        expect(richCard).not.toBeNull();
        expect(richCard.style.backgroundImage).toContain("linear-gradient");
        expect(richCard.style.boxShadow).toContain("4px 12px");
        const img = hostEl.querySelector('img[src="/assets/ui/badge.png"]');
        expect(img).not.toBeNull();
        const svg = hostEl.querySelector("svg polyline");
        expect(svg).not.toBeNull();

        // Click "Inspect in UI Inspector" button -> focuses uiInspector panel.
        const inspectBtn = hostEl.querySelector(
          "[data-preview-inspect-btn]",
        ) as unknown as HTMLElement;
        expect(inspectBtn).not.toBeNull();
        await act(async () => {
          inspectBtn.click();
        });
        expect(shownPanels).toContain("uiInspector");

        // Toggle Split Inspector side-by-side inside UI Preview -> shows live UI Inspector tree & debugSource!
        const splitBtn = hostEl.querySelector("[data-preview-split-btn]") as unknown as HTMLElement;
        expect(splitBtn).not.toBeNull();
        await act(async () => {
          splitBtn.click();
        });
        await flushUi();
        const splitPane = hostEl.querySelector("[data-preview-split-inspector]");
        expect(splitPane).not.toBeNull();
        expect(splitPane?.querySelector("[data-ui-inspector]")).not.toBeNull();
        expect(splitPane?.querySelector("[data-ui-tree]")).not.toBeNull();

        // 3. Bug #3: Hot-reload keeps the same PreviewUiTarget identity & preserves Split Inspector expansion.
        const targetBeforeReload = mods.activePreviewUiStore.state.target;
        expect(targetBeforeReload).not.toBeNull();
        const expandBtn = splitPane!.querySelector(
          "[data-ui-expand-all]",
        ) as unknown as HTMLElement;
        expect(expandBtn).not.toBeNull();
        await act(async () => {
          expandBtn.click();
        });
        const expandedCountBefore = splitPane!.querySelectorAll("[data-ui-node-id]").length;
        await act(async () => {
          (hostEl.querySelector("[data-preview-reload-btn]") as unknown as HTMLElement).click();
        });
        await flushUi();
        expect(mods.activePreviewUiStore.state.target).toBe(targetBeforeReload);
        expect(splitPane!.querySelectorAll("[data-ui-node-id]").length).toBe(expandedCountBefore);

        // 4. Bug #2: Switching initialFile reuses the same TsxUiPreviewSession without disposing it.
        const sessionCountBeforeSwitch = sessions.length;
        await act(async () => {
          panelRoot.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: trackedCreateSession,
                importModule,
                initialFile: "src/ui/ShopScreen.tsx",
              }),
            ),
          );
        });
        await flushUi();
        expect(sessions.length).toBe(sessionCountBeforeSwitch);
        expect(sessions[0]!.isDisposed).toBe(false);
      } finally {
        await act(async () => {
          panelRoot.unmount();
        });
        for (const s of sessions) {
          await s.dispose();
        }
        dom.cleanup();
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );

  test(
    "hides Inspect in UI Inspector in shared bottom dock, preserves sibling target on unmount, distinguishes 0-arg crashes, and avoids invalid default snippet",
    async () => {
      const dom = installTestDom();
      (dom.doc as unknown as { head: unknown }).head = dom.doc.body;
      const hostA = dom.doc.createElement("div");
      const hostB = dom.doc.createElement("div");
      dom.doc.body.appendChild(hostA);
      dom.doc.body.appendChild(hostB);
      const rootA = createRoot(hostA as unknown as Element);
      const rootB = createRoot(hostB as unknown as Element);

      const { mods } = await compileEditorTestModule<{
        readonly UiPreviewPanel: (props: {
          readonly editor: EditorService;
          readonly createSession?: (
            presetId?: "desktop" | "portrait",
            safeAreaEnabled?: boolean,
          ) => Promise<TsxUiPreviewSession>;
          readonly importModule?: (moduleUrl: string) => Promise<unknown>;
          readonly initialFile?: string | null;
        }) => React.ReactNode;
        readonly TooltipProvider: (props: {
          readonly children: React.ReactNode;
        }) => React.ReactNode;
        readonly activePreviewUiStore: typeof import("./model").activePreviewUiStore;
        readonly selectTsxUiPreviewFile: typeof import("./model").selectTsxUiPreviewFile;
      }>({
        resolveFrom: import.meta.dir,
        tsx: true,
        code: `
          export { UiPreviewPanel } from ${JSON.stringify(join(import.meta.dir, "panel.tsx"))};
          export { TooltipProvider } from ${JSON.stringify(join(import.meta.dir, "../../ui/tooltip.tsx"))};
          export { activePreviewUiStore, selectTsxUiPreviewFile } from ${JSON.stringify(join(import.meta.dir, "model.ts"))};
        `,
      });

      const sessions: TsxUiPreviewSession[] = [];
      const trackedCreateSession = async (
        presetId: "desktop" | "portrait" = "desktop",
        safeAreaEnabled = true,
      ) => {
        const s = await createTestSession(presetId, safeAreaEnabled);
        sessions.push(s);
        return s;
      };

      const sharedBottomEditor = {
        workspace: {
          state: {
            regions: {
              bottom: { groups: [{ tabs: ["uiInspector", "uiPreview"] }] },
            },
          },
          subscribe: () => () => {},
        },
        service: {
          post: async () => ({
            entries: [
              { path: "src/ui/ZeroArgCrash.tsx", name: "ZeroArgCrash.tsx", kind: "file" },
              { path: "src/ui/AnonDefault.tsx", name: "AnonDefault.tsx", kind: "file" },
              { path: "src/ui/Healthy.ui.tsx", name: "Healthy.ui.tsx", kind: "file" },
            ],
          }),
          requestJson: async (_m: string, _p: string, body?: { file?: string }) => ({
            ok: true,
            status: 200,
            text: "",
            data: {
              ok: true,
              file: body?.file ?? "src/ui/Healthy.ui.tsx",
              moduleUrl: `/mod/${body?.file ?? "Healthy"}.js`,
              hash: body?.file ?? "h",
              dependencies: [body?.file ?? "src/ui/Healthy.ui.tsx"],
            },
          }),
        },
      } as unknown as EditorService;

      const importModule = async (modUrl: string) => {
        if (modUrl.includes("ZeroArgCrash")) {
          return {
            default: function ZeroArgCrash() {
              throw new Error("Boom zero-arg");
            },
          };
        }
        if (modUrl.includes("AnonDefault")) {
          // Anonymous default export taking 1 props argument -> `name` is "default".
          const anon = (props: { readonly label: string }) =>
            jsxDEV(
              Box,
              { children: Text(props.label.toUpperCase()) },
              undefined,
              false,
              undefined,
              undefined,
            );
          Object.defineProperty(anon, "name", { value: "" });
          return { default: anon };
        }
        return {
          default: () =>
            jsxDEV(
              Box,
              { sourceId: "healthy", children: Text("OK") },
              undefined,
              false,
              undefined,
              undefined,
            ),
        };
      };

      try {
        // 1. 0-arg runtime crash shows real diagnostic error and does NOT show "requires props" guidance.
        await act(async () => {
          rootA.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: sharedBottomEditor,
                createSession: trackedCreateSession,
                importModule,
                initialFile: "src/ui/ZeroArgCrash.tsx",
              }),
            ),
          );
        });
        await flushUi();
        expect(hostA.querySelector("[data-preview-diagnostics]")?.textContent).toContain(
          "Boom zero-arg",
        );
        expect(hostA.querySelector("[data-preview-guidance]")).toBeNull();

        // 2. Anonymous default export taking props shows valid snippet without `component: default`.
        await act(async () => {
          rootA.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: sharedBottomEditor,
                createSession: trackedCreateSession,
                importModule,
                initialFile: "src/ui/AnonDefault.tsx",
              }),
            ),
          );
        });
        await flushUi();
        const anonGuidance = hostA.querySelector("[data-preview-guidance]")?.textContent ?? "";
        expect(anonGuidance).toContain("export const preview = { states: { Default:");
        expect(anonGuidance).not.toContain("component: default");

        // 3. Bottom-dock panel (initialFile === undefined) sharing tab group hides "Inspect in UI Inspector"
        //    and only offers in-place Split Inspector once a healthy screen is mounted.
        mods.selectTsxUiPreviewFile("src/ui/Healthy.ui.tsx");
        await act(async () => {
          rootB.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: sharedBottomEditor,
                createSession: trackedCreateSession,
                importModule,
              }),
            ),
          );
        });
        await flushUi();
        expect(hostB.querySelector("[data-preview-inspect-btn]")).toBeNull();
        expect(hostB.querySelector("[data-preview-split-btn]")).not.toBeNull();

        // 4. Sibling target isolation & session preservation across initialFile changes:
        //    hostB mounts Sibling.ui.tsx (becomes active target), then hostA switches to Healthy.ui.tsx
        //    reusing its existing session (still only 2 sessions total), replacing active target with Healthy.
        //    Unmounting hostB must NOT clobber hostA's active target!
        await act(async () => {
          rootB.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: sharedBottomEditor,
                createSession: trackedCreateSession,
                importModule,
                initialFile: "src/ui/Sibling.ui.tsx",
              }),
            ),
          );
        });
        await flushUi();
        expect(mods.activePreviewUiStore.state.target?.file).toBe("src/ui/Sibling.ui.tsx");

        await act(async () => {
          rootA.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: sharedBottomEditor,
                createSession: trackedCreateSession,
                importModule,
                initialFile: "src/ui/Healthy.ui.tsx",
              }),
            ),
          );
        });
        await flushUi();
        expect(sessions.length).toBe(2);
        const healthyTarget = mods.activePreviewUiStore.state.target;
        expect(healthyTarget?.file).toBe("src/ui/Healthy.ui.tsx");

        await act(async () => {
          rootB.unmount();
        });
        expect(mods.activePreviewUiStore.state.target).toBe(healthyTarget);
      } finally {
        try {
          await act(async () => {
            rootA.unmount();
          });
        } catch {}
        try {
          await act(async () => {
            rootB.unmount();
          });
        } catch {}
        for (const s of sessions) {
          await s.dispose();
        }
        dom.cleanup();
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );
});

describe("Center-stage UI workspace, UiPreviewContext, sorted discovery, and Pick Mode", () => {
  test(
    "UiPreviewContext passes app, ui, assets, render, locale, and viewport to sync/async state factories, setup(ctx), and render(ctx)",
    async () => {
      const session = await createTestSession("desktop", true);
      try {
        let setupLocale = "";
        let asyncRenderWidth = 0;

        function ContextBanner({ title }: { readonly title: string }) {
          return jsxDEV(
            Box,
            {
              sourceId: "ctx-banner",
              style: { width: 400, height: 80 },
              children: jsxDEV(
                Text,
                { sourceId: "ctx-title", children: title },
                undefined,
                false,
                { fileName: "src/ui/ContextBanner.tsx", lineNumber: 8, columnNumber: 9 },
                undefined,
              ),
            },
            undefined,
            false,
            { fileName: "src/ui/ContextBanner.tsx", lineNumber: 6, columnNumber: 7 },
            undefined,
          );
        }

        const mod = {
          default: ContextBanner,
          preview: {
            component: ContextBanner,
            async setup(ctx: import("./model").UiPreviewContext) {
              await Promise.resolve();
              setupLocale = ctx.locale;
            },
            states: {
              SyncCtx: (ctx: import("./model").UiPreviewContext) => ({
                title: `sync:${ctx.width}x${ctx.height}:${ctx.locale}:app=${Boolean(ctx.app)}:ui=${Boolean(ctx.ui)}:assets=${Boolean(ctx.assets)}:render=${Boolean(ctx.render)}`,
              }),
              AsyncCtx: async (ctx: import("./model").UiPreviewContext) => {
                await Promise.resolve();
                asyncRenderWidth = ctx.width;
                return { title: `async:${ctx.width}x${ctx.height}` };
              },
              DirectRenderCtx: (ctx: import("./model").UiPreviewContext) =>
                jsxDEV(
                  Box,
                  {
                    sourceId: "direct-ctx",
                    style: { width: 220, height: 60 },
                    children: jsxDEV(
                      Text,
                      { children: `direct:${ctx.locale}` },
                      undefined,
                      false,
                      { fileName: "src/ui/ContextBanner.tsx", lineNumber: 20, columnNumber: 9 },
                      undefined,
                    ),
                  },
                  undefined,
                  false,
                  { fileName: "src/ui/ContextBanner.tsx", lineNumber: 18, columnNumber: 7 },
                  undefined,
                ),
            },
          },
        };

        const resolved = resolveTsxPreviewModule(mod);
        expect(resolved.ok).toBe(true);
        if (!resolved.ok) return;
        expect(resolved.states.map((s) => s.id)).toEqual([
          "SyncCtx",
          "AsyncCtx",
          "DirectRenderCtx",
        ]);

        const syncFactory = await resolved.states[0]!.prepareFactory(
          session.createPreviewContext(),
        );
        expect(setupLocale).toBe("en");
        expect(session.mountFactory(syncFactory, "desktop", true, { mode: "mount" }).ok).toBe(true);
        expect(JSON.stringify(session.inspectTree())).toContain(
          "sync:1280x720:en:app=true:ui=true:assets=true:render=true",
        );

        const asyncFactory = await resolved.states[1]!.prepareFactory(
          session.createPreviewContext(),
        );
        expect(asyncRenderWidth).toBe(1280);
        expect(session.mountFactory(asyncFactory, "desktop", true, { mode: "mount" }).ok).toBe(
          true,
        );
        expect(JSON.stringify(session.inspectTree())).toContain("async:1280x720");

        const directFactory = await resolved.states[2]!.prepareFactory(
          session.createPreviewContext(),
        );
        expect(session.mountFactory(directFactory, "desktop", true, { mode: "mount" }).ok).toBe(
          true,
        );
        expect(JSON.stringify(session.inspectTree())).toContain("direct:en");

        // Direct preview.render(ctx) mode works cleanly without states
        const directOnly = resolveTsxPreviewModule({
          preview: {
            render: async (ctx: import("./model").UiPreviewContext) =>
              jsxDEV(
                Text,
                { children: `render-fn:${ctx.width}` },
                undefined,
                false,
                { fileName: "src/ui/ContextBanner.tsx", lineNumber: 30, columnNumber: 9 },
                undefined,
              ),
          },
        });
        expect(directOnly.ok).toBe(true);
        if (!directOnly.ok) return;
        const fnFactory = await directOnly.states[0]!.prepareFactory(
          session.createPreviewContext(),
        );
        expect(session.mountFactory(fnFactory, "desktop", true, { mode: "mount" }).ok).toBe(true);
        expect(JSON.stringify(session.inspectTree())).toContain("render-fn:1280");
      } finally {
        await session.dispose();
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );

  test(
    "GET /_editor/ui/preview/files prioritizes Preview Ready TSX files and UiPreviewPanel auto-selects top ready file",
    async () => {
      const projDir = join(tempRoot, "sorted-files-proj");
      createMinimalProject(projDir);
      writeFileSync(
        join(projDir, "src/ui/AlphaUnconfigured.tsx"),
        `import { Box } from "@takten/ui";\nexport function AlphaScreen(props: { label: string }) { return <Box>{props.label}</Box>; }\n`,
      );
      writeFileSync(
        join(projDir, "src/ui/ZebraReady.tsx"),
        `import { Box, Text } from "@takten/ui";\nexport function ZebraScreen() { return <Box><Text>Zebra</Text></Box>; }\nexport const preview = { component: ZebraScreen, states: { Default: {} } };\n`,
      );
      writeFileSync(join(projDir, "src/ui/Ignored.test.tsx"), `export const preview = {};\n`);

      const env = await createEditorTestHost(projDir);
      const { url, token, stop } = await openEditor(env.host, 0);
      const origin = new URL(url).origin;
      const hostHeader = new URL(origin).host;
      const dom = installTestDom();
      (dom.doc as unknown as { head: unknown }).head = dom.doc.body;
      const sessions: TsxUiPreviewSession[] = [];
      let root: Root | null = null;
      const hostEl = dom.doc.createElement("div");
      dom.doc.body.appendChild(hostEl);

      const requestJson = async (method: "GET" | "POST", path: string, payload?: unknown) => {
        const r = await fetch(`${origin}${path}`, {
          method,
          headers: {
            Host: hostHeader,
            Origin: origin,
            Authorization: `Bearer ${token}`,
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          ...(method === "POST" ? { body: JSON.stringify(payload ?? {}) } : {}),
        });
        const text = await r.text();
        let data: unknown = null;
        try {
          data = JSON.parse(text);
        } catch {}
        return { ok: r.ok, status: r.status, text, data };
      };

      try {
        const res = await requestJson("GET", "/_editor/ui/preview/files");
        expect(res.status).toBe(200);
        const body = res.data as {
          readonly files: ReadonlyArray<{
            readonly path: string;
            readonly hasPreview: boolean;
            readonly isUiFile: boolean;
          }>;
        };
        expect(body.files.map((f) => [f.path, f.hasPreview])).toEqual([
          ["src/ui/ZebraReady.tsx", true],
          ["src/ui/AlphaUnconfigured.tsx", false],
        ]);

        const { mods } = await compileEditorTestModule<{
          readonly UiPreviewPanel: typeof import("./panel").UiPreviewPanel;
          readonly TooltipProvider: (props: {
            readonly children: React.ReactNode;
          }) => React.ReactNode;
          readonly selectTsxUiPreviewFile: typeof import("./model").selectTsxUiPreviewFile;
        }>({
          resolveFrom: import.meta.dir,
          tsx: true,
          code: `
            export { UiPreviewPanel } from ${JSON.stringify(join(import.meta.dir, "panel.tsx"))};
            export { TooltipProvider } from ${JSON.stringify(join(import.meta.dir, "../../ui/tooltip.tsx"))};
            export { selectTsxUiPreviewFile } from ${JSON.stringify(join(import.meta.dir, "model.ts"))};
          `,
        });

        mods.selectTsxUiPreviewFile(null);

        const fakeEditor = {
          service: {
            post: async () => ({}),
            requestJson,
          },
          openFile() {},
        } as unknown as EditorService;

        registerEditorUiSharedRuntime();
        const importSandboxDir = mkdtempSync(join(tmpdir(), "takten-sorted-esm-"));
        const importModule = async (moduleUrl: string) => {
          const urlPath = moduleUrl.split("?")[0] ?? moduleUrl;
          const bundleText = await (await fetch(`${origin}${urlPath}`)).text();
          const sharedJsxDev = await (
            await fetch(`${origin}/_editor/ui/preview/shared/jsx-dev-runtime.js`)
          ).text();
          const sharedUi = await (await fetch(`${origin}/_editor/ui/preview/shared/ui.js`)).text();
          writeFileSync(join(importSandboxDir, "shared-jsx-dev.mjs"), sharedJsxDev);
          writeFileSync(join(importSandboxDir, "shared-ui.mjs"), sharedUi);
          const rewritten = bundleText
            .replaceAll("/_editor/ui/preview/shared/jsx-dev-runtime.js", "./shared-jsx-dev.mjs")
            .replaceAll("/_editor/ui/preview/shared/ui.js", "./shared-ui.mjs");
          const entryPath = join(importSandboxDir, `entry-${Date.now()}-${Math.random()}.mjs`);
          writeFileSync(entryPath, rewritten);
          return import(entryPath);
        };
        const trackedCreateSession = async (
          presetId: import("./model").UiPreviewPresetId,
          safeAreaEnabled: boolean,
        ) => {
          const s = await createTestSession(presetId, safeAreaEnabled);
          sessions.push(s);
          return s;
        };

        root = createRoot(hostEl as unknown as Element);
        await act(async () => {
          root!.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: trackedCreateSession,
                importModule,
              }),
            ),
          );
        });
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && !hostEl.querySelector("[data-preview-pick-btn]")) {
          await flushUi();
        }

        // Auto-selects ZebraReady.tsx (hasPreview: true) rather than AlphaUnconfigured.tsx!
        expect(hostEl.querySelector("[data-preview-diagnostics]")?.textContent ?? null).toBeNull();
        expect(hostEl.querySelector("[data-preview-guidance]")?.textContent ?? null).toBeNull();
        expect(hostEl.querySelector("[data-ui-preview-viewport]")?.textContent).toContain("Zebra");

        // Verify Pick Mode arming & picking inside UiPreviewPanel
        const pickBtn = hostEl.querySelector("[data-preview-pick-btn]") as unknown as HTMLElement;
        expect(pickBtn).not.toBeNull();
        await act(async () => {
          pickBtn.click();
        });
        const pickOverlay = hostEl.querySelector(
          "[data-preview-pick-overlay]",
        ) as unknown as HTMLElement;
        expect(pickOverlay).not.toBeNull();
      } finally {
        try {
          if (root) {
            await act(async () => {
              root!.unmount();
            });
          }
        } catch {}
        for (const s of sessions) await s.dispose();
        await stop?.();
        await env.dispose();
        dom.cleanup();
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );

  test(
    "ViewModeSwitch offers Scene | UI | Code when uiPreview center panel is registered and cleanly toggles uiPreviewModeStore",
    async () => {
      const dom = installTestDom();
      (dom.doc as unknown as { head: unknown }).head = dom.doc.body;
      const hostEl = dom.doc.createElement("div");
      dom.doc.body.appendChild(hostEl);
      let root: Root | null = null;
      try {
        const { mods } = await compileEditorTestModule<{
          readonly ViewModeSwitch: typeof import("../../client/app").ViewModeSwitch;
          readonly CodeBridgeProvider: typeof import("../../client/code/context").CodeBridgeProvider;
          readonly EditorProvider: typeof import("../../client/hooks").EditorProvider;
          readonly Store: typeof import("../../client/store").Store;
          readonly uiPreviewModeStore: typeof import("../../client/uiMode").uiPreviewModeStore;
          readonly setUiPreviewWorkspaceActive: typeof import("../../client/uiMode").setUiPreviewWorkspaceActive;
        }>({
          resolveFrom: import.meta.dir,
          tsx: true,
          code: `
            export { ViewModeSwitch } from ${JSON.stringify(join(import.meta.dir, "../../client/app.tsx"))};
            export { CodeBridgeProvider } from ${JSON.stringify(join(import.meta.dir, "../../client/code/context.ts"))};
            export { EditorProvider } from ${JSON.stringify(join(import.meta.dir, "../../client/hooks.ts"))};
            export { Store } from ${JSON.stringify(join(import.meta.dir, "../../client/store.ts"))};
            export { uiPreviewModeStore, setUiPreviewWorkspaceActive } from ${JSON.stringify(join(import.meta.dir, "../../client/uiMode.ts"))};
          `,
        });

        mods.setUiPreviewWorkspaceActive(false);
        const modeStore = new mods.Store<{
          mode: "visual" | "code";
          tabs: readonly { readonly dirty: boolean }[];
        }>({
          mode: "visual",
          tabs: [],
        }) as unknown as {
          state: { mode: "visual" | "code"; tabs: readonly { readonly dirty: boolean }[] };
          subscribe: (fn: () => void) => () => void;
          setMode: (next: "visual" | "code") => void;
          set: (next: {
            mode: "visual" | "code";
            tabs: readonly { readonly dirty: boolean }[];
          }) => void;
        };
        modeStore.setMode = (next) => modeStore.set({ mode: next, tabs: [] });

        const extensions = new mods.Store({
          panels: [{ id: "uiPreview", area: "center" }],
        });
        const editor = {
          extensions,
          connection: new mods.Store({ status: { unsaved: [] as string[] } }),
          unfinished: new mods.Store({ files: new Map<string, string>() }),
          documentState: new mods.Store({
            file: "scenes/main.scene" as string | null,
            dirty: false,
          }),
          running: new mods.Store({ resolved: null }),
          codeFileState: new mods.Store({ dirty: false }),
        } as unknown as EditorService;

        const codeBridge = {
          store: modeStore,
          handoffCleanManagedTabs: async () => {},
          enterCodeMode: () => modeStore.setMode("code"),
        };

        root = createRoot(hostEl as unknown as Element);
        await act(async () => {
          root!.render(
            createElement(
              mods.EditorProvider,
              { value: editor },
              createElement(
                mods.CodeBridgeProvider,
                { value: codeBridge as never },
                createElement(mods.ViewModeSwitch, {}),
              ),
            ),
          );
        });

        const buttons = Array.from(hostEl.querySelectorAll("button")).map((b) =>
          b.textContent?.trim(),
        );
        expect(buttons).toEqual(["Scene", "UI", "Code"]);

        const uiBtn = Array.from(hostEl.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === "UI",
        ) as unknown as HTMLElement;
        await act(async () => {
          uiBtn.click();
        });
        expect(mods.uiPreviewModeStore.state.active).toBe(true);
        expect(modeStore.state.mode).toBe("visual");

        const sceneBtn = Array.from(hostEl.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === "Scene",
        ) as unknown as HTMLElement;
        await act(async () => {
          sceneBtn.click();
        });
        expect(mods.uiPreviewModeStore.state.active).toBe(false);

        await act(async () => {
          uiBtn.click();
        });
        expect(mods.uiPreviewModeStore.state.active).toBe(true);

        const codeBtn = Array.from(hostEl.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === "Code",
        ) as unknown as HTMLElement;
        await act(async () => {
          codeBtn.click();
        });
        expect(mods.uiPreviewModeStore.state.active).toBe(false);
        expect(modeStore.state.mode).toBe("code");
      } finally {
        try {
          if (root) {
            await act(async () => {
              root!.unmount();
            });
          }
        } catch {}
        dom.cleanup();
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );

  test("listUiPreviewFiles skips ignored dirs, deduplicates internal symlinks, and refuses symlink escapes (#5)", async () => {
    const { listUiPreviewFiles } = await import("../../uiRoutes");
    const root = join(tempRoot, "scan-bounds-proj");
    const outside = join(tempRoot, "scan-outside");
    createMinimalProject(root);
    mkdirSync(join(root, "dist/assets"), { recursive: true });
    mkdirSync(join(root, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(root, ".takten"), { recursive: true });
    mkdirSync(outside, { recursive: true });

    writeFileSync(join(root, "dist/DistLeak.tsx"), "export const preview = {};\n");
    writeFileSync(join(root, "node_modules/pkg/PkgScreen.tsx"), "export const preview = {};\n");
    writeFileSync(join(root, ".takten/GenUi.tsx"), "export const preview = {};\n");
    writeFileSync(
      join(root, "src/ui/RealScreen.tsx"),
      "export function RealScreen() { return null; }\nexport const preview = { component: RealScreen, states: { Default: {} } };\n",
    );
    writeFileSync(join(outside, "Secret.tsx"), "export const preview = {};\n");
    symlinkSync(join(root, "src/ui/RealScreen.tsx"), join(root, "src/ui/AliasScreen.tsx"));
    symlinkSync(join(outside, "Secret.tsx"), join(root, "src/ui/EscapeScreen.tsx"));

    const files = listUiPreviewFiles(root);
    expect(files.map((f) => f.path)).toEqual(["src/ui/RealScreen.tsx"]);
    expect(files[0]?.hasPreview).toBe(true);
  });

  test("portrait lifetime survives prepareFactory -> mountFactory, releases prior batch on hot-reload (#1), retries failed setup (#6), and clears revision/diagnostics (#7)", async () => {
    const { PixiRender } = await import("@takten/render-pixi");
    const { Render } = await import("@takten/render");

    // 1. Portrait lifetime across mount -> hot-reload -> cancelled prepare -> unmount
    const session = await createTestSession("desktop", true);
    const events: string[] = [];
    let seq = 0;
    const origGet = session.app.get.bind(session.app);
    const fakePixi = Object.create(PixiRender.prototype, {
      prefabPortraitCache: { value: {}, configurable: true },
      acquirePrefabPortrait: {
        value(req: { prefab?: { file?: string } }) {
          const id = ++seq;
          const label = `${req.prefab?.file ?? "p"}#${id}`;
          events.push(`acquire:${label}`);
          return {
            textureHandle: id,
            width: 64,
            height: 64,
            release: () => {
              events.push(`release:${label}`);
            },
          };
        },
        configurable: true,
      },
    });
    (session.app as unknown as { get: (k: unknown) => unknown }).get = (key: unknown) =>
      key === Render ? fakePixi : origGet(key as never);

    try {
      const ctx1 = session.createPreviewContext();
      const s1 = ctx1.createPortraitSource!();
      let mount1SawAcquireBeforeRelease = false;
      const r1 = s1.resolve({ prefab: { file: "a.prefab" } as never });
      expect(r1.status).toBe("ready");
      expect(events).toEqual(["acquire:a.prefab#1"]);

      const res1 = session.mountFactory(
        () => {
          mount1SawAcquireBeforeRelease = !events.includes("release:a.prefab#1");
          return jsxDEV(Text, { children: "P1" }, undefined, false, undefined, undefined);
        },
        "desktop",
        true,
        { mode: "mount", context: ctx1 },
      );
      expect(res1.ok).toBe(true);
      expect(mount1SawAcquireBeforeRelease).toBe(true);
      expect(events).toEqual(["acquire:a.prefab#1"]);

      // Hot-reload swaps incoming ctx2 portraits and releases ctx1 portraits after hotSwap!
      const ctx2 = session.createPreviewContext();
      const s2 = ctx2.createPortraitSource!();
      s2.resolve({ prefab: { file: "b.prefab" } as never });
      const res2 = session.mountFactory(
        () => jsxDEV(Text, { children: "P2" }, undefined, false, undefined, undefined),
        "desktop",
        true,
        { mode: "hot-reload", context: ctx2 },
      );
      expect(res2.ok).toBe(true);
      expect(events).toEqual(["acquire:a.prefab#1", "acquire:b.prefab#2", "release:a.prefab#1"]);

      // Cancelled/superseded context frees its portraits immediately without touching active mounted portraits.
      const ctxCancelled = session.createPreviewContext();
      ctxCancelled.createPortraitSource!().resolve({ prefab: { file: "c.prefab" } as never });
      session.releasePreviewContextPortraits(ctxCancelled);
      expect(events).toEqual([
        "acquire:a.prefab#1",
        "acquire:b.prefab#2",
        "release:a.prefab#1",
        "acquire:c.prefab#3",
        "release:c.prefab#3",
      ]);

      // Failed hot-reload rolls back keeping active P2 mounted & preserves b.prefab#2 while freeing incoming ctxHotFail portraits.
      const ctxHotFail = session.createPreviewContext();
      ctxHotFail.createPortraitSource!().resolve({ prefab: { file: "hotfail.prefab" } as never });
      const failHot = session.mountFactory(
        () => {
          throw new Error("boom hot-swap");
        },
        "desktop",
        true,
        { mode: "hot-reload", context: ctxHotFail },
      );
      expect(failHot.ok).toBe(false);
      expect(JSON.stringify(session.inspectTree())).toContain("P2");
      expect(events).not.toContain("release:b.prefab#2");
      expect(events).toContain("release:hotfail.prefab#4");

      // Failed mount after unmountHot bumps revision & clears tree & releases both batches (#7).
      const revBeforeFail = session.revision.state.revision;
      const ctxFail = session.createPreviewContext();
      ctxFail.createPortraitSource!().resolve({ prefab: { file: "d.prefab" } as never });
      const failMount = session.mountFactory(
        () => {
          throw new Error("boom mount");
        },
        "desktop",
        true,
        { mode: "mount", context: ctxFail },
      );
      expect(failMount.ok).toBe(false);
      expect(JSON.stringify(session.inspectTree())).not.toContain("P2");
      expect(session.inspectTree()[0]?.children ?? []).toEqual([]);
      expect(session.revision.state.revision).toBeGreaterThan(revBeforeFail);
      expect(events).toContain("release:b.prefab#2");
      expect(events).toContain("release:d.prefab#5");
    } finally {
      (session.app as unknown as { get: typeof origGet }).get = origGet;
      await session.dispose();
    }

    // 2. Async setup rejection is NOT permanently cached (#6).
    let setupCalls = 0;
    const mod = resolveTsxPreviewModule({
      preview: {
        async setup() {
          setupCalls += 1;
          if (setupCalls === 1) throw new Error("transient network error");
        },
        render: () =>
          jsxDEV(Text, { children: "Recovered" }, undefined, false, undefined, undefined),
      },
    });
    expect(mod.ok).toBe(true);
    if (!mod.ok) return;
    await expect(mod.states[0]!.prepareFactory({} as never)).rejects.toThrow(
      "transient network error",
    );
    const recoveredFactory = await mod.states[0]!.prepareFactory({} as never);
    expect(setupCalls).toBe(2);
    expect(typeof recoveredFactory).toBe("function");

    // 3. handleStateChange throwing inside prepareFactory releases incoming context portraits cleanly.
    const panelDom = installTestDom();
    (panelDom.doc as unknown as { head: unknown }).head = panelDom.doc.body;
    const panelHost = panelDom.doc.createElement("div");
    panelDom.doc.body.appendChild(panelHost);
    let panelRoot: Root | null = null;
    const panelSessions: TsxUiPreviewSession[] = [];
    const panelPortraitEvents: string[] = [];

    try {
      const { mods } = await compileEditorTestModule<{
        readonly UiPreviewPanel: typeof import("./panel").UiPreviewPanel;
        readonly TooltipProvider: (props: {
          readonly children: React.ReactNode;
        }) => React.ReactNode;
      }>({
        resolveFrom: import.meta.dir,
        tsx: true,
        code: `
          export { UiPreviewPanel } from ${JSON.stringify(join(import.meta.dir, "panel.tsx"))};
          export { TooltipProvider } from ${JSON.stringify(join(import.meta.dir, "../../ui/tooltip.tsx"))};
        `,
      });

      const fakePanelEditor = {
        service: {
          post: async () => ({ entries: [] }),
          requestJson: async (_m: "GET" | "POST", path: string) => {
            if (path === "/_editor/ui/preview/prepare") {
              return {
                ok: true,
                status: 200,
                text: "",
                data: {
                  ok: true,
                  file: "src/ui/PortraitStates.tsx",
                  moduleUrl: "/mod/portrait-states.js",
                  hash: "h-ps",
                  dependencies: ["src/ui/PortraitStates.tsx"],
                },
              };
            }
            return { ok: false, status: 404, text: "", data: null };
          },
        },
        openFile() {},
      } as unknown as EditorService;

      const trackedPanelSession = async (
        presetId: import("./model").UiPreviewPresetId = "desktop",
        safeAreaEnabled = true,
      ) => {
        const s = await createTestSession(presetId, safeAreaEnabled);
        const origSGet = s.app.get.bind(s.app);
        const sPixi = Object.create(PixiRender.prototype, {
          prefabPortraitCache: { value: {}, configurable: true },
          acquirePrefabPortrait: {
            value() {
              panelPortraitEvents.push("acquire:state-switch");
              return {
                textureHandle: 99,
                width: 64,
                height: 64,
                release: () => panelPortraitEvents.push("release:state-switch"),
              };
            },
            configurable: true,
          },
        });
        (s.app as unknown as { get: (k: unknown) => unknown }).get = (key: unknown) =>
          key === Render ? sPixi : origSGet(key as never);
        panelSessions.push(s);
        return s;
      };

      const portraitModule = {
        preview: {
          states: {
            Healthy: () =>
              jsxDEV(Text, { children: "Healthy" }, undefined, false, undefined, undefined),
            BrokenPrepare: (ctx: import("./model").UiPreviewContext) => {
              ctx.createPortraitSource?.().resolve({ prefab: { file: "x.prefab" } as never });
              throw new Error("state prepare exploded");
            },
          },
        },
      };

      panelRoot = createRoot(panelHost as unknown as Element);
      await act(async () => {
        panelRoot!.render(
          createElement(
            mods.TooltipProvider,
            null,
            createElement(mods.UiPreviewPanel, {
              editor: fakePanelEditor,
              createSession: trackedPanelSession,
              importModule: async () => portraitModule,
              initialFile: "src/ui/PortraitStates.tsx",
            }),
          ),
        );
      });
      await flushUi();

      const brokenBtn = panelHost.querySelector(
        '[data-preview-state-btn="BrokenPrepare"]',
      ) as unknown as HTMLElement;
      expect(brokenBtn).not.toBeNull();
      await act(async () => {
        brokenBtn.click();
      });
      await flushUi();

      expect(panelHost.querySelector("[data-preview-diagnostics]")?.textContent).toContain(
        "state prepare exploded",
      );
      expect(panelPortraitEvents).toEqual(["acquire:state-switch", "release:state-switch"]);
    } finally {
      try {
        if (panelRoot) {
          await act(async () => {
            panelRoot!.unmount();
          });
        }
      } catch {}
      for (const s of panelSessions) await s.dispose();
      panelDom.cleanup();
    }
  });

  test("TsxUiPreviewSession.make closes childScope and webPlatform on mid-init error (#2), gates input when hidden (#3), & AppBuilder.serviceBackend identifies Pixi without pixiUi (#4)", async () => {
    const { createApp } = await import("@takten/core");
    const { Render, headlessRender } = await import("@takten/render");
    const { pixiRender } = await import("@takten/render-pixi");
    const { transformPlugin } = await import("@takten/transform");
    const { assetsPlugin } = await import("@takten/assets");
    const { spritePlugin } = await import("@takten/sprite");

    // #4: serviceBackend distinguishes pixi vs headless so pixiRender without pixiUi still gets pixiUi/pixiText.
    const bPixi = createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(pixiRender());
    expect(bPixi.serviceBackend(Render)).toBe("pixi");
    expect(bPixi.has("render-pixi.ui")).toBe(false);

    const bHeadless = createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headlessRender());
    expect(bHeadless.serviceBackend(Render)).toBe("headless");

    // #2: TsxUiPreviewSession.make closes childScope and removes orphaned canvas when configure fails mid-init.
    const dom = installTestDom();
    (dom.doc as unknown as { head: unknown }).head = dom.doc.body;
    const rawContainer = dom.doc.createElement("div");
    dom.doc.body.appendChild(rawContainer);
    const container = rawContainer as unknown as HTMLElement;

    const winListeners = new Map<string, Set<(ev: unknown) => void>>();
    const winObj = globalThis.window as unknown as Record<string, unknown>;
    winObj.addEventListener = (
      type: string,
      fn: (ev: unknown) => void,
      opts?: { readonly signal?: AbortSignal },
    ) => {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
      opts?.signal?.addEventListener("abort", () => set.delete(fn), { once: true });
    };
    winObj.removeEventListener = (type: string, fn: (ev: unknown) => void) => {
      winListeners.get(type)?.delete(fn);
    };
    winObj.dispatchEvent = (ev: { readonly type: string }) => {
      for (const fn of Array.from(winListeners.get(ev.type) ?? [])) fn(ev);
      return true;
    };

    const hadWebGl2 = "WebGL2RenderingContext" in globalThis;
    const prevWebGl2 = (globalThis as Record<string, unknown>).WebGL2RenderingContext;
    const hadMatchMedia = "matchMedia" in globalThis;
    const prevMatchMedia = (globalThis as Record<string, unknown>).matchMedia;
    (globalThis as Record<string, unknown>).WebGL2RenderingContext =
      function WebGL2RenderingContext() {};
    const stubMatchMedia = () => ({
      matches: false,
      media: "",
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    });
    (globalThis as Record<string, unknown>).matchMedia = stubMatchMedia;
    (globalThis.window as unknown as Record<string, unknown>).matchMedia = stubMatchMedia;

    const origCreateElement = dom.doc.createElement.bind(dom.doc);
    (dom.doc as unknown as { createElement: (tag: string) => unknown }).createElement = (
      tag: string,
    ) => {
      const el = origCreateElement(tag) as unknown as Record<string, unknown>;
      if (tag === "canvas") {
        el.getContext = (type: string) => (type === "webgl2" ? {} : null);
      }
      return el;
    };

    try {
      const runPromise = <A, E>(eff: Effect.Effect<A, E, Scope.Scope>) =>
        Effect.runPromise(Effect.scoped(eff));
      let canvasAttachedBeforeFail = false;
      const failEditor = {
        service: {},
        project: {
          generatedFiles: [],
          subpackages: [],
          codeLoaders: {},
          game: {
            configure() {
              canvasAttachedBeforeFail =
                (container as unknown as Element).querySelectorAll("canvas").length > 0;
              return Effect.fail(new Error("simulated mid-init failure"));
            },
          },
        },
        registry: { list: () => [], nameLists: { scene: [], prefab: [] } },
        connection: {
          state: {
            assets: [],
            documents: [],
            data: new Map(),
            status: { unsaved: [], conflicts: [] },
          },
          subscribe: () => () => {},
        },
      } as unknown as EditorService;

      await expect(
        TsxUiPreviewSession.make(runPromise, {
          presetId: "desktop",
          safeAreaEnabled: true,
          editor: failEditor,
          container,
        }),
      ).rejects.toThrow("simulated mid-init failure");
      expect(canvasAttachedBeforeFail).toBe(true);
      expect((container as unknown as Element).querySelectorAll("canvas").length).toBe(0);
      expect(winListeners.get("keydown")?.size ?? 0).toBe(0);

      // #3: Live webPlatform input events reach preview when active and are gated when setRenderActive(false).
      const workingEditor = {
        service: {},
        project: {
          generatedFiles: [],
          subpackages: [],
          codeLoaders: {},
          game: {
            configure() {
              return Effect.succeed(
                createApp()
                  .use(transformPlugin)
                  .use(assetsPlugin)
                  .use(spritePlugin)
                  .use(headlessRender()),
              );
            },
          },
        },
        registry: { list: () => [], nameLists: { scene: [], prefab: [] } },
        connection: {
          state: {
            assets: [],
            documents: [],
            data: new Map(),
            status: { unsaved: [], conflicts: [] },
          },
          subscribe: () => () => {},
        },
      } as unknown as EditorService;

      const gatedSession = await TsxUiPreviewSession.make(runPromise, {
        presetId: "desktop",
        safeAreaEnabled: true,
        editor: workingEditor,
        container,
      });
      try {
        const keyCodes: string[] = [];
        const stopInput = gatedSession.ui.input.onEvent((ev) => {
          if (ev.type === "keydown") keyCodes.push(ev.code);
        });
        const fireKey = (code: string) =>
          (winObj.dispatchEvent as (ev: unknown) => boolean)({
            type: "keydown",
            key: code,
            code,
            repeat: false,
            shiftKey: false,
            ctrlKey: false,
            altKey: false,
            metaKey: false,
            preventDefault() {},
            stopPropagation() {},
          });

        fireKey("KeyA");
        gatedSession.setRenderActive(false);
        fireKey("Enter");
        gatedSession.setRenderActive(true);
        fireKey("KeyB");
        stopInput();
        expect(keyCodes).toEqual(["KeyA", "KeyB"]);
      } finally {
        await gatedSession.dispose();
      }
    } finally {
      if (hadWebGl2) {
        (globalThis as Record<string, unknown>).WebGL2RenderingContext = prevWebGl2;
      } else {
        delete (globalThis as Record<string, unknown>).WebGL2RenderingContext;
      }
      if (hadMatchMedia) {
        (globalThis as Record<string, unknown>).matchMedia = prevMatchMedia;
      } else {
        delete (globalThis as Record<string, unknown>).matchMedia;
      }
      dom.cleanup();
    }
  });

  test("Hidden UiPreviewPanel gates platform input during Play mode and cleanly releases/restores UI Inspector target (#3)", async () => {
    const dom = installTestDom();
    (dom.doc as unknown as { head: unknown }).head = dom.doc.body;
    const hostEl = dom.doc.createElement("div");
    dom.doc.body.appendChild(hostEl);
    let root: Root | null = null;

    const { mods } = await compileEditorTestModule<{
      readonly UiPreviewPanel: typeof import("./panel").UiPreviewPanel;
      readonly TooltipProvider: (props: { readonly children: React.ReactNode }) => React.ReactNode;
      readonly activePreviewUiStore: typeof import("./model").activePreviewUiStore;
      readonly setActivePreviewUiTarget: typeof import("./model").setActivePreviewUiTarget;
    }>({
      resolveFrom: import.meta.dir,
      tsx: true,
      code: `
        export { UiPreviewPanel } from ${JSON.stringify(join(import.meta.dir, "panel.tsx"))};
        export { TooltipProvider } from ${JSON.stringify(join(import.meta.dir, "../../ui/tooltip.tsx"))};
        export { activePreviewUiStore, setActivePreviewUiTarget } from ${JSON.stringify(join(import.meta.dir, "model.ts"))};
      `,
    });

    const sessions: TsxUiPreviewSession[] = [];
    const fakeEditor = {
      service: {
        post: async () => ({ entries: [] }),
        requestJson: async (_m: "GET" | "POST", path: string) => {
          if (path === "/_editor/ui/preview/files") {
            return {
              ok: true,
              status: 200,
              text: "",
              data: {
                files: [{ path: "src/ui/Screen.tsx", hasPreview: true, isUiFile: false }],
              },
            };
          }
          if (path === "/_editor/ui/preview/prepare") {
            return {
              ok: true,
              status: 200,
              text: "",
              data: {
                ok: true,
                file: "src/ui/Screen.tsx",
                moduleUrl: "/mod/screen.js",
                hash: "h1",
                dependencies: ["src/ui/Screen.tsx"],
              },
            };
          }
          return { ok: false, status: 404, text: "", data: null };
        },
      },
      openFile() {},
    } as unknown as EditorService;

    const importModule = async () => createHudModule("vHidden");
    const trackedCreateSession = async (
      presetId: import("./model").UiPreviewPresetId = "desktop",
      safeAreaEnabled = true,
    ) => {
      const s = await createTestSession(presetId, safeAreaEnabled);
      sessions.push(s);
      return s;
    };

    try {
      root = createRoot(hostEl as unknown as Element);
      const renderPanel = (hidden: boolean, file = "src/ui/Screen.tsx") =>
        act(async () => {
          root!.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: trackedCreateSession,
                importModule,
                initialFile: file,
                workspaceMode: true,
                hidden,
              }),
            ),
          );
        });

      await renderPanel(false);
      await flushUi();
      const firstTarget = mods.activePreviewUiStore.state.target;
      expect(firstTarget).not.toBeNull();

      // Switch away to Scene / Play mode (hidden = true): releases activePreviewUiStore!
      await renderPanel(true);
      expect(mods.activePreviewUiStore.state.target).toBeNull();

      // Simulate sibling .ui.tsx tab opening & closing while center panel is hidden.
      const sibling = {
        file: "src/ui/Other.ui.tsx",
        ui: firstTarget!.ui,
        uiPick: firstTarget!.uiPick,
        uiDebug: firstTarget!.uiDebug,
        revision: firstTarget!.revision,
        bumpRevision() {},
        isDisposed: () => false,
      };
      mods.setActivePreviewUiTarget(sibling);
      expect(mods.activePreviewUiStore.state.target).toBe(sibling);
      mods.setActivePreviewUiTarget(null);

      // Return to UI mode (hidden = false): re-publishes owned target cleanly!
      await renderPanel(false);
      expect(mods.activePreviewUiStore.state.target).toBe(firstTarget);
    } finally {
      try {
        if (root) {
          await act(async () => {
            root!.unmount();
          });
        }
      } catch {}
      for (const s of sessions) await s.dispose();
      dom.cleanup();
    }
  });

  test(
    "UiFilesSidebar groups by stripped directory without duplicate state pills, and UiPreviewPanel hides file dropdown when sidebar is visible",
    async () => {
      const dom = installTestDom();
      (dom.doc as unknown as { head: unknown }).head = dom.doc.body;
      const sidebarHost = dom.doc.createElement("div");
      const panelHost = dom.doc.createElement("div");
      dom.doc.body.appendChild(sidebarHost);
      dom.doc.body.appendChild(panelHost);
      const sidebarRoot = createRoot(sidebarHost as unknown as Element);
      const panelRoot = createRoot(panelHost as unknown as Element);

      const { mods } = await compileEditorTestModule<{
        readonly UiFilesSidebar: typeof import("./sidebar").UiFilesSidebar;
        readonly UiPreviewPanel: typeof import("./panel").UiPreviewPanel;
        readonly TooltipProvider: (props: {
          readonly children: React.ReactNode;
        }) => React.ReactNode;
        readonly uiPreviewFilesStore: typeof import("./model").uiPreviewFilesStore;
        readonly selectTsxUiPreviewFile: typeof import("./model").selectTsxUiPreviewFile;
        readonly registerInternalCodeOpener: typeof import("../../client/codeIntel").registerInternalCodeOpener;
        readonly Store: typeof import("../../client/store").Store;
      }>({
        resolveFrom: import.meta.dir,
        tsx: true,
        code: `
          export { UiFilesSidebar } from ${JSON.stringify(join(import.meta.dir, "sidebar.tsx"))};
          export { UiPreviewPanel } from ${JSON.stringify(join(import.meta.dir, "panel.tsx"))};
          export { TooltipProvider } from ${JSON.stringify(join(import.meta.dir, "../../ui/tooltip.tsx"))};
          export { uiPreviewFilesStore, selectTsxUiPreviewFile } from ${JSON.stringify(join(import.meta.dir, "model.ts"))};
          export { registerInternalCodeOpener } from ${JSON.stringify(join(import.meta.dir, "../../client/codeIntel.ts"))};
          export { Store } from ${JSON.stringify(join(import.meta.dir, "../../client/store.ts"))};
        `,
      });

      const openedLocations: Array<{ file: string; line?: number; column?: number }> = [];
      const stopOpener = mods.registerInternalCodeOpener((loc) => {
        openedLocations.push(loc);
      });

      const sessions: TsxUiPreviewSession[] = [];
      const workspaceStore = new mods.Store({
        away: new Set<string>(),
        floats: {} as Readonly<Record<string, string | undefined>>,
        regions: {
          left: { groups: [{ tabs: ["entities", "uiFiles"], shown: "uiFiles" }] },
          right: { groups: [{ tabs: ["uiInspector"], shown: "uiInspector" }] },
          bottom: {
            groups: [] as readonly { readonly tabs: readonly string[]; readonly shown?: string }[],
          },
        },
      });

      const fakeEditor = {
        attempt: (p: Promise<unknown>) => p,
        workspace: workspaceStore,
        service: {
          post: async () => ({ entries: [] }),
          requestJson: async (_m: "GET" | "POST", path: string, body?: { file?: string }) => {
            if (path === "/_editor/ui/preview/files") {
              return {
                ok: true,
                status: 200,
                text: "",
                data: {
                  files: [
                    { path: "src/game/lobby/heroSelect.tsx", hasPreview: true, isUiFile: false },
                    { path: "src/game/runOverlay.tsx", hasPreview: true, isUiFile: false },
                    {
                      path: "src/game/ui/screens/levelUpScreen.tsx",
                      hasPreview: true,
                      isUiFile: false,
                    },
                    { path: "src/game/ui/primitives.tsx", hasPreview: false, isUiFile: false },
                  ],
                },
              };
            }
            if (path === "/_editor/ui/preview/prepare") {
              return {
                ok: true,
                status: 200,
                text: "",
                data: {
                  ok: true,
                  file: body?.file ?? "src/game/lobby/heroSelect.tsx",
                  moduleUrl: "/mod/hero.js",
                  hash: "h-hero",
                  dependencies: [body?.file ?? "src/game/lobby/heroSelect.tsx"],
                },
              };
            }
            return { ok: false, status: 404, text: "", data: null };
          },
        },
        openFile() {},
      } as unknown as EditorService;

      const trackedCreateSession = async (
        presetId: import("./model").UiPreviewPresetId = "desktop",
        safeAreaEnabled = true,
      ) => {
        const s = await createTestSession(presetId, safeAreaEnabled);
        sessions.push(s);
        return s;
      };

      const winObj = globalThis.window as unknown as Record<string, unknown>;
      const hadKeyboardEvent = "KeyboardEvent" in winObj;
      const prevKeyboardEvent = winObj.KeyboardEvent;
      const hadFocusEvent = "FocusEvent" in winObj;
      const prevFocusEvent = winObj.FocusEvent;
      const hadPointerEvent = "PointerEvent" in winObj;
      const prevPointerEvent = winObj.PointerEvent;
      const hadMouseEvent = "MouseEvent" in winObj;
      const prevMouseEvent = winObj.MouseEvent;
      class TestKeyboardEvent {
        readonly type: string;
        readonly key: string;
        readonly bubbles: boolean;
        defaultPrevented = false;
        constructor(type: string, init?: { readonly key?: string; readonly bubbles?: boolean }) {
          this.type = type;
          this.key = init?.key ?? "";
          this.bubbles = init?.bubbles ?? false;
        }
        preventDefault() {
          this.defaultPrevented = true;
        }
        stopPropagation() {}
      }
      class TestFocusEvent {}
      class TestPointerEvent {}
      class TestMouseEvent {}
      winObj.KeyboardEvent = TestKeyboardEvent;
      winObj.FocusEvent = TestFocusEvent;
      winObj.PointerEvent = TestPointerEvent;
      winObj.MouseEvent = TestMouseEvent;

      try {
        mods.uiPreviewFilesStore.set({
          files: [
            { path: "src/game/lobby/heroSelect.tsx", hasPreview: true, isUiFile: false },
            { path: "src/game/runOverlay.tsx", hasPreview: true, isUiFile: false },
            { path: "src/game/ui/screens/levelUpScreen.tsx", hasPreview: true, isUiFile: false },
            { path: "src/game/ui/primitives.tsx", hasPreview: false, isUiFile: false },
          ],
        });
        mods.selectTsxUiPreviewFile("src/game/lobby/heroSelect.tsx");

        await act(async () => {
          sidebarRoot.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiFilesSidebar, { editor: fakeEditor }),
            ),
          );
          panelRoot.render(
            createElement(
              mods.TooltipProvider,
              null,
              createElement(mods.UiPreviewPanel, {
                editor: fakeEditor,
                createSession: trackedCreateSession,
                importModule: async () => createHudModule("vClean"),
                workspaceMode: true,
              }),
            ),
          );
        });
        await flushUi();

        // 1. Sidebar has NO state pills and groups cleanly by stripped directory ("lobby", "game", "ui/screens", "ui").
        expect(sidebarHost.querySelector("[data-ui-sidebar-states]")).toBeNull();
        expect(sidebarHost.querySelector("[data-ui-sidebar-state]")).toBeNull();
        const groupLabels = Array.from(sidebarHost.querySelectorAll("[data-ui-dir-group]")).map(
          (el) => el.getAttribute("data-ui-dir-group"),
        );
        expect(groupLabels).toEqual(["lobby", "game", "ui/screens", "ui"]);
        expect(sidebarHost.querySelector("[data-ui-other-section]")).not.toBeNull();

        // Rows render filename only (no repeated dir subtitle) with full path in title tooltip.
        const heroRow = sidebarHost.querySelector(
          '[data-ui-file-row="src/game/lobby/heroSelect.tsx"]',
        ) as unknown as HTMLElement;
        expect(heroRow).not.toBeNull();
        expect(heroRow.textContent?.trim()).toBe("heroSelect.tsx");
        expect(heroRow.querySelector("button")?.getAttribute("title")).toBe(
          "src/game/lobby/heroSelect.tsx",
        );

        // Collapsing "lobby" hides its file rows until re-expanded.
        const lobbyToggle = sidebarHost.querySelector(
          '[data-ui-dir-group="lobby"] button[aria-expanded]',
        ) as unknown as HTMLElement;
        expect(lobbyToggle.getAttribute("aria-expanded")).toBe("true");
        await act(async () => {
          lobbyToggle.click();
        });
        expect(lobbyToggle.getAttribute("aria-expanded")).toBe("false");
        expect(
          sidebarHost.querySelector('[data-ui-file-row="src/game/lobby/heroSelect.tsx"]'),
        ).toBeNull();
        await act(async () => {
          lobbyToggle.click();
        });
        expect(
          sidebarHost.querySelector('[data-ui-file-row="src/game/lobby/heroSelect.tsx"]'),
        ).not.toBeNull();

        // Clicking hover/focus-revealed Open in Code button opens the TSX file at line 1, column 1.
        const openCodeBtn = sidebarHost.querySelector(
          '[data-ui-file-open-code="src/game/lobby/heroSelect.tsx"]',
        ) as unknown as HTMLElement;
        expect(openCodeBtn).not.toBeNull();
        await act(async () => {
          openCodeBtn.click();
        });
        expect(openedLocations).toEqual([
          { file: "src/game/lobby/heroSelect.tsx", line: 1, column: 1 },
        ]);

        // Filtering keeps matching groups expanded and clicking group headers while filtering does not mutate collapsedGroups.
        const filterInput = sidebarHost.querySelector(
          'input[aria-label="Filter UI files"]',
        ) as unknown as HTMLInputElement;
        const setInput = (input: HTMLInputElement, value: string) => {
          const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
          input.value = value;
          const props = propsKey
            ? (input as unknown as Record<string, { readonly onChange?: (ev: unknown) => void }>)[
                propsKey
              ]
            : undefined;
          props?.onChange?.({ target: input, currentTarget: input });
        };
        await act(async () => {
          setInput(filterInput, "hero");
        });
        const filteredLobbyToggle = sidebarHost.querySelector(
          '[data-ui-dir-group="lobby"] button[aria-expanded]',
        ) as unknown as HTMLElement;
        await act(async () => {
          filteredLobbyToggle.click();
        });
        expect(filteredLobbyToggle.getAttribute("aria-expanded")).toBe("true");
        await act(async () => {
          setInput(filterInput, "");
        });
        expect(
          sidebarHost
            .querySelector('[data-ui-dir-group="lobby"] button[aria-expanded]')
            ?.getAttribute("aria-expanded"),
        ).toBe("true");

        // Distinct directories never merge when sharing a stripped display name (`src/game` vs `src/game/game`) or when commonPrefix is empty.
        await act(async () => {
          mods.uiPreviewFilesStore.set({
            files: [
              { path: "src/game/runOverlay.tsx", hasPreview: true, isUiFile: false },
              { path: "src/game/game/hud.tsx", hasPreview: true, isUiFile: false },
            ],
          });
        });
        expect(sidebarHost.querySelectorAll('[data-ui-dir-group="game"]').length).toBe(2);

        await act(async () => {
          mods.uiPreviewFilesStore.set({
            files: [
              { path: "src/game/ui/a.tsx", hasPreview: true, isUiFile: false },
              { path: "src/ui/b.tsx", hasPreview: true, isUiFile: false },
              { path: "app/c.tsx", hasPreview: true, isUiFile: false },
            ],
          });
        });
        expect(
          Array.from(sidebarHost.querySelectorAll("[data-ui-dir-group]")).map((el) =>
            el.getAttribute("data-ui-dir-group"),
          ),
        ).toEqual(["src/game/ui", "src/ui", "app"]);

        // 2. Center toolbar hides file selector when UI Screens sidebar is visible (any dock or away).
        expect(panelHost.querySelector('[aria-label="TSX UI file"]')).toBeNull();

        // Closing/switching away from UI Screens reveals compact file selector in center toolbar.
        await act(async () => {
          workspaceStore.set({
            away: new Set(),
            floats: {},
            regions: {
              left: { groups: [{ tabs: ["entities", "uiFiles"], shown: "entities" }] },
              right: { groups: [{ tabs: ["uiInspector"], shown: "uiInspector" }] },
              bottom: { groups: [] },
            },
          });
        });
        expect(panelHost.querySelector('[aria-label="TSX UI file"]')).not.toBeNull();

        // Moving UI Screens to right dock or away hides the fallback dropdown again.
        await act(async () => {
          workspaceStore.set({
            away: new Set(),
            floats: {},
            regions: {
              left: { groups: [{ tabs: ["entities"], shown: "entities" }] },
              right: { groups: [{ tabs: ["uiInspector", "uiFiles"], shown: "uiFiles" }] },
              bottom: { groups: [] },
            },
          });
        });
        expect(panelHost.querySelector('[aria-label="TSX UI file"]')).toBeNull();

        await act(async () => {
          workspaceStore.set({
            away: new Set(["uiFiles"]),
            floats: {},
            regions: {
              left: { groups: [{ tabs: ["entities"], shown: "entities" }] },
              right: { groups: [{ tabs: ["uiInspector"], shown: "uiInspector" }] },
              bottom: { groups: [] },
            },
          });
        });
        expect(panelHost.querySelector('[aria-label="TSX UI file"]')).toBeNull();

        // 3. Resolution menu has role="menu" around menuitemradio items and reconciles Custom dimensions on Escape & Enter.
        const presetMenuBtn = panelHost.querySelector(
          "[data-preview-preset-menu]",
        ) as unknown as HTMLElement;
        await act(async () => {
          presetMenuBtn.click();
        });
        expect(
          panelHost.ownerDocument.querySelector('[role="menu"][aria-label="Viewport Presets"]'),
        ).not.toBeNull();
        const customBtn = panelHost.ownerDocument.querySelector(
          '[data-preview-preset-btn="custom"]',
        ) as unknown as HTMLElement;
        await act(async () => {
          customBtn.click();
        });
        const widthInput = panelHost.ownerDocument.querySelector(
          "[data-preview-custom-width]",
        ) as unknown as HTMLInputElement;
        expect(widthInput).not.toBeNull();
        expect(
          panelHost
            .querySelector("[data-ui-preview-viewport]")
            ?.getAttribute("data-preview-preset"),
        ).toBe("custom");

        // Typing below-min width (80) and dismissing the popover with Escape reconciles both customSize and session.viewport to 160.
        await act(async () => {
          setInput(widthInput, "80");
        });
        await act(async () => {
          const escEv = new TestKeyboardEvent("keydown", { key: "Escape", bubbles: true });
          (escEv as unknown as { composedPath?: () => unknown[] }).composedPath = () => [
            dom.doc.body,
            dom.doc,
          ];
          (dom.doc.body as unknown as HTMLElement).dispatchEvent(escEv as unknown as Event);
        });
        expect(sessions[0]!.viewport.width).toBe(160);
        expect(
          panelHost.querySelector("[data-ui-preview-viewport]")?.getAttribute("data-preview-width"),
        ).toBe("160");

        // Reopening, typing 900, and pressing Enter commits 900 and closes popover.
        await act(async () => {
          presetMenuBtn.click();
        });
        const reopenedWidth = panelHost.ownerDocument.querySelector(
          "[data-preview-custom-width]",
        ) as unknown as HTMLInputElement;
        expect(reopenedWidth.value).toBe("160");
        await act(async () => {
          setInput(reopenedWidth, "900");
        });
        await act(async () => {
          const propsKey = Object.keys(reopenedWidth).find((key) =>
            key.startsWith("__reactProps$"),
          );
          const props = propsKey
            ? (
                reopenedWidth as unknown as Record<
                  string,
                  { readonly onKeyDown?: (ev: unknown) => void }
                >
              )[propsKey]
            : undefined;
          props?.onKeyDown?.({ key: "Enter" });
        });
        expect(sessions[0]!.viewport.width).toBe(900);
        expect(
          panelHost.querySelector("[data-ui-preview-viewport]")?.getAttribute("data-preview-width"),
        ).toBe("900");

        // Closing an open Custom popover via trigger toggle after typing out-of-range > 4096 also clamps cleanly.
        await act(async () => {
          presetMenuBtn.click();
        });
        const reopenedWidth2 = panelHost.ownerDocument.querySelector(
          "[data-preview-custom-width]",
        ) as unknown as HTMLInputElement;
        await act(async () => {
          setInput(reopenedWidth2, "5000");
        });
        await act(async () => {
          presetMenuBtn.click();
        });
        expect(sessions[0]!.viewport.width).toBe(4096);
        expect(
          panelHost.querySelector("[data-ui-preview-viewport]")?.getAttribute("data-preview-width"),
        ).toBe("4096");

        // Zoom menu wraps menuitemradio options inside role="menu".
        const zoomMenuBtn = panelHost.querySelector(
          "[data-preview-zoom-menu]",
        ) as unknown as HTMLElement;
        await act(async () => {
          zoomMenuBtn.click();
        });
        expect(
          panelHost.ownerDocument.querySelector('[role="menu"][aria-label="Preview Zoom"]'),
        ).not.toBeNull();
      } finally {
        if (hadKeyboardEvent) {
          winObj.KeyboardEvent = prevKeyboardEvent;
        } else {
          delete winObj.KeyboardEvent;
        }
        if (hadFocusEvent) {
          winObj.FocusEvent = prevFocusEvent;
        } else {
          delete winObj.FocusEvent;
        }
        if (hadPointerEvent) {
          winObj.PointerEvent = prevPointerEvent;
        } else {
          delete winObj.PointerEvent;
        }
        if (hadMouseEvent) {
          winObj.MouseEvent = prevMouseEvent;
        } else {
          delete winObj.MouseEvent;
        }
        stopOpener();
        try {
          await act(async () => {
            sidebarRoot.unmount();
            panelRoot.unmount();
          });
        } catch {}
        for (const s of sessions) await s.dispose();
        dom.cleanup();
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );
});
