import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";

import { compileEditorTestModule } from "./testBundle";
import {
  cssRulesForClasses,
  installTestDom,
  loadTestCreateRoot,
  type MiniDomNode,
} from "./testDomHarness";
import type { Timeline as TimelineType, TimelineDrag, TimelineKey, TimelineRow } from "./timeline";

interface CompiledTimelineMods {
  readonly Timeline: typeof TimelineType;
  readonly css: string;
}

let mods: CompiledTimelineMods;
let createRoot: typeof import("react-dom/client").createRoot;

async function ensureCompiled(): Promise<CompiledTimelineMods> {
  if (mods) return mods;
  createRoot = await loadTestCreateRoot();
  const uiDir = import.meta.dir;
  const { mods: imported, css } = await compileEditorTestModule<Omit<CompiledTimelineMods, "css">>({
    resolveFrom: uiDir,
    code: `export { Timeline } from ${JSON.stringify(join(uiDir, "timeline.tsx"))};\n`,
  });
  mods = { ...imported, css };
  return mods;
}

interface DrawRecord {
  readonly translates: Array<readonly [number, number]>;
  readonly fillRects: Array<{
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly fillStyle: string;
  }>;
  readonly moveTos: Array<{
    readonly x: number;
    readonly y: number;
    readonly tx: number;
    readonly ty: number;
  }>;
}

function installTimelineDom(viewportHeight: number, rulerWidth: number) {
  const canvasRecords = new WeakMap<MiniDomNode, DrawRecord>();

  const dom = installTestDom({
    clientWidth: (el) => {
      if (el.hasAttribute("data-ruler") || el.hasAttribute("data-keys")) return rulerWidth;
      if (el.querySelector("[data-keys]")) return rulerWidth;
      return 100 + rulerWidth;
    },
    clientHeight: (el) => {
      if (el.hasAttribute("data-ruler")) return 32;
      return viewportHeight;
    },
    offsetHeight: () => 26,
    getBoundingClientRect: (el) => {
      if (el.hasAttribute("data-ruler")) {
        return {
          left: 100,
          top: 8,
          right: 100 + rulerWidth,
          bottom: 40,
          width: rulerWidth,
          height: 32,
        };
      }
      if (el.hasAttribute("data-keys")) {
        return {
          left: 100,
          top: 40,
          right: 100 + rulerWidth,
          bottom: 40 + viewportHeight,
          width: rulerWidth,
          height: viewportHeight,
        };
      }
      return {
        left: 0,
        top: 40,
        right: 100 + rulerWidth,
        bottom: 40 + viewportHeight,
        width: 100 + rulerWidth,
        height: viewportHeight,
      };
    },
    getComputedStyle: (el) => {
      const parent = el.parentNode;
      const idx = parent ? parent.children.indexOf(el) : 0;
      return {
        fontSize: "12px",
        fontFamily: "sans-serif",
        color: `rgb(${Math.max(1, idx) * 20}, 120, 180)`,
      };
    },
    getContext: (el, kind) => {
      if (el.tagName?.toLowerCase() !== "canvas" || kind !== "2d") return null;
      let record = canvasRecords.get(el);
      if (!record) {
        record = { translates: [], fillRects: [], moveTos: [] };
        canvasRecords.set(el, record);
      }
      record.translates.length = 0;
      record.fillRects.length = 0;
      record.moveTos.length = 0;
      let tx = 0;
      let ty = 0;
      const stack: Array<readonly [number, number]> = [];
      const ctx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        font: "",
        textBaseline: "alphabetic",
        setTransform() {
          tx = 0;
          ty = 0;
        },
        clearRect() {},
        save() {
          stack.push([tx, ty]);
        },
        restore() {
          const prev = stack.pop();
          if (prev) [tx, ty] = prev;
        },
        translate(dx: number, dy: number) {
          tx += dx;
          ty += dy;
          record.translates.push([dx, dy]);
        },
        beginPath() {},
        closePath() {},
        moveTo(x: number, y: number) {
          record.moveTos.push({ x, y, tx, ty });
        },
        lineTo() {},
        roundRect() {},
        fill() {},
        stroke() {},
        fillRect(x: number, y: number, w: number, h: number) {
          record.fillRects.push({
            x,
            y,
            w,
            h,
            fillStyle: String(ctx.fillStyle),
          });
        },
        fillText() {},
        measureText(str: string) {
          return { width: str.length * 6 };
        },
      };
      return ctx;
    },
  });

  return {
    ...dom,
    getCanvasRecord(canvas: MiniDomNode): DrawRecord | undefined {
      return canvasRecords.get(canvas);
    },
  };
}

function makeRows(): TimelineRow[] {
  return [
    { id: "cat-a", times: [0.5], summary: true },
    { id: "child-1", times: [0.5] },
    { id: "child-2", times: [0.25, 0.75] },
    { id: "child-3", times: [0.4] },
    { id: "child-4", times: [0.6] },
    { id: "child-5", times: [0.8] },
    { id: "child-6", times: [0.9] },
    { id: "child-7", times: [0.1] },
    { id: "child-8", times: [0.3] },
    { id: "cat-b", times: [0.7], summary: true },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `child-b${i + 1}`,
      times: [0.2 + i * 0.05],
    })),
  ];
}

function makePointerEvent(
  type: "pointerdown" | "pointermove" | "pointerup" | "lostpointercapture" | "keydown" | "keyup",
  clientX: number,
  clientY: number,
  extra: Record<string, unknown> = {},
) {
  return {
    type,
    pointerId: 1,
    button: 0,
    clientX,
    clientY,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    ...extra,
  };
}

test("adjacent shot spans select their own start, including the first pixel of a cut", async () => {
  const { Timeline } = await ensureCompiled();
  const dom = installTimelineDom(104, 224);
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const selected: number[] = [];
  try {
    await act(async () => {
      root.render(
        createElement(Timeline, {
          label: "Sequence",
          rows: [
            {
              id: "cuts",
              times: [0, 1],
              spans: [
                { start: 0, end: 1, label: "Wide" },
                { start: 1, end: 2, label: "Close" },
              ],
            },
          ],
          selected: new Map(),
          active: null,
          time: 0,
          length: 2,
          stepDt: 1 / 24,
          words: { seconds: String, steps: String, at: String },
          headWidth: 100,
          corner: null,
          menu: null,
          head: () => "Shots",
          onSeek() {},
          onActivate() {},
          onSelect: (keys) => selected.push(...keys.map((key) => key.time)),
          onAdd() {},
          onDragKeys: () => null,
          onKeyDown() {},
        }),
      );
    });
    const grid = container.querySelector("[data-keys]")!;
    const app = container.querySelector('[role="application"]')!;
    const scale = Number(app.getAttribute("data-scale"));
    const box = grid.getBoundingClientRect();
    for (const at of [0.5, 1, 1.5]) {
      const x = box.left + 12 + scale * at;
      await act(async () => {
        grid.dispatchEvent(makePointerEvent("pointerdown", x, box.top + 12));
        grid.dispatchEvent(makePointerEvent("pointerup", x, box.top + 12));
      });
    }
    expect(selected).toEqual([0, 1, 1]);
  } finally {
    await act(async () => root.unmount());
    dom.cleanup();
  }
});

describe("Timeline pinned category geometry & fold-button focus", () => {
  test("pins only left track-label cell and preserves fold-button DOM node & focus across pin, overscan, category handoff, and unpin", async () => {
    const { Timeline, css } = await ensureCompiled();
    const dom = installTimelineDom(104, 200);
    let root: Root | null = null;
    try {
      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      root = createRoot(container as unknown as Element);

      const rows = makeRows();
      await act(async () => {
        root!.render(
          createElement(Timeline, {
            label: "Timeline",
            rows,
            selected: new Map(),
            active: null,
            time: 0,
            length: 1,
            stepDt: 0.05,
            words: {
              seconds: (v) => `${v}s`,
              steps: (v) => v,
              at: (s) => `${s.toFixed(2)}s`,
            },
            headWidth: 140,
            corner: createElement("span", null, "Tracks"),
            menu: createElement("div"),
            head: (row) =>
              row.summary
                ? createElement("button", { type: "button", "data-fold": row.id }, `Fold ${row.id}`)
                : createElement("span", null, row.id),
            onSeek() {},
            onActivate() {},
            onSelect() {},
            onAdd() {},
            onDragKeys: () => null,
            onDragLength: () => null,
            onKeyDown() {},
          }),
        );
      });

      const grid = container.querySelector("[data-keys]")!;
      const scroller = grid.parentNode!.parentNode!;
      const rowTop = (row: MiniDomNode) => row.style.getPropertyValue("--x-top");
      const initialRow = container.querySelector('[data-row="cat-a"]')!;
      const initialFold = container.querySelector('[data-fold="cat-a"]')!;
      expect(initialRow.hasAttribute("data-sticky-category")).toBe(false);
      expect(rowTop(initialRow)).toBe("0px");

      // Pin/unpin must happen inside the left label column only, never inside the right-hand canvas container.
      expect(grid.querySelector("[data-sticky-category]")).toBeNull();
      expect(grid.querySelector('[data-row="cat-a"]')).toBeNull();

      await act(async () => {
        initialFold.focus();
      });
      expect(dom.doc.activeElement).toBe(initialFold);

      // Scroll partially past cat-a: cat-a pins at contentTop = 10px with the exact same DOM node & focus.
      await act(async () => {
        scroller.scrollTop = 10;
        scroller.dispatchEvent({ type: "scroll", bubbles: false });
      });
      const pinnedRow = container.querySelector('[data-row="cat-a"]')!;
      const pinnedFold = container.querySelector('[data-fold="cat-a"]')!;
      expect(pinnedRow).toBe(initialRow);
      expect(pinnedFold).toBe(initialFold);
      expect(dom.doc.activeElement).toBe(initialFold);
      expect(pinnedRow.hasAttribute("data-sticky-category")).toBe(true);
      expect(rowTop(pinnedRow)).toBe("10px");
      const stickyCss = cssRulesForClasses(css, pinnedRow.className);
      expect(stickyCss).toContain("z-index:2");
      expect(stickyCss).toContain("background-color:");

      // Scroll far past overscan (4 rows = 104px, viewport = 104px): rangeExtractor keeps cat-a pinned & focused.
      await act(async () => {
        scroller.scrollTop = 156;
        scroller.dispatchEvent({ type: "scroll", bubbles: false });
      });
      expect(container.querySelector('[data-row="cat-a"]')).toBe(initialRow);
      expect(container.querySelector('[data-fold="cat-a"]')).toBe(initialFold);
      expect(dom.doc.activeElement).toBe(initialFold);
      expect(rowTop(initialRow)).toBe("156px");

      // Scroll into push-up zone near cat-b (top 234): contentTop clamps to 234 - 26 = 208px.
      await act(async () => {
        scroller.scrollTop = 220;
        scroller.dispatchEvent({ type: "scroll", bubbles: false });
      });
      expect(container.querySelector('[data-row="cat-a"]')).toBe(initialRow);
      expect(dom.doc.activeElement).toBe(initialFold);
      expect(rowTop(initialRow)).toBe("208px");

      // Category handoff (Must-Fix #1): scroll past cat-b start (234px) to 235px and deeper to 320px.
      // cat-b becomes the sole sticky category header while cat-a stays mounted offscreen at top:0px holding focus.
      for (const handoffTop of [235, 320] as const) {
        await act(async () => {
          scroller.scrollTop = handoffTop;
          scroller.dispatchEvent({ type: "scroll", bubbles: false });
        });
        const stickyCatB = container.querySelector('[data-row="cat-b"]')!;
        expect(stickyCatB).not.toBeNull();
        expect(stickyCatB.hasAttribute("data-sticky-category")).toBe(true);
        expect(rowTop(stickyCatB)).toBe(`${handoffTop}px`);
        expect(initialRow.hasAttribute("data-sticky-category")).toBe(false);
        expect(rowTop(initialRow)).toBe("0px");
        expect(container.querySelector('[data-row="cat-a"]')).toBe(initialRow);
        expect(container.querySelector('[data-fold="cat-a"]')).toBe(initialFold);
        expect(dom.doc.activeElement).toBe(initialFold);
      }

      // Scroll back to 0: unpins smoothly while keeping the same row & focused fold button.
      await act(async () => {
        scroller.scrollTop = 0;
        scroller.dispatchEvent({ type: "scroll", bubbles: false });
      });
      expect(container.querySelector('[data-row="cat-a"]')).toBe(initialRow);
      expect(container.querySelector('[data-fold="cat-a"]')).toBe(initialFold);
      expect(dom.doc.activeElement).toBe(initialFold);
      expect(initialRow.hasAttribute("data-sticky-category")).toBe(false);
      expect(rowTop(initialRow)).toBe("0px");

      // Blurring release path: moving focus away lets cat-a unmount once scrolled past cat-b.
      await act(async () => {
        initialFold.blur();
      });
      expect(dom.doc.activeElement).toBe(dom.doc.body);
      await act(async () => {
        scroller.scrollTop = 320;
        scroller.dispatchEvent({ type: "scroll", bubbles: false });
      });
      expect(container.querySelector('[data-row="cat-a"]')).toBeNull();
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  test("shares exact visible geometry across drawRows canvas output, pointer click/drag, and box selection while category is pinned", async () => {
    const { Timeline } = await ensureCompiled();
    const dom = installTimelineDom(104, 200);
    let root: Root | null = null;
    try {
      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      root = createRoot(container as unknown as Element);

      const activated: string[] = [];
      const selections: Array<{ keys: readonly TimelineKey[]; how: string }> = [];
      const dragged: Array<{ op: "move" | "commit" | "bail"; value?: number }> = [];
      const dragHandle: TimelineDrag = {
        move: (seconds) => dragged.push({ op: "move", value: seconds }),
        scale() {},
        commit: () => dragged.push({ op: "commit" }),
        bail: () => dragged.push({ op: "bail" }),
      };

      const rows = makeRows();
      const renderWithSelected = async (selected: Map<string, Set<number>>) => {
        await act(async () => {
          root!.render(
            createElement(Timeline, {
              label: "Timeline",
              rows,
              selected,
              active: null,
              time: 0,
              length: 1,
              stepDt: 0.05,
              words: {
                seconds: (v) => `${v}s`,
                steps: (v) => v,
                at: (s) => `${s.toFixed(2)}s`,
              },
              headWidth: 140,
              corner: createElement("span", null, "Tracks"),
              menu: createElement("div"),
              head: (row) => createElement("span", null, row.id),
              onSeek() {},
              onActivate: (row) => activated.push(row),
              onSelect: (keys, how) => selections.push({ keys, how }),
              onAdd() {},
              onDragKeys: () => dragHandle,
              onDragLength: () => null,
              onKeyDown: (event) => activated.push(event.key),
            }),
          );
        });
      };

      await renderWithSelected(new Map());

      const app = container.querySelector('[role="application"]')!;
      const xOfSec = (sec: number) => {
        const start = Number(app.getAttribute("data-start") ?? "0");
        const scale = Number(app.getAttribute("data-scale") ?? "1");
        return 12 + (sec - start) * scale;
      };
      const grid = container.querySelector("[data-keys]")!;
      const canvas = grid.querySelector("canvas")!;
      const scroller = grid.parentNode!.parentNode!;
      const gridBox = grid.getBoundingClientRect();

      // Scroll partially past cat-a (scrollTop = 10):
      // cat-a occupies viewport y = -10..16 on the canvas (summary key at xOfSec(0.5), content y=13 -> viewport y=3).
      await act(async () => {
        scroller.scrollTop = 10;
        scroller.dispatchEvent({ type: "scroll", bubbles: false });
      });

      const key500X = xOfSec(0.5);
      const partialRecord = dom.getCanvasRecord(canvas);
      expect(partialRecord).toBeDefined();
      expect(partialRecord!.translates).toContainEqual([0, -10]);
      const hasCatASummaryTip = partialRecord!.moveTos.some(
        (m) => Math.abs(m.x - key500X) < 0.01 && m.y < 26 && m.ty === -10,
      );
      expect(hasCatASummaryTip).toBe(true);
      expect(partialRecord!.fillRects.some((r) => r.w === 200 && r.h === 26 && r.y === 10)).toBe(
        false,
      );

      // Clicking the visible summary key at viewport y=3 (content y = 13 inside 0..26) selects cat-a.
      await act(async () => {
        grid.dispatchEvent(
          makePointerEvent("pointerdown", gridBox.left + key500X, gridBox.top + 3),
        );
        grid.dispatchEvent(makePointerEvent("pointerup", gridBox.left + key500X, gridBox.top + 3));
      });
      expect(activated.at(-1)).toBe("cat-a");
      expect(selections.at(-1)).toEqual({
        keys: [{ row: "cat-a", time: 0.5 }],
        how: "replace",
      });

      // Scroll full category row past top (scrollTop = 26):
      // cat-a label is pinned at viewport 0..26, while the right canvas at viewport 0..26 belongs to child-1 (content 26..52).
      await renderWithSelected(new Map([["child-1", new Set([0.5])]]));
      await act(async () => {
        scroller.scrollTop = 26;
        scroller.dispatchEvent({ type: "scroll", bubbles: false });
      });

      // Click & drag key at viewport (xOfSec(0.5), y=13) -> content y=39, which is child-1's key (NOT cat-a!).
      const dragDeltaPx = 0.1 * Number(app.getAttribute("data-scale") ?? "1");
      activated.length = 0;
      dragged.length = 0;
      await act(async () => {
        grid.dispatchEvent(
          makePointerEvent("pointerdown", gridBox.left + key500X, gridBox.top + 13),
        );
        grid.dispatchEvent(
          makePointerEvent("pointermove", gridBox.left + key500X + dragDeltaPx, gridBox.top + 13),
        );
        grid.dispatchEvent(
          makePointerEvent("pointerup", gridBox.left + key500X + dragDeltaPx, gridBox.top + 13),
        );
      });
      expect(activated).toEqual(["child-1"]);
      expect(dragged).toHaveLength(2);
      expect(dragged[0]?.op).toBe("move");
      expect(dragged[0]?.value).toBeCloseTo(0.1, 6);
      expect(dragged[1]).toEqual({ op: "commit" });

      for (const cancel of ["lostpointercapture", "Escape"]) {
        dragged.length = 0;
        await act(async () => {
          const x = gridBox.left + key500X,
            y = gridBox.top + 13;
          grid.dispatchEvent(makePointerEvent("pointerdown", x, y));
          grid.dispatchEvent(makePointerEvent("pointermove", x + dragDeltaPx, y));
          app.dispatchEvent(makePointerEvent("keydown", x, y, { key: "d", metaKey: true }));
          if (cancel === "Escape") {
            grid.dispatchEvent(makePointerEvent("keydown", x, y, { key: "Escape" }));
          } else grid.dispatchEvent(makePointerEvent("lostpointercapture", x, y));
          grid.dispatchEvent(makePointerEvent("pointerup", x + dragDeltaPx, y));
        });
        expect(activated).not.toContain("d");
        expect(dragged.map((event) => event.op)).toEqual(["move", "bail"]);
      }

      // Releasing a modifier during a key repeat must leave Escape able to cancel the edit.
      dragged.length = 0;
      await act(async () => {
        app.dispatchEvent(makePointerEvent("keydown", 0, 0, { key: "ArrowRight", altKey: true }));
        app.dispatchEvent(makePointerEvent("keyup", 0, 0, { key: "Shift" }));
        app.dispatchEvent(makePointerEvent("keydown", 0, 0, { key: "Escape" }));
        app.dispatchEvent(makePointerEvent("keyup", 0, 0, { key: "ArrowRight" }));
      });
      expect(dragged.map((event) => event.op)).toEqual(["move", "bail"]);

      // Box selection at scrollTop = 26 covering x=0.2..0.8 and viewport y=10..40 (content y=36..66 -> child-1 + child-2).
      selections.length = 0;
      const boxLeft = gridBox.left + xOfSec(0.2);
      const boxRight = gridBox.left + xOfSec(0.8);
      await act(async () => {
        grid.dispatchEvent(makePointerEvent("pointerdown", boxLeft, gridBox.top + 10));
        grid.dispatchEvent(makePointerEvent("pointermove", boxRight, gridBox.top + 40));
        grid.dispatchEvent(makePointerEvent("pointerup", boxRight, gridBox.top + 40));
      });
      expect(selections).toEqual([
        {
          keys: [
            { row: "child-1", time: 0.5 },
            { row: "child-2", time: 0.25 },
            { row: "child-2", time: 0.75 },
          ],
          how: "replace",
        },
      ]);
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
