import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import type { ClipDoc } from "@takten/animation/documents";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";

import type { EditorService } from "../client/editor";
import type { EditorProvider as EditorProviderType } from "../client/hooks";
import type {
  DropPreview as DropPreviewType,
  dropActionLabel as DropActionLabelType,
} from "../client/layout/dragPanel";
import type { Region as RegionType } from "../client/layout/regions";
import type { Drop } from "../client/layout/drop";
import type { Workspace } from "../client/layout/workspace";
import { Store } from "../client/store";
import type { ClipEditing as ClipEditingType } from "../plugins/animation/editing";
import type { AnimationPanel as AnimationPanelType } from "../plugins/animation/panel";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "./testBundle";
import type { Splitter as SplitterType } from "./splitter";
import { installTestDom, loadTestCreateRoot, type MiniDomNode } from "./testDomHarness";
import type { Timeline as TimelineType } from "./timeline";
import { xOf } from "./timelineScale";

interface CompiledMods {
  readonly Splitter: typeof SplitterType;
  readonly Timeline: typeof TimelineType;
  readonly DropPreview: typeof DropPreviewType;
  readonly dropActionLabel: typeof DropActionLabelType;
  readonly Region: typeof RegionType;
  readonly AnimationPanel: typeof AnimationPanelType;
  readonly ClipEditing: typeof ClipEditingType;
  readonly EditorProvider: typeof EditorProviderType;
}

let mods: CompiledMods;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  const uiDir = import.meta.dir;
  const menuShim: import("bun").BunPlugin = {
    name: "p1d-test-menu-shim",
    setup(build) {
      build.onResolve({ filter: /^@base-ui\/react\/(menu|context-menu)$/ }, (args) => ({
        path: args.path,
        namespace: "p1d-test-menu-shim",
      }));
      build.onLoad({ filter: /.*/, namespace: "p1d-test-menu-shim" }, (args) => {
        if (args.path === "@base-ui/react/context-menu") {
          return {
            loader: "js",
            contents: `
              import { createContext, cloneElement, isValidElement, useContext, useState } from "react";
              export const CtxMenuContext = createContext(null);
              export const ContextMenu = {
                Root({ children }) {
                  const [open, setOpen] = useState(false);
                  return React.createElement(CtxMenuContext.Provider, { value: { open, setOpen } }, children);
                },
                Trigger({ render }) {
                  const ctx = useContext(CtxMenuContext);
                  if (!isValidElement(render)) return null;
                  return cloneElement(render, {
                    onContextMenu: (ev) => {
                      render.props.onContextMenu?.(ev);
                      ctx?.setOpen(true);
                    },
                  });
                },
              };
            `
              .replace("React.createElement", "createElement")
              .replace('useState } from "react";', 'useState, createElement } from "react";'),
          };
        }
        return {
          loader: "js",
          contents: `
            import { createContext, cloneElement, createElement, isValidElement, useContext, useState } from "react";
            import { CtxMenuContext } from "@base-ui/react/context-menu";
            const MenuCtx = createContext(null);
            const RadioCtx = createContext(null);
            export const Menu = {
              Root({ open: controlledOpen, onOpenChange, children }) {
                const ctxMenu = useContext(CtxMenuContext);
                const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
                const open = controlledOpen !== undefined ? controlledOpen : (ctxMenu ? ctxMenu.open : uncontrolledOpen);
                const setOpen = (next) => {
                  onOpenChange?.(next);
                  if (controlledOpen === undefined) {
                    if (ctxMenu) ctxMenu.setOpen(next);
                    else setUncontrolledOpen(next);
                  }
                };
                return createElement(MenuCtx.Provider, { value: { open, setOpen } }, children);
              },
              Trigger({ render }) {
                const menu = useContext(MenuCtx);
                if (!isValidElement(render)) return null;
                return cloneElement(render, {
                  onClick: (ev) => {
                    render.props.onClick?.(ev);
                    menu?.setOpen(!menu.open);
                  },
                });
              },
              Portal({ children }) {
                const ctxMenu = useContext(CtxMenuContext);
                const menu = useContext(MenuCtx) ?? ctxMenu;
                return menu?.open ? children : null;
              },
              Positioner({ anchor, children }) {
                if (anchor?.getBoundingClientRect) anchor.getBoundingClientRect();
                return createElement("div", { "data-menu-positioner": "true" }, children);
              },
              Popup({ children }) {
                return createElement("div", { role: "menu" }, children);
              },
              Item({ disabled, onClick, children, ...rest }) {
                const ctxMenu = useContext(CtxMenuContext);
                const menu = useContext(MenuCtx) ?? ctxMenu;
                return createElement("button", {
                  type: "button",
                  role: "menuitem",
                  disabled,
                  ...rest,
                  onClick: (ev) => {
                    if (disabled) return;
                    onClick?.(ev);
                    menu?.setOpen(false);
                  },
                }, children);
              },
              Group({ children }) {
                return createElement("div", { role: "group" }, children);
              },
              GroupLabel({ children }) {
                return createElement("div", null, children);
              },
              RadioGroup({ value, onValueChange, children }) {
                return createElement(RadioCtx.Provider, { value: { value, onValueChange } }, children);
              },
              RadioItem({ value, closeOnClick, children, ...rest }) {
                const menu = useContext(MenuCtx);
                const radio = useContext(RadioCtx);
                return createElement("button", {
                  type: "button",
                  role: "menuitemradio",
                  "aria-checked": String(radio?.value === value),
                  ...rest,
                  onClick: () => {
                    radio?.onValueChange?.(value);
                    if (closeOnClick) menu?.setOpen(false);
                  },
                }, children);
              },
              RadioItemIndicator({ children }) {
                return createElement("span", null, children);
              },
              Separator() {
                return createElement("hr", null);
              },
            };
          `,
        };
      });
    },
  };
  ({ mods } = await compileEditorTestModule<CompiledMods>({
    resolveFrom: uiDir,
    plugins: [menuShim],
    code: `export { Splitter } from ${JSON.stringify(join(uiDir, "splitter.tsx"))};
export { Timeline } from ${JSON.stringify(join(uiDir, "timeline.tsx"))};
export { DropPreview, dropActionLabel } from ${JSON.stringify(join(uiDir, "..", "client", "layout", "dragPanel.tsx"))};
export { Region } from ${JSON.stringify(join(uiDir, "..", "client", "layout", "regions.tsx"))};
export { AnimationPanel } from ${JSON.stringify(join(uiDir, "..", "plugins", "animation", "panel.tsx"))};
export { ClipEditing } from ${JSON.stringify(join(uiDir, "..", "plugins", "animation", "editing.ts"))};
export { EditorProvider } from ${JSON.stringify(join(uiDir, "..", "client", "hooks.ts"))};\n`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

describe("Splitter double-click reset & DropPreview labels", () => {
  test("double-clicking Splitter resets pane size to clamped defaultValue", async () => {
    const { Splitter } = mods;
    const dom = installTestDom({
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 20,
        bottom: 300,
        width: 20,
        height: 300,
      }),
    });
    let root: Root | null = null;
    try {
      const changes: number[] = [];
      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(Splitter, {
            side: "left",
            label: "Left pane",
            value: 340,
            min: 200,
            max: 560,
            defaultValue: 200,
            onDrag: () => {},
            onChange: (next) => changes.push(next),
          }),
        );
      });

      const sep = container.querySelector('[role="separator"]')!;
      await act(async () => {
        sep.dispatchEvent({
          type: "dblclick",
          bubbles: true,
          cancelable: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(changes).toEqual([200]);

      // Respects clamping when defaultValue is outside [min, max].
      await act(async () => {
        root!.render(
          createElement(Splitter, {
            side: "right",
            label: "Right pane",
            value: 340,
            min: 240,
            max: 640,
            defaultValue: 180,
            onDrag: () => {},
            onChange: (next) => changes.push(next),
          }),
        );
      });
      await act(async () => {
        container.querySelector('[role="separator"]')!.dispatchEvent({
          type: "dblclick",
          bubbles: true,
          cancelable: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(changes).toEqual([200, 240]);

      // Small pointer jitter (<3px) before dblclick still resets to defaultValue.
      changes.length = 0;
      await act(async () => {
        root!.render(
          createElement(Splitter, {
            side: "left",
            label: "Left pane",
            value: 340,
            min: 200,
            max: 560,
            defaultValue: 200,
            onDrag: () => {},
            onChange: (next) => changes.push(next),
          }),
        );
      });
      const sepReset = container.querySelector('[role="separator"]') as MiniDomNode & {
        onpointermove?: ((ev: unknown) => void) | null;
        onlostpointercapture?: ((ev: unknown) => void) | null;
      };
      await act(async () => {
        sepReset.dispatchEvent({
          type: "pointerdown",
          pointerId: 1,
          button: 0,
          clientX: 100,
          clientY: 100,
          bubbles: true,
        });
        sepReset.onpointermove?.({ clientX: 102, clientY: 100 });
        sepReset.onlostpointercapture?.({});
      });
      await act(async () => {
        sepReset.dispatchEvent({
          type: "dblclick",
          bubbles: true,
          cancelable: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(changes).toEqual([342, 200]);

      // Real drag (>=3px) suppresses the immediate stray dblclick, while the next dblclick resets.
      changes.length = 0;
      await act(async () => {
        root!.render(
          createElement(Splitter, {
            side: "left",
            label: "Left pane",
            value: 340,
            min: 200,
            max: 560,
            defaultValue: 200,
            onDrag: () => {},
            onChange: (next) => changes.push(next),
          }),
        );
      });
      const sepDrag = container.querySelector('[role="separator"]') as MiniDomNode & {
        onpointermove?: ((ev: unknown) => void) | null;
        onlostpointercapture?: ((ev: unknown) => void) | null;
      };
      await act(async () => {
        sepDrag.dispatchEvent({
          type: "pointerdown",
          pointerId: 2,
          button: 0,
          clientX: 100,
          clientY: 100,
          bubbles: true,
        });
        sepDrag.onpointermove?.({ clientX: 140, clientY: 100 });
        sepDrag.onlostpointercapture?.({});
      });
      expect(changes).toEqual([380]);
      await act(async () => {
        sepDrag.dispatchEvent({
          type: "dblclick",
          bubbles: true,
          cancelable: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(changes).toEqual([380]);
      await act(async () => {
        sepDrag.dispatchEvent({
          type: "dblclick",
          bubbles: true,
          cancelable: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(changes).toEqual([380, 200]);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test("Region falls back cleanly when current preset name collides with Object.prototype", () => {
    const { Region, EditorProvider } = mods;
    const fakeWorkspace = Object.assign(
      new Store({
        current: "toString",
        sizing: null,
        layout: {
          regions: {
            left: { mode: "open", size: 280, sized: true, groups: [] },
            right: { mode: "open", size: 280, groups: [] },
            bottom: { mode: "open", size: 240, groups: [] },
          },
          floats: {},
          closed: [],
        },
        regions: {
          left: {
            size: 280,
            squeezed: false,
            hasTool: false,
            strip: null,
            groups: [{ index: 0, shown: "entities", tabs: ["entities"], share: 1 }],
          },
          right: { size: 280, squeezed: false, hasTool: false, strip: null, groups: [] },
          bottom: { size: 240, squeezed: false, hasTool: false, strip: null, groups: [] },
        },
      }),
      {
        limits: () => [200, 560] as const,
        panel: (id: string) => ({
          id,
          title: "Entities",
          icon: "entities",
          render: () => createElement("span", null, "Entities panel"),
        }),
      },
    ) as unknown as Workspace;
    const editor = {
      extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
    } as unknown as EditorService;

    const html = renderToStaticMarkup(
      createElement(
        EditorProvider,
        { value: editor },
        createElement(Region, { workspace: fakeWorkspace, side: "left" }),
      ),
    );
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-valuenow="280"');
  });

  test("DropPreview renders concise English action labels (Dock Left/Right/Bottom, Split, Tab)", () => {
    const { DropPreview, dropActionLabel } = mods;
    const cases: readonly { readonly drop: Drop; readonly label: string }[] = [
      {
        drop: {
          kind: "area",
          target: { side: "left", as: "new" },
          box: { left: 0, top: 0, width: 120, height: 400 },
        },
        label: "Dock Left",
      },
      {
        drop: {
          kind: "area",
          target: { side: "right", as: "new" },
          box: { left: 400, top: 0, width: 120, height: 400 },
        },
        label: "Dock Right",
      },
      {
        drop: {
          kind: "area",
          target: { side: "bottom", as: "new" },
          box: { left: 0, top: 300, width: 520, height: 120 },
        },
        label: "Dock Bottom",
      },
      {
        drop: {
          kind: "area",
          target: { side: "left", group: 0, as: "after" },
          box: { left: 0, top: 200, width: 200, height: 200 },
        },
        label: "Split",
      },
      {
        drop: {
          kind: "tab",
          target: { side: "bottom", group: 0, as: "tab", before: "console" },
          box: { left: 80, top: 304, width: 2, height: 22 },
        },
        label: "Tab",
      },
    ];

    for (const item of cases) {
      expect(dropActionLabel(item.drop)).toBe(item.label);
      const store = new Store({
        drag: { id: "entities", drop: item.drop, at: { x: 100, y: 100 } },
      });
      const fakeWorkspace = Object.assign(store, {
        panel: () => ({ id: "entities", title: "Entities", icon: "entities" }),
      }) as unknown as Workspace;
      const html = renderToStaticMarkup(createElement(DropPreview, { workspace: fakeWorkspace }));
      expect(html).toContain(item.label);
      expect(html).toContain("Entities");
    }
  });
});

describe("Timeline Loop / Snap / Fit controls & Alt+Drag keyframe clone", () => {
  function installTimelineDom() {
    return installTestDom({
      clientWidth: () => 500,
      clientHeight: () => 240,
      offsetHeight: () => 24,
      getBoundingClientRect: (el: MiniDomNode) => {
        if (el.hasAttribute("data-ruler")) {
          return { left: 0, top: 30, right: 500, bottom: 62, width: 500, height: 32 };
        }
        if (el.hasAttribute("data-keys")) {
          return { left: 0, top: 62, right: 500, bottom: 240, width: 500, height: 178 };
        }
        return { left: 0, top: 0, right: 500, bottom: 240, width: 500, height: 240 };
      },
      getContext: () =>
        new Proxy(
          {
            measureText: (text: string) => ({ width: text.length * 6 }),
          } as Record<string, unknown>,
          {
            get(target, prop) {
              if (prop in target) return target[prop as string];
              return () => {};
            },
            set(target, prop, value) {
              target[prop as string] = value;
              return true;
            },
          },
        ),
    });
  }

  test("Timeline exposes Loop, Snap, and Fit controls directly in its toolbar", async () => {
    const { Timeline } = mods;
    const dom = installTimelineDom();
    let root: Root | null = null;
    try {
      const seeks: { readonly seconds: number; readonly exact: boolean }[] = [];
      let loopState = false;
      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      root = createRoot(container as unknown as Element);

      const renderView = () =>
        createElement(Timeline, {
          label: "Test clip",
          rows: [{ id: "tracks/x", times: [0, 0.25] }],
          selected: new Map(),
          active: "tracks/x",
          time: 0,
          length: 1,
          stepDt: 0.1,
          words: {
            seconds: (v) => `${v}s`,
            steps: (v) => `${v}f`,
            at: (s) => `${s}s`,
          },
          headWidth: 160,
          toolbar: createElement(
            "button",
            {
              type: "button",
              "aria-pressed": loopState,
              onClick: () => {
                loopState = !loopState;
              },
            },
            loopState ? "Loop: On" : "Loop: Off",
          ),
          corner: createElement("span", null, "Transport"),
          menu: null,
          head: (row) => createElement("span", null, row.id),
          onSeek: (seconds, exact) => seeks.push({ seconds, exact }),
          onActivate: () => {},
          onSelect: () => {},
          onAdd: () => {},
          onDragKeys: () => null,
          onDragLength: () => null,
          onKeyDown: () => {},
        });

      await act(async () => {
        root!.render(renderView());
      });

      const toolbar = container.querySelector('[role="toolbar"]')!;
      expect(toolbar).not.toBeNull();
      expect(toolbar.getAttribute("aria-label")).toBe("Timeline controls");
      const buttons = toolbar.querySelectorAll("button");
      const loopBtn = buttons.find((b) => b.textContent.includes("Loop:"))!;
      const snapBtn = buttons.find((b) => b.textContent.includes("Snap"))!;
      const fitBtn = buttons.find((b) => b.textContent.includes("Fit"))!;
      expect(loopBtn).toBeDefined();
      expect(snapBtn).toBeDefined();
      expect(fitBtn).toBeDefined();

      // Zoom in with '+' key then click Fit -> restores fitted scale and start=0.
      const app = container.querySelector('[role="application"]')!;
      const fittedScale = Number(app.getAttribute("data-scale"));
      await act(async () => {
        app.dispatchEvent({
          type: "keydown",
          key: "+",
          shiftKey: false,
          altKey: false,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(Number(app.getAttribute("data-scale"))).toBeGreaterThan(fittedScale);
      await act(async () => {
        fitBtn.click();
      });
      expect(Number(app.getAttribute("data-scale"))).toBeCloseTo(fittedScale, 4);
      expect(Number(app.getAttribute("data-start"))).toBe(0);

      // Toggle Snap off -> seeking on ruler uses 0.001s precision instead of 0.1s stepDt.
      expect(snapBtn.getAttribute("aria-pressed")).toBe("true");
      await act(async () => {
        snapBtn.click();
      });
      expect(snapBtn.getAttribute("aria-pressed")).toBe("false");
      const ruler = container.querySelector("[data-ruler]")!;
      const targetX = xOf({ start: 0, scale: fittedScale }, 0.234);
      await act(async () => {
        ruler.dispatchEvent({
          type: "pointerdown",
          pointerId: 1,
          button: 0,
          clientX: targetX,
          clientY: 40,
          shiftKey: false,
          altKey: false,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
        ruler.dispatchEvent({
          type: "pointerup",
          pointerId: 1,
          button: 0,
          clientX: targetX,
          clientY: 40,
          bubbles: true,
        });
      });
      expect(seeks.length).toBeGreaterThan(0);
      expect(seeks.at(-1)!.seconds).toBeCloseTo(0.234, 2);

      // Click Loop button.
      await act(async () => {
        loopBtn.click();
      });
      expect(loopState).toBe(true);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test("Alt+Drag in AnimationPanel Timeline clones keyframes without deleting originals in one atomic undoable step", async () => {
    const { AnimationPanel, ClipEditing, EditorProvider } = mods;
    const dom = installTimelineDom();
    let root: Root | null = null;
    try {
      const clipPath = "strike.clip.json";
      const clipFile = `assets/${clipPath}`;
      const sceneFile = "scenes/main.scene";
      const initialDoc: ClipDoc = {
        length: 0.5,
        tracks: {
          "Transform2D.x": { keys: { 0: 0, 0.1: 10 } },
        },
      };
      const sendAllCalls: { readonly label: string; readonly commands: readonly unknown[] }[] = [];
      const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(transform);
      const dataStore = new Store({
        documents: new Map(),
        data: new Map([[clipFile, initialDoc]]),
        assets: [],
      });
      const editor = {
        connection: dataStore,
        ui: new Store({ file: sceneFile, selection: ["hero"], propertySearch: "" }),
        running: new Store({}),
        view: new Store({ current: { app: { stepDt: 0.1, tryGet: () => undefined } } }),
        extensions: new Store({
          panels: [],
          fileKinds: [{ suffix: ".clip.json", isPicture: false }],
          icons: [],
          dataFiles: [],
          actions: [],
        }),
        pose: new Store({ wanted: null }),
        registry,
        project: { animationEvents: [] },
        document: {
          kind: "ok",
          file: sceneFile,
          live: false,
          resolved: {
            entities: new Map([
              [
                "hero",
                {
                  id: "hero",
                  parent: null,
                  components: { AnimationPlayer: { clip: clipPath } },
                  inherited: null,
                },
              ],
            ]),
          },
        },
        sourceDocument: () => ({
          entities: new Map([
            [
              "hero",
              {
                id: "hero",
                parent: null,
                components: { AnimationPlayer: { clip: clipPath } },
                inherited: null,
              },
            ],
          ]),
        }),
        assetFileOf: (name: string) => `assets/${name}`,
        assetPathOf: (f: string) => f.replace(/^assets\//, ""),
        activePose: null,
        wantedPose: null,
        showPose: () => {},
        select: () => {},
        report: () => {},
        sendAll: async (label: string, commands: readonly unknown[]) => {
          sendAllCalls.push({ label, commands });
          return true;
        },
      } as unknown as EditorService;

      const editing = new ClipEditing(editor);
      editing.state.set({ open: true, file: sceneFile, root: "hero", clip: clipPath });

      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(AnimationPanel, { editing }),
          ),
        );
      });

      const app = container.querySelector('[role="application"]')!;
      const grid = container.querySelector("[data-keys]")!;
      const view = {
        start: Number(app.getAttribute("data-start")),
        scale: Number(app.getAttribute("data-scale")),
      };
      const startX = xOf(view, 0.1);
      const targetX = xOf(view, 0.3);

      // Alt+Drag key at 0.1s -> 0.3s (row index 1: group header at 0..24, property track at 24..48).
      await act(async () => {
        grid.dispatchEvent({
          type: "pointerdown",
          pointerId: 7,
          button: 0,
          clientX: startX,
          clientY: 62 + 30,
          shiftKey: false,
          altKey: true,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
          preventDefault() {},
          stopPropagation() {},
        });
        grid.dispatchEvent({
          type: "pointermove",
          pointerId: 7,
          button: 0,
          clientX: targetX,
          clientY: 62 + 30,
          shiftKey: false,
          altKey: true,
          metaKey: false,
          ctrlKey: false,
          bubbles: true,
        });
        grid.dispatchEvent({
          type: "pointerup",
          pointerId: 7,
          button: 0,
          clientX: targetX,
          clientY: 62 + 30,
          bubbles: true,
        });
      });

      expect(sendAllCalls).toHaveLength(1);
      expect(sendAllCalls[0]!.label).toBe("clip.insertKey");
      expect(sendAllCalls[0]!.commands).toEqual([
        {
          name: "clip.insertKey",
          input: {
            file: clipFile,
            key: { section: "tracks", id: "Transform2D.x", time: 0.3 },
            value: 10,
          },
        },
      ]);
      // Original key at 0.1 was not deleted!
      expect(
        (dataStore.state.data.get(clipFile) as ClipDoc).tracks?.["Transform2D.x"]?.keys,
      ).toEqual({
        0: 0,
        0.1: 10,
      });

      // Verify Loop button directly inside AnimationPanel toolbar cycles Loop: Off -> Loop: On.
      const panelToolbar = container.querySelector('[role="toolbar"]')!;
      const loopBtn = panelToolbar
        .querySelectorAll("button")
        .find((b) => b.textContent.includes("Loop:"))!;
      expect(loopBtn.textContent).toContain("Loop: Off");
      await act(async () => {
        loopBtn.click();
      });
      expect(sendAllCalls).toHaveLength(2);
      expect(sendAllCalls[1]!.label).toBe("clip.loop");
      expect(sendAllCalls[1]!.commands).toEqual([
        { name: "data.set", input: { file: clipFile, path: ["loop"], value: "loop" } },
      ]);

      // Mounted easing context menu opens via Easing item, applies setEase, and closes when easeInfo becomes null.
      const prevDOMRect = (globalThis as { DOMRect?: unknown }).DOMRect;
      (globalThis as { DOMRect?: unknown }).DOMRect = {
        fromRect: (r?: { x?: number; y?: number; width?: number; height?: number }) => ({
          left: r?.x ?? 0,
          top: r?.y ?? 0,
          right: (r?.x ?? 0) + (r?.width ?? 0),
          bottom: (r?.y ?? 0) + (r?.height ?? 0),
          width: r?.width ?? 0,
          height: r?.height ?? 0,
          x: r?.x ?? 0,
          y: r?.y ?? 0,
        }),
      };
      try {
        await act(async () => {
          editing.select([{ section: "tracks", id: "Transform2D.x", time: 0 }]);
        });
        await act(async () => {
          grid.dispatchEvent({
            type: "contextmenu",
            clientX: 120,
            clientY: 90,
            bubbles: true,
            cancelable: true,
            preventDefault() {},
            stopPropagation() {},
          });
        });
        const menuItems = dom.doc.querySelectorAll('[role="menuitem"]');
        const easingTrigger = menuItems.find((el) => el.textContent.includes("Easing"))!;
        expect(easingTrigger).toBeDefined();
        await act(async () => {
          easingTrigger!.click();
        });
        const stepItem = dom.doc
          .querySelectorAll('[role="menuitemradio"]')
          .find((el) => el.textContent.includes("Step"));
        expect(stepItem).toBeDefined();
        await act(async () => {
          stepItem!.click();
        });
        expect(sendAllCalls).toHaveLength(3);
        expect(sendAllCalls[2]!.label).toBe("clip.ease");
        expect(dom.doc.querySelector('[role="menuitemradio"]')).toBeNull();

        // Re-open easing submenu then clear selection so easeInfo becomes null -> MenuAt closes cleanly.
        await act(async () => {
          grid.dispatchEvent({
            type: "contextmenu",
            clientX: 120,
            clientY: 90,
            bubbles: true,
            cancelable: true,
            preventDefault() {},
            stopPropagation() {},
          });
        });
        const easingTriggerAgain = dom.doc
          .querySelectorAll('[role="menuitem"]')
          .find((el) => el.textContent.includes("Easing"))!;
        await act(async () => {
          easingTriggerAgain.click();
        });
        expect(dom.doc.querySelector('[role="menuitemradio"]')).not.toBeNull();
        await act(async () => {
          editing.select([]);
        });
        expect(dom.doc.querySelector('[role="menuitemradio"]')).toBeNull();
      } finally {
        if (prevDOMRect === undefined) {
          Reflect.deleteProperty(globalThis, "DOMRect");
        } else {
          (globalThis as { DOMRect?: unknown }).DOMRect = prevDOMRect;
        }
      }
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
