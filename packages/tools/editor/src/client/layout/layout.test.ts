import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PointerEvent as ReactPointerEvent } from "react";

import { installTestDom } from "../../ui/testDomHarness";
import type { EditorService } from "../editor";
import { Store } from "../store";
import { focusPanel } from "./actions";
import { dropAt, type Box, type Places } from "./drop";
import {
  arrange,
  close,
  complete,
  fold,
  move,
  pin,
  resize,
  sameLayout,
  unfold,
  type Situation,
} from "./model";
import { PRESET_NAMES, PRESETS } from "./presets";
import { attachAwake, dragPanel, Workspace } from "./workspace";

const panels = [
  { id: "entities", area: "left", isTool: false },
  { id: "assets", area: "left", isTool: false },
  { id: "components", area: "right", isTool: true },
  { id: "problems", area: "bottom", isTool: false },
  { id: "console", area: "bottom", isTool: false },
  { id: "performance", area: "bottom", isTool: false },
  { id: "history", area: "bottom", isTool: false },
  { id: "tilemap", area: "bottom", isTool: true },
  { id: "wfc", area: "bottom", isTool: true },
  { id: "animation", area: "bottom", isTool: true },
] as const;

const situation = (relevant: readonly string[] = [], more: Partial<Situation> = {}): Situation => ({
  panels,
  relevant: new Set(relevant),
  empty: new Set(),
  away: new Set(),
  choices: [],
  width: 1440,
  height: 900,
  ...more,
});

const standard = complete(PRESETS.default, panels);

/** Which panel each region shows; null for a region without any. */
const shown = (layout: typeof standard, now = situation()) => {
  const { left, right, bottom } = arrange(layout, now);
  return [left, right, bottom].map(({ groups }) => groups.map((g) => g.shown).join("+") || null);
};

describe("what is on the screen", () => {
  test("without a selection only the entities take space; tools come and go with what they are for", () => {
    expect(shown(standard)).toEqual(["entities", null, null]);
    expect(arrange(standard, situation()).bottom.strip).toContain("problems");
    expect(shown(standard, situation(["components"]))).toEqual(["entities", "components", null]);
    expect(shown(standard, situation(["components", "tilemap"]))).toEqual([
      "entities",
      "components",
      "tilemap",
    ]);
  });

  test("a tool that was closed, or whose region was folded while it was there, stays away", () => {
    const painting = situation(["components", "tilemap"]);
    expect(shown(close(standard, "tilemap"), painting)[2]).toBeNull();
    const { hasTool } = arrange(standard, painting).bottom;
    expect(shown(fold(standard, "bottom", hasTool), painting)[2]).toBeNull();
  });

  test("a panel that the user opened keeps its place when a tool comes, and stays without content", () => {
    const open = unfold(standard, "bottom");
    const empty = new Set(["problems", "console", "performance", "history"]);
    const painting = situation(["tilemap"], { empty });
    expect(shown(open, painting)[2]).toBe("tilemap");
    expect(shown(open, { ...painting, choices: ["history"] })[2]).toBe("history");
    expect(shown(open, { ...painting, choices: ["problems", "history"] })[2]).toBe("problems");
    expect(shown(open, situation([], { empty, choices: ["problems"] }))[2]).toBe("problems");
    expect(shown(open, situation([], { empty }))[2]).toBeNull();
  });

  test("the layout for debugging shows the console and the performance, also before a game runs", () => {
    const debug = complete(PRESETS.debug, panels);
    const empty = new Set(["problems", "console", "performance", "history"]);
    expect(shown(debug, situation([], { empty }))[2]).toBe("console+performance");
    expect(shown(debug, situation(["animation"], { empty }))[2]).toBe("console+performance");
  });

  test("a small window folds the left side first, then the right one, and offers both at the edge", () => {
    const at = (width: number, height = 900) =>
      shown(standard, situation(["components", "tilemap"], { width, height }));
    expect(at(1060)).toEqual(["entities", "components", "tilemap"]);
    expect(at(900)).toEqual([null, "components", "tilemap"]);
    expect(at(700)).toEqual([null, null, "tilemap"]);
    expect(at(1060, 400)).toEqual(["entities", "components", "tilemap"]);
    const small = arrange(standard, situation(["components"], { width: 700 }));
    expect([small.left.strip, small.right.strip]).toEqual([["entities", "assets"], ["components"]]);
  });

  test("the bottom leaves the canvas most of the height, unless the user gave it a size", () => {
    const heightOf = (layout: typeof standard, height: number) =>
      arrange(layout, situation(["tilemap"], { height })).bottom.size;
    expect(heightOf(standard, 800)).toBe(240);
    expect(heightOf(unfold(standard, "bottom"), 800)).toBe(240);
    // The rows of a clip are what that layout is for, also in a low window.
    expect(heightOf(complete(PRESETS.animation, panels), 720)).toBe(320);
    const sized = resize(standard, "bottom", 400);
    expect(heightOf(sized, 800)).toBe(400);
    expect(heightOf(sized, 600)).toBe(280);
    expect(heightOf(sized, 350)).toBe(140);
    expect(heightOf(sized, 90)).toBe(90);
  });

  test("enforces minimum pane sizes on resize and arrange (left >= 220, right >= 240, bottom >= 140)", () => {
    expect(resize(standard, "left", 50).regions.left.size).toBe(220);
    expect(resize(standard, "right", 50).regions.right.size).toBe(240);
    expect(resize(standard, "bottom", 50).regions.bottom.size).toBe(140);

    const undersized = {
      ...standard,
      regions: {
        left: { ...standard.regions.left, size: 120, sized: true as const },
        right: { ...standard.regions.right, size: 140, sized: true as const },
        bottom: { ...standard.regions.bottom, size: 80, sized: true as const },
      },
    };
    const arranged = arrange(
      undersized,
      situation(["components", "tilemap"], { width: 1440, height: 900 }),
    );
    expect(arranged.left.size).toBe(220);
    expect(arranged.right.size).toBe(240);
    expect(arranged.bottom.size).toBe(140);
  });

  test("the strip at the bottom has the same names, in the same order, as the tabs that it opens", () => {
    const { strip } = arrange(standard, situation()).bottom;
    const { groups } = arrange(unfold(standard, "bottom"), situation()).bottom;
    expect(strip).toEqual(["problems", "console", "performance", "history"]);
    expect(groups.flatMap(({ tabs }) => tabs)).toEqual([...(strip ?? [])]);
  });

  test("a layout from before there were some panels stays as it is, and they come after the others", () => {
    const { left, right, bottom } = PRESETS.small.regions;
    const own: typeof standard = {
      regions: {
        left: { ...left, groups: [{ panels: ["history"], share: 2 }, ...left.groups] },
        right,
        bottom: { ...bottom, groups: [{ panels: ["console", "problems"], share: 1 }] },
      },
      closed: ["problems"],
      pinned: [],
    };
    const { regions, closed } = complete(own, panels);
    expect(regions.left.groups.map((g) => g.panels)).toEqual([["history", "assets"], ["entities"]]);
    expect(regions.bottom.groups.map((g) => g.panels)).toEqual([
      ["console", "problems", "performance", "tilemap", "wfc", "animation"],
    ]);
    expect(closed).toEqual(["problems"]);
  });

  test("every preset has a place for every panel", () => {
    for (const name of PRESET_NAMES) {
      const { regions } = complete(PRESETS[name], panels);
      const all = Object.values(regions).flatMap(({ groups }) => groups.flatMap((g) => g.panels));
      expect(all.sort()).toEqual(panels.map(({ id }) => id).sort());
    }
  });

  test("an open region picks a non-empty tab when the first tab is empty, while auto mode waits for non-empty tools", () => {
    // Non-scene document: entities is empty, assets (or files) is non-empty -> left stays open on assets.
    expect(shown(standard, situation([], { empty: new Set(["entities"]) }))).toEqual([
      "assets",
      null,
      null,
    ]);
    // Auto mode (bottom): empty relevant tool (tilemap) must not auto-open non-empty problems.
    expect(
      shown(standard, situation(["tilemap"], { empty: new Set(["entities", "tilemap"]) })),
    ).toEqual(["assets", null, null]);
  });
});

describe("moving panels", () => {
  test("a panel is never in two places, and a group that loses its last one is gone", () => {
    const beside = move(standard, "history", { side: "bottom", group: 0, as: "before" });
    expect(beside.regions.bottom.groups.map((g) => g.panels)).toEqual([
      ["history"],
      ["problems", "console", "performance", "tilemap", "wfc", "animation"],
    ]);
    const left = move(beside, "history", { side: "left", group: 0, as: "after" });
    expect(left.regions.left.groups.map((g) => g.panels)).toEqual([
      ["entities", "assets"],
      ["history"],
    ]);
    expect(left.regions.bottom.groups).toHaveLength(1);
    const back = move(left, "entities", { side: "left", group: 1, as: "tab" });
    expect(back.regions.left.groups.map((g) => g.panels)).toEqual([
      ["assets"],
      ["history", "entities"],
    ]);
  });

  test("reordering tabs within a group respects before, appends without before, and leaves hidden tools in place", () => {
    const start = complete(
      {
        ...PRESETS.default,
        regions: {
          ...PRESETS.default.regions,
          bottom: {
            mode: "open",
            size: 260,
            groups: [
              {
                panels: ["problems", "tilemap", "console", "wfc", "performance", "history"],
                share: 1,
              },
            ],
          },
        },
      },
      panels,
    );
    // Forward reorder: move problems before performance while keeping tilemap and wfc untouched.
    const forward = move(start, "problems", {
      side: "bottom",
      group: 0,
      as: "tab",
      before: "performance",
    });
    expect(forward.regions.bottom.groups[0]?.panels).toEqual([
      "tilemap",
      "console",
      "wfc",
      "problems",
      "performance",
      "history",
      "animation",
    ]);

    // Backward reorder: move history before console.
    const backward = move(forward, "history", {
      side: "bottom",
      group: 0,
      as: "tab",
      before: "console",
    });
    expect(backward.regions.bottom.groups[0]?.panels).toEqual([
      "tilemap",
      "history",
      "console",
      "wfc",
      "problems",
      "performance",
      "animation",
    ]);

    // Dropping on own left edge (before === id) keeps exact position.
    const inPlace = move(backward, "console", {
      side: "bottom",
      group: 0,
      as: "tab",
      before: "console",
    });
    expect(inPlace.regions.bottom.groups[0]?.panels).toEqual(
      backward.regions.bottom.groups[0]?.panels,
    );
    expect(sameLayout(backward, inPlace)).toBe(true);

    // Without before appends to end.
    const tail = move(backward, "history", { side: "bottom", group: 0, as: "tab" });
    expect(tail.regions.bottom.groups[0]?.panels).toEqual([
      "tilemap",
      "console",
      "wfc",
      "problems",
      "performance",
      "animation",
      "history",
    ]);
  });

  test("cross-group tab insertion inserts at start, middle, or end", () => {
    const multiGroup = move(standard, "history", { side: "bottom", group: 0, as: "after" });
    const atStart = move(multiGroup, "entities", {
      side: "bottom",
      group: 0,
      as: "tab",
      before: "problems",
    });
    expect(atStart.regions.bottom.groups[0]?.panels[0]).toBe("entities");

    const atMiddle = move(atStart, "assets", {
      side: "bottom",
      group: 0,
      as: "tab",
      before: "performance",
    });
    const middlePanels = atMiddle.regions.bottom.groups[0]?.panels ?? [];
    expect(middlePanels.indexOf("assets")).toBe(middlePanels.indexOf("performance") - 1);

    const atEnd = move(atMiddle, "components", { side: "bottom", group: 1, as: "tab" });
    expect(atEnd.regions.bottom.groups[1]?.panels).toEqual(["history", "components"]);
  });

  test("a pinned tool stays without its selection", () => {
    expect(shown(pin(standard, "components", true))[1]).toBe("components");
  });
});

test("a dragged panel goes into the middle of a group, beside it at its ends, and to a free edge", () => {
  const places: Places = {
    canvas: { left: 200, top: 0, width: 800, height: 600 },
    groups: [
      {
        side: "left",
        index: 0,
        box: { left: 0, top: 0, width: 200, height: 600 },
        head: null,
        tabs: [],
      },
    ],
    strips: [{ side: "bottom", box: { left: 0, top: 600, width: 1000, height: 24 } }],
  };
  const at = (x: number, y: number) => dropAt(x, y, places);
  expect(at(100, 300)).toEqual({
    kind: "area",
    target: { side: "left", group: 0, as: "tab" },
    box: { left: 0, top: 0, width: 200, height: 600 },
  });
  expect(at(100, 10)).toEqual({
    kind: "area",
    target: { side: "left", group: 0, as: "before" },
    box: { left: 0, top: 0, width: 200, height: 300 },
  });
  expect(at(100, 590)).toEqual({
    kind: "area",
    target: { side: "left", group: 0, as: "after" },
    box: { left: 0, top: 300, width: 200, height: 300 },
  });
  expect(at(990, 300)?.target).toEqual({ side: "right", as: "new" });
  expect(at(500, 610)?.target).toEqual({ side: "bottom", as: "new" });
  expect(at(600, 300)).toBeNull();
  expect(at(210, 300)).toBeNull();
});

describe("tab bar drop detection", () => {
  const bottomHead = { left: 0, top: 400, width: 400, height: 30 };
  const bottomPlaces: Places = {
    canvas: { left: 0, top: 0, width: 400, height: 400 },
    groups: [
      {
        side: "bottom",
        index: 0,
        box: { left: 0, top: 400, width: 400, height: 200 },
        head: bottomHead,
        tabs: [
          { id: "problems", box: { left: 0, top: 400, width: 80, height: 30 } },
          { id: "console", box: { left: 80, top: 400, width: 80, height: 30 } },
          { id: "history", box: { left: 160, top: 400, width: 80, height: 30 } },
        ],
      },
    ],
    strips: [],
  };

  test("hovering the tab bar prioritizes tab insertion over BESIDE splitting even on outer 25% edges", () => {
    // x = 10 is inside the left 25% edge (width 400 * 0.25 = 100), yet must return kind: "tab".
    expect(dropAt(10, 415, bottomPlaces, "history")).toEqual({
      kind: "tab",
      target: { side: "bottom", group: 0, as: "tab", before: "problems" },
      box: { left: 0, top: 404, width: 2, height: 22 },
    });
    // Past midpoint of problems (40), before midpoint of console (120).
    expect(dropAt(70, 415, bottomPlaces, "history")).toEqual({
      kind: "tab",
      target: { side: "bottom", group: 0, as: "tab", before: "console" },
      box: { left: 80, top: 404, width: 2, height: 22 },
    });
    // Right of all tabs (and inside right 25% edge x >= 300) appends to end.
    expect(dropAt(350, 415, bottomPlaces, "problems")).toEqual({
      kind: "tab",
      target: { side: "bottom", group: 0, as: "tab" },
      box: { left: 240, top: 404, width: 2, height: 22 },
    });
    // Clamps insertion bar within [head.left, head.left + head.width - 2].
    const flushPlaces: Places = {
      ...bottomPlaces,
      groups: [
        {
          ...bottomPlaces.groups[0]!,
          tabs: [{ id: "problems", box: { left: 0, top: 400, width: 400, height: 30 } }],
        },
      ],
    };
    expect(dropAt(395, 415, flushPlaces, "console")?.box.left).toBe(398);
  });

  test("dragging the only tab of a single-tab group over its own head returns null", () => {
    const singleGroup: Places = {
      canvas: { left: 200, top: 0, width: 800, height: 600 },
      groups: [
        {
          side: "left",
          index: 0,
          box: { left: 0, top: 0, width: 200, height: 600 },
          head: { left: 0, top: 0, width: 200, height: 30 },
          tabs: [{ id: "entities", box: { left: 0, top: 0, width: 120, height: 30 } }],
        },
      ],
      strips: [],
    };
    expect(dropAt(40, 15, singleGroup, "entities")).toBeNull();
    expect(dropAt(40, 15, singleGroup, "console")).toEqual({
      kind: "tab",
      target: { side: "left", group: 0, as: "tab", before: "entities" },
      box: { left: 0, top: 4, width: 2, height: 22 },
    });
  });

  test("hovering below the tab bar in the panel body keeps area docking and edge splitting", () => {
    expect(dropAt(20, 500, bottomPlaces, "entities")).toEqual({
      kind: "area",
      target: { side: "bottom", group: 0, as: "before" },
      box: { left: 0, top: 400, width: 200, height: 200 },
    });
    expect(dropAt(200, 500, bottomPlaces, "entities")).toEqual({
      kind: "area",
      target: { side: "bottom", group: 0, as: "tab" },
      box: { left: 0, top: 400, width: 400, height: 200 },
    });
    expect(dropAt(350, 500, bottomPlaces, "entities")).toEqual({
      kind: "area",
      target: { side: "bottom", group: 0, as: "after" },
      box: { left: 200, top: 400, width: 200, height: 200 },
    });
  });

  test("overflowing tab strip clips hit testing and insertion bar before trailing end controls", () => {
    const overflowPlaces: Places = {
      canvas: { left: 200, top: 0, width: 800, height: 600 },
      groups: [
        {
          side: "left",
          index: 0,
          box: { left: 0, top: 0, width: 200, height: 600 },
          head: { left: 0, top: 0, width: 200, height: 30 },
          // Visible tablist stops at x=152; end action buttons occupy [152, 200].
          list: { left: 0, top: 0, width: 152, height: 30 },
          tabs: [
            { id: "tab0", box: { left: -20, top: 0, width: 80, height: 30 } },
            { id: "tab1", box: { left: 60, top: 0, width: 80, height: 30 } },
            { id: "tab2", box: { left: 140, top: 0, width: 80, height: 30 } },
            { id: "tab3", box: { left: 220, top: 0, width: 80, height: 30 } },
          ],
        },
      ],
      strips: [],
    };
    // Hovering left half of clipped tab0 (visible [0, 60], midpoint 30) inserts before tab0.
    expect(dropAt(10, 15, overflowPlaces, "tab3")).toEqual({
      kind: "tab",
      target: { side: "left", group: 0, as: "tab", before: "tab0" },
      box: { left: 0, top: 4, width: 2, height: 22 },
    });
    // Hovering right half of partially clipped tab2 (visible [140, 152], midpoint 146) targets before tab3 and stays within [0, 150].
    expect(dropAt(148, 15, overflowPlaces, "tab0")).toEqual({
      kind: "tab",
      target: { side: "left", group: 0, as: "tab", before: "tab3" },
      box: { left: 150, top: 4, width: 2, height: 22 },
    });
    // Hovering over the end button zone (x=175) stays inside head (no right split), does not hit offscreen tab3 midpoint (260), and clamps bar before end.
    expect(dropAt(175, 15, overflowPlaces, "tab0")).toEqual({
      kind: "tab",
      target: { side: "left", group: 0, as: "tab", before: "tab3" },
      box: { left: 150, top: 4, width: 2, height: 22 },
    });
  });

  test("equivalent slot i+1 normalizes before to draggedId when trailing or middle hidden tools exist", () => {
    const withHidden: Places = {
      canvas: { left: 0, top: 0, width: 600, height: 400 },
      groups: [
        {
          side: "bottom",
          index: 0,
          box: { left: 0, top: 400, width: 600, height: 200 },
          head: { left: 0, top: 400, width: 600, height: 30 },
          tabs: [
            { id: "problems", box: { left: 0, top: 400, width: 80, height: 30 } },
            { id: "console", box: { left: 80, top: 400, width: 80, height: 30 } },
            { id: "performance", box: { left: 160, top: 400, width: 80, height: 30 } },
            { id: "history", box: { left: 240, top: 400, width: 80, height: 30 } },
          ],
        },
      ],
      strips: [],
    };
    // Dragging trailing visible tab "history" onto its right half / trailing space (slot i+1).
    expect(dropAt(350, 415, withHidden, "history")).toEqual({
      kind: "tab",
      target: { side: "bottom", group: 0, as: "tab", before: "history" },
      box: { left: 320, top: 404, width: 2, height: 22 },
    });
    // Dragging "problems" onto its right half (slot i+1, before "console").
    expect(dropAt(60, 415, withHidden, "problems")).toEqual({
      kind: "tab",
      target: { side: "bottom", group: 0, as: "tab", before: "problems" },
      box: { left: 80, top: 404, width: 2, height: 22 },
    });
  });
});

describe("Workspace.moveTo undo deduplication & dragPanel lifecycle", () => {
  let prevLocalStorage: unknown;
  let prevWindow: unknown;
  let prevDocument: unknown;
  let stopFollow: (() => void) | undefined;
  let windowTarget: EventTarget;
  let activeListeners: Map<string, Set<EventListenerOrEventListenerObject>>;

  const makeEditor = (options?: {
    readonly empty?: readonly string[];
    readonly relevant?: readonly string[];
    readonly connected?: boolean;
  }) => {
    const ui = new Store({ source: null });
    const connection = new Store({ source: options?.connected ? {} : null });
    const emptySet = new Set(options?.empty ?? []);
    const relevantSet = new Set(options?.relevant ?? []);
    const editor = {
      ui,
      connection,
      running: new Store({}),
      extensions: new Store({
        panels: panels.map((p) => ({
          id: p.id,
          title: p.id,
          icon: "entities",
          area: p.area,
          when: p.isTool ? () => relevantSet.has(p.id) : undefined,
          empty: () => emptySet.has(p.id),
          render: () => null,
        })),
      }),
      view: new Store({}),
    } as unknown as EditorService;
    return { editor, ui, emptySet, relevantSet };
  };

  beforeEach(() => {
    prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    prevWindow = (globalThis as Record<string, unknown>).window;
    prevDocument = (globalThis as Record<string, unknown>).document;
    windowTarget = new EventTarget();
    activeListeners = new Map();
    Object.assign(globalThis, {
      localStorage: { getItem: () => null, setItem: () => {} },
      window: {
        innerWidth: 1440,
        innerHeight: 900,
        addEventListener: (
          type: string,
          fn: EventListenerOrEventListenerObject,
          opts?: AddEventListenerOptions | boolean,
        ) => {
          let set = activeListeners.get(type);
          if (!set) activeListeners.set(type, (set = new Set()));
          set.add(fn);
          if (typeof opts === "object" && opts?.signal) {
            opts.signal.addEventListener("abort", () => activeListeners.get(type)?.delete(fn), {
              once: true,
            });
          }
          windowTarget.addEventListener(type, fn, opts);
        },
        removeEventListener: (
          type: string,
          fn: EventListenerOrEventListenerObject,
          opts?: EventListenerOptions | boolean,
        ) => {
          activeListeners.get(type)?.delete(fn);
          windowTarget.removeEventListener(type, fn, opts);
        },
        dispatchEvent: (event: Event) => windowTarget.dispatchEvent(event),
      },
    });
  });

  afterEach(() => {
    stopFollow?.();
    stopFollow = undefined;
    const restore = (key: string, value: unknown) => {
      if (value === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.assign(globalThis, { [key]: value });
    };
    restore("localStorage", prevLocalStorage);
    restore("window", prevWindow);
    restore("document", prevDocument);
  });

  test("dropping a tab back to its original position (including i+1 with hidden tools) pushes no undo entry", () => {
    const workspace = new Workspace(makeEditor().editor, "test.layout");
    stopFollow = workspace.follow();
    // Open bottom region so bottom tabs are visible while tilemap/wfc/animation remain hidden.
    workspace.toggle("bottom");
    const undoCountAfterOpen = workspace.state.earlier.length;
    expect(undoCountAfterOpen).toBe(1);

    const bottomPlaces: Places = {
      canvas: { left: 0, top: 0, width: 600, height: 600 },
      groups: [
        {
          side: "bottom",
          index: 0,
          box: { left: 0, top: 600, width: 600, height: 260 },
          head: { left: 0, top: 600, width: 600, height: 30 },
          tabs: [
            { id: "problems", box: { left: 0, top: 600, width: 80, height: 30 } },
            { id: "console", box: { left: 80, top: 600, width: 80, height: 30 } },
            { id: "performance", box: { left: 160, top: 600, width: 80, height: 30 } },
            { id: "history", box: { left: 240, top: 600, width: 80, height: 30 } },
          ],
        },
      ],
      strips: [],
    };

    // 1. Default preset trailing visible tab "history" dropped onto its right half / trailing space (slot i+1).
    const trailingDrop = dropAt(360, 615, bottomPlaces, "history");
    expect(trailingDrop).not.toBeNull();
    workspace.moveTo("history", trailingDrop!.target);
    expect(workspace.state.earlier).toHaveLength(undoCountAfterOpen);
    expect(workspace.state.layout.regions.bottom.groups[0]?.panels).toEqual([
      "problems",
      "console",
      "performance",
      "history",
      "tilemap",
      "wfc",
      "animation",
    ]);

    // 2. Drop "problems" onto its right half (slot i+1, adjacent to "console") -> no-op.
    const sameRightDrop = dropAt(60, 615, bottomPlaces, "problems");
    workspace.moveTo("problems", sameRightDrop!.target);
    expect(workspace.state.earlier).toHaveLength(undoCountAfterOpen);

    // 3. Reorder "history" before "problems", then create a group with a hidden tool in the middle ("problems", "tilemap", "console", ...).
    workspace.moveTo("history", { side: "bottom", group: 0, as: "tab", before: "problems" });
    expect(workspace.state.earlier).toHaveLength(undoCountAfterOpen + 1);
    workspace.moveTo("tilemap", { side: "bottom", group: 0, as: "tab", before: "console" });
    const countWithMiddleTool = workspace.state.earlier.length;
    // Now "tilemap" sits hidden between "problems" and "console". Dragging "problems" to its right half (slot i+1) must keep "tilemap" in place.
    const middleDrop = dropAt(60, 615, bottomPlaces, "problems");
    workspace.moveTo("problems", middleDrop!.target);
    expect(workspace.state.earlier).toHaveLength(countWithMiddleTool);
    const panelsAfter = workspace.state.layout.regions.bottom.groups[0]?.panels ?? [];
    expect(panelsAfter.indexOf("tilemap")).toBe(panelsAfter.indexOf("problems") + 1);
  });

  test("dragPanel filters by pointerId and cleans up all window listeners + drag state on blur", () => {
    const rect = (box: Box) => ({
      ...box,
      right: box.left + box.width,
      bottom: box.top + box.height,
    });
    const makeNode = (
      dataset: Record<string, string>,
      box: Box,
      children: Record<string, unknown[]> = {},
    ) => ({
      dataset,
      getBoundingClientRect: () => rect(box),
      querySelector: (sel: string) => children[sel]?.[0] ?? null,
      querySelectorAll: (sel: string) => children[sel] ?? [],
    });
    const tabA = makeNode({ tab: "problems" }, { left: 0, top: 600, width: 80, height: 30 });
    const tabB = makeNode({ tab: "console" }, { left: 80, top: 600, width: 80, height: 30 });
    const tablist = makeNode({}, { left: 0, top: 600, width: 160, height: 30 });
    const endEl = makeNode({ tabsEnd: "" }, { left: 352, top: 600, width: 48, height: 30 });
    const head = makeNode(
      { tabs: "" },
      { left: 0, top: 600, width: 400, height: 30 },
      { "[role=tablist]": [tablist], "[data-tabs-end]": [endEl], "[data-tab]": [tabA, tabB] },
    );
    const group = makeNode(
      { group: "bottom 0" },
      { left: 0, top: 600, width: 400, height: 200 },
      { "[data-tabs]": [head] },
    );
    const canvas = makeNode({ canvas: "" }, { left: 0, top: 0, width: 400, height: 600 });

    Object.assign(globalThis, {
      document: {
        querySelectorAll: (sel: string) => {
          if (sel === "[data-canvas]") return [canvas];
          if (sel === "[data-group]") return [group];
          return [];
        },
      },
    });

    const workspace = new Workspace(makeEditor().editor, "test.drag");
    stopFollow = workspace.follow();
    workspace.toggle("bottom");
    const undoBeforeDrag = workspace.state.earlier.length;

    const pointerEvent = (type: string, pointerId: number, clientX: number, clientY: number) =>
      Object.assign(new Event(type), { pointerId, clientX, clientY });

    const baselineCounts = new Map(
      [...activeListeners.entries()].map(([type, set]) => [type, set.size]),
    );

    dragPanel(workspace, "problems", {
      button: 0,
      pointerType: "mouse",
      pointerId: 1,
      clientX: 20,
      clientY: 615,
    } as unknown as ReactPointerEvent<HTMLElement>);

    // Drag listeners are attached on window (pointermove, pointerup, pointercancel, keydown, blur).
    expect(activeListeners.get("blur")?.size).toBe((baselineCounts.get("blur") ?? 0) + 1);
    expect(activeListeners.get("pointermove")?.size).toBe(
      (baselineCounts.get("pointermove") ?? 0) + 1,
    );

    // Move active pointer beyond SLOP to start drag.
    windowTarget.dispatchEvent(pointerEvent("pointermove", 1, 140, 615));
    expect(workspace.state.drag?.id).toBe("problems");
    expect(workspace.state.drag?.drop?.kind).toBe("tab");

    // Secondary pointer events must be ignored (no move, commit, or cancel).
    windowTarget.dispatchEvent(pointerEvent("pointermove", 99, 10, 615));
    expect(workspace.state.drag?.at.x).toBe(140);
    windowTarget.dispatchEvent(pointerEvent("pointercancel", 99, 10, 615));
    expect(workspace.state.drag).not.toBeNull();
    windowTarget.dispatchEvent(pointerEvent("pointerup", 99, 10, 615));
    expect(workspace.state.drag).not.toBeNull();
    expect(workspace.state.earlier).toHaveLength(undoBeforeDrag);

    // Window blur cancels drag, clears overlay state, and removes all drag listeners.
    windowTarget.dispatchEvent(new Event("blur"));
    expect(workspace.state.drag).toBeNull();
    for (const [type, set] of activeListeners.entries()) {
      expect(set.size).toBe(baselineCounts.get(type) ?? 0);
    }

    // Subsequent pointermove/pointerup after blur must not resurrect drag or commit moveTo.
    windowTarget.dispatchEvent(pointerEvent("pointermove", 1, 150, 615));
    windowTarget.dispatchEvent(pointerEvent("pointerup", 1, 150, 615));
    expect(workspace.state.drag).toBeNull();
    expect(workspace.state.earlier).toHaveLength(undoBeforeDrag);
  });
});

describe("dock, expand, toggle, and attachAwake behavior", () => {
  let prevLocalStorage: unknown;
  let prevWindow: unknown;
  let prevElement: unknown;
  let stopFollow: (() => void) | undefined;
  let windowTarget: EventTarget;

  const makeNonSceneEditor = (options?: {
    readonly empty?: readonly string[];
    readonly relevant?: readonly string[];
    readonly connected?: boolean;
  }) => {
    const ui = new Store({ file: "data/achievements.csv", selection: [] as string[] });
    const connection = new Store({ source: options?.connected ? {} : null });
    const emptySet = new Set(options?.empty ?? ["entities"]);
    const relevantSet = new Set(options?.relevant ?? []);
    const editor = {
      ui,
      connection,
      running: new Store({}),
      extensions: new Store({
        panels: panels.map((p) => ({
          id: p.id,
          title: p.id,
          icon: "entities",
          area: p.area,
          when: p.isTool ? () => relevantSet.has(p.id) : undefined,
          empty: () => emptySet.has(p.id),
          render: () => null,
        })),
      }),
      view: new Store({}),
    } as unknown as EditorService;
    return { editor, ui, emptySet, relevantSet };
  };

  beforeEach(() => {
    prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    prevWindow = (globalThis as Record<string, unknown>).window;
    prevElement = (globalThis as Record<string, unknown>).Element;
    windowTarget = new EventTarget();
    Object.assign(globalThis, {
      localStorage: { getItem: () => null, setItem: () => {} },
      window: {
        innerWidth: 1440,
        innerHeight: 900,
        addEventListener: (
          type: string,
          fn: EventListenerOrEventListenerObject,
          opts?: AddEventListenerOptions | boolean,
        ) => windowTarget.addEventListener(type, fn, opts),
        removeEventListener: (
          type: string,
          fn: EventListenerOrEventListenerObject,
          opts?: EventListenerOptions | boolean,
        ) => windowTarget.removeEventListener(type, fn, opts),
        dispatchEvent: (event: Event) => windowTarget.dispatchEvent(event),
      },
    });
  });

  afterEach(() => {
    stopFollow?.();
    stopFollow = undefined;
    const restore = (key: string, value: unknown) => {
      if (value === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.assign(globalThis, { [key]: value });
    };
    restore("localStorage", prevLocalStorage);
    restore("window", prevWindow);
    restore("Element", prevElement);
  });

  test("docking a floating non-empty panel in a non-scene document atomically docks it and clears float", () => {
    const { editor } = makeNonSceneEditor({ empty: ["entities"] });
    const workspace = new Workspace(editor, "test.dock");
    stopFollow = workspace.follow();

    // Non-scene document keeps left open on non-empty "assets" rather than collapsing because "entities" is empty.
    expect(workspace.state.regions.left.groups[0]?.shown).toBe("assets");

    // Fold left, open "assets" as a float, then dock it.
    workspace.toggle("left");
    expect(workspace.state.regions.left.groups).toHaveLength(0);
    workspace.show("assets");
    expect(workspace.state.floats.left).toBe("assets");

    workspace.dock("assets");
    expect(workspace.state.floats.left).toBeUndefined();
    expect(workspace.state.choices[0]).toBe("assets");
    expect(workspace.state.layout.regions.left.mode).toBe("open");
    expect(workspace.state.regions.left.groups[0]?.shown).toBe("assets");

    // Also works when mode is already "open" (sameLayout branch).
    workspace.show("entities");
    expect(workspace.state.regions.left.groups[0]?.shown).toBe("entities");
    workspace.dock("assets");
    expect(workspace.state.floats.left).toBeUndefined();
    expect(workspace.state.choices[0]).toBe("assets");
    expect(workspace.state.regions.left.groups[0]?.shown).toBe("assets");
  });

  test("expand docks an open float when not squeezed, opens first non-empty panel otherwise, and never loops on empty entities", () => {
    const { editor } = makeNonSceneEditor({ empty: ["entities"] });
    const workspace = new Workspace(editor, "test.expand");
    stopFollow = workspace.follow();

    // Fold left, open "assets" float, then click Strip expand -> must dock "assets", NOT close float!
    workspace.toggle("left");
    workspace.show("assets");
    expect(workspace.state.floats.left).toBe("assets");

    workspace.expand("left");
    expect(workspace.state.floats.left).toBeUndefined();
    expect(workspace.state.regions.left.groups[0]?.shown).toBe("assets");

    // Fold left again and call expand with no float -> opens docked "assets", never empty "entities".
    workspace.toggle("left");
    expect(workspace.state.regions.left.groups).toHaveLength(0);
    workspace.expand("left");
    expect(workspace.state.regions.left.groups[0]?.shown).toBe("assets");

    // Narrow window (squeezed): expand opens non-empty "assets" float instead of blank "entities", and second expand keeps it open.
    workspace.toggle("left");
    (globalThis.window as { innerWidth: number }).innerWidth = 600;
    workspace.expand("left");
    expect(workspace.state.regions.left.squeezed).toBe(true);
    expect(workspace.state.floats.left).toBe("assets");
    workspace.expand("left");
    expect(workspace.state.floats.left).toBe("assets");

    // Shortcut toggle while squeezed hides the open float.
    workspace.toggle("left");
    expect(workspace.state.floats.left).toBeUndefined();
  });

  test("docking a float under narrow/half-screen squeezed width preserves the float instead of vanishing", () => {
    // 960px half-screen with right components (288px) open leaves 960 - 200 - 288 = 472 < CANVAS.width (480).
    const { editor } = makeNonSceneEditor({ empty: ["entities"], relevant: ["components"] });
    const workspace = new Workspace(editor, "test.dock.squeezed");
    stopFollow = workspace.follow();

    workspace.toggle("left");
    expect(workspace.state.regions.left.groups).toHaveLength(0);
    expect(workspace.state.regions.right.groups[0]?.shown).toBe("components");

    (globalThis.window as { innerWidth: number }).innerWidth = 960;
    workspace.show("assets");
    expect(workspace.state.floats.left).toBe("assets");
    expect(workspace.state.regions.left.squeezed).toBe(false);

    // Direct Float dock click: unfolding squeezes left, so float must stay open.
    workspace.dock("assets");
    expect(workspace.state.regions.left.groups).toHaveLength(0);
    expect(workspace.state.regions.left.squeezed).toBe(true);
    expect(workspace.state.floats.left).toBe("assets");
  });

  test("expand on a folded tool-only side (small preset right without selection) pins and docks the tool instead of dropping its strip", () => {
    const { editor } = makeNonSceneEditor({ empty: ["entities", "components"], relevant: [] });
    const workspace = new Workspace(editor, "test.expand.small");
    stopFollow = workspace.follow();

    workspace.use("small");
    expect(workspace.state.regions.right.groups).toHaveLength(0);
    expect(workspace.state.regions.right.strip).toEqual(["components"]);

    workspace.expand("right");
    expect(workspace.state.layout.pinned).toContain("components");
    expect(workspace.state.regions.right.groups[0]?.shown).toBe("components");
  });

  test("attachAwake never blocks explicit layout openings, and only briefly guards canvas-triggered look() auto-opens", async () => {
    class MockElement {
      style = { pointerEvents: "" };
      constructor(
        private readonly rect: { left: number; right: number; top: number; bottom: number },
        private readonly inCanvas: boolean,
      ) {}
      closest(sel: string) {
        return sel === "[data-canvas]" && this.inCanvas ? this : null;
      }
      getBoundingClientRect() {
        return this.rect;
      }
    }
    Object.assign(globalThis, { Element: MockElement });

    const { editor, ui, emptySet, relevantSet } = makeNonSceneEditor({
      empty: ["entities"],
      connected: true,
    });
    const workspace = new Workspace(editor, "test.awake");
    stopFollow = workspace.follow();

    const stripBtn = new MockElement({ left: 0, right: 24, top: 40, bottom: 80 }, false);
    const leftSection = new MockElement({ left: 0, right: 200, top: 0, bottom: 800 }, false);
    const canvasEl = new MockElement({ left: 200, right: 1400, top: 0, bottom: 800 }, true);
    const rightSection = new MockElement({ left: 1152, right: 1440, top: 0, bottom: 800 }, false);

    // 1. User clicks Strip button (outside canvas) then expands left -> pointerEvents stays enabled.
    const pointerUp = (target: unknown, clientX: number, clientY: number) => {
      const ev = Object.assign(new Event("pointerup"), { clientX, clientY });
      Object.defineProperty(ev, "target", { value: target });
      return ev;
    };
    const pointerMove = (clientX: number, clientY: number) =>
      Object.assign(new Event("pointermove"), { clientX, clientY });

    workspace.toggle("left");
    windowTarget.dispatchEvent(pointerUp(stripBtn, 12, 60));
    workspace.expand("left");
    expect(attachAwake(workspace, leftSection as unknown as HTMLElement)).toBeUndefined();
    expect(leftSection.style.pointerEvents).toBe("");

    // 2. User clicked inside canvas previously, then triggers explicit toggle("bottom") -> stays enabled.
    const bottomSection = new MockElement({ left: 200, right: 1152, top: 600, bottom: 820 }, false);
    windowTarget.dispatchEvent(pointerUp(canvasEl, 500, 700));
    workspace.toggle("bottom");
    expect(attachAwake(workspace, bottomSection as unknown as HTMLElement)).toBeUndefined();
    expect(bottomSection.style.pointerEvents).toBe("");

    // 3. Canvas click selects an entity -> look() auto-opens "components" under cursor -> guarded, wakes on move > 3px.
    windowTarget.dispatchEvent(pointerUp(canvasEl, 1200, 300));
    relevantSet.add("components");
    ui.set({ file: "scenes/main.scene", selection: ["hero"] });
    const stop1 = attachAwake(workspace, rightSection as unknown as HTMLElement);
    expect(rightSection.style.pointerEvents).toBe("none");
    windowTarget.dispatchEvent(pointerMove(1210, 300));
    expect(rightSection.style.pointerEvents).toBe("");
    stop1?.();

    // 4. Canvas click auto-opens tool panel without moving mouse -> auto-restores after ~350ms timeout.
    relevantSet.delete("components");
    emptySet.add("components");
    ui.set({ file: "scenes/main.scene", selection: [] });
    windowTarget.dispatchEvent(pointerUp(canvasEl, 1200, 300));
    relevantSet.add("components");
    emptySet.delete("components");
    ui.set({ file: "scenes/main.scene", selection: ["hero"] });
    const stop2 = attachAwake(workspace, rightSection as unknown as HTMLElement);
    expect(rightSection.style.pointerEvents).toBe("none");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(rightSection.style.pointerEvents).toBe("");
    stop2?.();
  });

  test("Workspace.isOpen reflects docked, floating, folded, and closed panel states", () => {
    const { editor, relevantSet, emptySet } = makeNonSceneEditor({
      empty: ["entities", "components"],
      connected: true,
    });
    const workspace = new Workspace(editor, "test.isOpen");
    stopFollow = workspace.follow();

    expect(workspace.isOpen("components")).toBe(false);
    expect(workspace.isOpen("entities")).toBe(true);

    // Selecting an entity opens components in the right dock.
    relevantSet.add("components");
    emptySet.delete("components");
    workspace.look();
    expect(workspace.isOpen("components")).toBe(true);

    // Folding right region closes components from visible groups.
    workspace.toggle("right");
    expect(workspace.isOpen("components")).toBe(false);

    // Opening a panel as a float reports true for isOpen.
    workspace.show("components");
    expect(workspace.isOpen("components")).toBe(true);
    workspace.hideFloat("right");
    expect(workspace.isOpen("components")).toBe(false);
  });

  test("PRESETS lookup ignores Object.prototype keys like toString", () => {
    expect(Object.hasOwn(PRESETS, "default")).toBe(true);
    expect(Object.hasOwn(PRESETS, "toString")).toBe(false);
    expect("toString" in PRESETS).toBe(true);
  });

  test("focusPanel cancels superseded requests per document, prefers options.selector inside panel, verifies activeElement, and falls back cleanly", async () => {
    const dom = installTestDom();
    let cancelPending: (() => void) | undefined;
    try {
      const searchPanel = dom.doc.createElement("div");
      searchPanel.setAttribute("data-panel", "search");
      const strayInput = dom.doc.createElement("input");
      strayInput.id = "code-search-input";
      const scopedInput = dom.doc.createElement("input");
      scopedInput.id = "code-search-input";
      const searchTree = dom.doc.createElement("div");
      searchTree.setAttribute("role", "tree");
      searchTree.tabIndex = 0;

      const entitiesPanel = dom.doc.createElement("div");
      entitiesPanel.setAttribute("data-panel", "entities");
      const entitiesCheckbox = dom.doc.createElement("input");
      entitiesCheckbox.setAttribute("type", "checkbox");
      // Simulates browser rejecting .focus() on a candidate while leaving focus on body.
      const silentRejectBtn = dom.doc.createElement("button");
      silentRejectBtn.focus = () => {};
      const entitiesButton = dom.doc.createElement("button");

      searchPanel.appendChild(scopedInput);
      searchPanel.appendChild(searchTree);
      entitiesPanel.appendChild(entitiesCheckbox);
      entitiesPanel.appendChild(silentRejectBtn);
      entitiesPanel.appendChild(entitiesButton);
      dom.doc.body.appendChild(strayInput);
      dom.doc.body.appendChild(searchPanel);
      dom.doc.body.appendChild(entitiesPanel);

      const { editor } = makeNonSceneEditor({ empty: [] });
      const workspace = new Workspace(editor, "test.focusPanel");
      stopFollow = workspace.follow();

      // Superseded focus request is cancelled deterministically.
      focusPanel(workspace, "entities");
      cancelPending = focusPanel(workspace, "search", { selector: "#code-search-input" });
      await new Promise((r) => setTimeout(r, 20));
      expect(dom.doc.activeElement).toBe(scopedInput as unknown as typeof dom.doc.activeElement);

      // Explicit cancel prevents pending focus from firing.
      scopedInput.blur();
      cancelPending = focusPanel(workspace, "entities");
      cancelPending();
      await new Promise((r) => setTimeout(r, 20));
      expect(dom.doc.activeElement).toBe(dom.doc.body as unknown as typeof dom.doc.activeElement);

      // Default focusable selector skips checkbox and silent focus rejection, focusing fallback button.
      cancelPending = focusPanel(workspace, "entities");
      await new Promise((r) => setTimeout(r, 20));
      expect(dom.doc.activeElement).toBe(entitiesButton as unknown as typeof dom.doc.activeElement);

      // Falls back cleanly to setTimeout when requestAnimationFrame is unavailable.
      const prevRaf = globalThis.requestAnimationFrame;
      const prevWinRaf = (dom.doc.defaultView as { requestAnimationFrame?: unknown })
        .requestAnimationFrame;
      Reflect.deleteProperty(globalThis, "requestAnimationFrame");
      Reflect.deleteProperty(
        dom.doc.defaultView as Record<string, unknown>,
        "requestAnimationFrame",
      );
      try {
        scopedInput.blur();
        cancelPending = focusPanel(workspace, "search", { selector: "#code-search-input" });
        await new Promise((r) => setTimeout(r, 20));
        expect(dom.doc.activeElement).toBe(scopedInput as unknown as typeof dom.doc.activeElement);
      } finally {
        globalThis.requestAnimationFrame = prevRaf;
        (dom.doc.defaultView as { requestAnimationFrame?: unknown }).requestAnimationFrame =
          prevWinRaf;
      }
    } finally {
      cancelPending?.();
      dom.cleanup();
    }
  });
});
