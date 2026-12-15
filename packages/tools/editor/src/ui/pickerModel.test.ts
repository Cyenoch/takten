import { afterEach, expect, test } from "bun:test";

import {
  chunkGridRows,
  clampThumbnailZoom,
  clearPickerMemory,
  createPickerActivator,
  createPickerScrollController,
  gridColumnCount,
  isBrowseQuery,
  isExactEmptyQuery,
  orderPickerItems,
  readPickerMemory,
  writePickerMemory,
  type PickerItem,
} from "./pickerModel";

afterEach(() => {
  clearPickerMemory();
});

const DELETING = /delete|discard|clear|close|remove|cut|del/i;

test("picker orders exact typed matches first and evaluates risky needs guards synchronously", () => {
  const items: readonly PickerItem[] = [
    { id: "select.all", title: "Select all", group: "Available now" },
    { id: "panel.console", title: "Console", group: "Panels" },
    { id: "entity.delete", title: "Delete entity", group: "Available now", needs: DELETING },
  ];

  // Empty search uses initial order (Select all first).
  const initial = orderPickerItems(items, items, "");
  expect(initial.order[0]?.id).toBe("select.all");
  expect(initial.safe).toBe(true);

  // Typing Console immediately moves Console to index 0 so Enter runs it instead of Select all.
  const typed = orderPickerItems(items, items, "Console");
  expect(typed.order[0]?.id).toBe("panel.console");
  expect(typed.safe).toBe(true);

  // A risky item guarded by `needs` is not auto-highlighted until the query satisfies `needs`.
  const partialRisky = orderPickerItems(items, items, "lete entity");
  expect(partialRisky.order[0]?.id).toBe("entity.delete");
  expect(partialRisky.safe).toBe(false);

  const explicitRisky = orderPickerItems(items, items, "delete");
  expect(explicitRisky.order[0]?.id).toBe("entity.delete");
  expect(explicitRisky.safe).toBe(true);
});

test("activating a needs-guarded picker item is refused unless live text satisfies needs or the user highlighted it by hand", () => {
  const deleteItem: PickerItem = {
    id: "entity.delete",
    title: "Delete entity",
    keywords: "delete",
    needs: DELETING,
  };
  const picked: string[] = [];
  const activator = createPickerActivator((id) => picked.push(id));

  // Auto-highlighted or carried-over highlight on "lete entity" must NOT activate delete on Enter.
  activator.onTextChange("lete entity");
  activator.onHighlight(deleteItem, "none");
  expect(activator.activate(deleteItem)).toBe(false);
  expect(picked).toEqual([]);

  // Moving highlight by hand via keyboard allows activation.
  activator.onHighlight(deleteItem, "keyboard");
  expect(activator.activate(deleteItem)).toBe(true);
  expect(picked).toEqual(["entity.delete"]);

  // Typing again clears the manual highlight so the guard re-arms.
  activator.onTextChange("lete entity ");
  expect(activator.activate(deleteItem)).toBe(false);
  expect(picked).toEqual(["entity.delete"]);

  // Pressing ArrowDown on a single-item list counts as moving highlight by hand even if index stays 0.
  activator.onArrowKey([deleteItem]);
  expect(activator.activate(deleteItem)).toBe(true);
  expect(picked).toEqual(["entity.delete", "entity.delete"]);

  // Pointer press counts as manual selection.
  activator.onTextChange("lete entity");
  activator.onPointerDown(deleteItem);
  expect(activator.activate(deleteItem)).toBe(true);
  expect(picked).toEqual(["entity.delete", "entity.delete", "entity.delete"]);

  // Satisfying `needs` in the live text allows activation without moving highlight by hand.
  activator.onTextChange("delete entity");
  expect(activator.activate(deleteItem)).toBe(true);
  expect(picked).toEqual(["entity.delete", "entity.delete", "entity.delete", "entity.delete"]);
});

test("orderPickerItems keeps spatial order stable when current is set (never hoists clicked item to top)", () => {
  const items: readonly PickerItem[] = [
    { id: "a/one.png", title: "one.png", group: "a" },
    { id: "a/two.png", title: "two.png", group: "a" },
    { id: "b/three.png", title: "three.png", group: "b" },
    { id: "b/four.png", title: "four.png", group: "b" },
  ];

  const withNone = orderPickerItems(items, items, "");
  const withSelectedInB = orderPickerItems(items, items, "", "b/four.png");

  expect(withSelectedInB.order.map((item) => item.id)).toEqual(
    withNone.order.map((item) => item.id),
  );
  expect(withSelectedInB.sections.map((section) => section.title)).toEqual(["a", "b"]);
  expect(withSelectedInB.order[0]?.id).toBe("a/one.png");
  expect(withSelectedInB.order[3]?.id).toBe("b/four.png");
});

test("orderPickerItems filters by active tab when browsing and combines across all tabs when searching", () => {
  const items: readonly PickerItem[] = [
    { id: "Hero", title: "Hero", group: "Project", tab: "project", tag: "Project" },
    { id: "Lamp", title: "Lamp", group: "Project", tab: "project", tag: "Project" },
    { id: "Sprite", title: "Sprite", group: "Sprite", tab: "builtin", tag: "Built-in" },
    { id: "Light2D", title: "Point Light", group: "Lighting", tab: "builtin", tag: "Built-in" },
  ];

  const projectBrowse = orderPickerItems(items, items, "", undefined, "project");
  expect(projectBrowse.order.map((item) => item.id)).toEqual(["Hero", "Lamp"]);

  const builtinBrowse = orderPickerItems(items, items, "", undefined, "builtin");
  expect(builtinBrowse.order.map((item) => item.id)).toEqual(["Sprite", "Light2D"]);

  // Even while on the `project` tab, typing a query searches across BOTH `project` and `builtin`.
  const combinedSearch = orderPickerItems(items, items, "po li", undefined, "project");
  expect(combinedSearch.order.map((item) => item.id)).toContain("Light2D");

  const bothSearch = orderPickerItems(items, items, "sp", undefined, "project");
  expect(bothSearch.order.map((item) => item.id)).toEqual(["Sprite"]);
});

test("picker memory persists scrollTop/tab/viewMode/zoom per key with bounded eviction", () => {
  writePickerMemory("asset:texture", { scrollTop: 184, viewMode: "grid", zoom: 96 });
  expect(readPickerMemory("asset:texture")).toEqual({
    scrollTop: 184,
    viewMode: "grid",
    zoom: 96,
  });

  writePickerMemory("asset:texture", { scrollTop: 240 });
  expect(readPickerMemory("asset:texture")).toEqual({
    scrollTop: 240,
    viewMode: "grid",
    zoom: 96,
  });

  // Bounded at 64 entries: writing 64 more keys evicts the oldest one.
  for (let i = 0; i < 64; i++) {
    writePickerMemory(`key:${i}`, { scrollTop: i });
  }
  expect(readPickerMemory("asset:texture")).toBeUndefined();
  expect(readPickerMemory("key:63")).toEqual({ scrollTop: 63 });
});

test("grid helpers clamp zoom and chunk section items into rows", () => {
  expect(clampThumbnailZoom(20)).toBe(48);
  expect(clampThumbnailZoom(200)).toBe(144);
  expect(clampThumbnailZoom(96)).toBe(96);

  expect(gridColumnCount(320, 80, 4)).toBe(3);
  expect(gridColumnCount(100, 128, 4)).toBe(1);

  expect(chunkGridRows([1, 2, 3, 4, 5], 3)).toEqual([
    [1, 2, 3],
    [4, 5],
  ]);
});

test("picker scroll controller preserves browse scroll across zero-match unmounts, whitespace queries, search tab clicks, and delayed grid measurement", () => {
  expect(isBrowseQuery("")).toBe(true);
  expect(isBrowseQuery("   ")).toBe(true);
  expect(isBrowseQuery(" a ")).toBe(false);
  expect(isExactEmptyQuery("")).toBe(true);
  expect(isExactEmptyQuery(" ")).toBe(false);

  const key = "picker:test-scroll";
  const ctrl = createPickerScrollController(key);
  const el = { scrollTop: 0 };

  // Initial mount without saved memory
  expect(
    ctrl.tryRestore(el, { query: "", hasSections: true, isGrid: false, gridMeasured: false }),
  ).toBe("initial");

  // User scrolls down while input is exact-empty ""
  el.scrollTop = 180;
  ctrl.onScroll(180, "");
  expect(readPickerMemory(key)?.scrollTop).toBe(180);

  // Entering a whitespace-only query " " keeps browse results, but must NOT overwrite remembered scrollTop or reset to 0 on tab click
  ctrl.onQueryChange("", " ", 180);
  ctrl.onScroll(260, " ");
  expect(readPickerMemory(key)?.scrollTop).toBe(180);
  expect(ctrl.onTabSelect("project", " ")).toBe(false);
  expect(readPickerMemory(key)).toEqual({ scrollTop: 180, activeTab: "project" });

  // Clearing whitespace back to "" restores 180
  ctrl.onQueryChange(" ", "", null);
  const afterSpace = { scrollTop: 260 };
  expect(
    ctrl.tryRestore(afterSpace, {
      query: "",
      hasSections: true,
      isGrid: false,
      gridMeasured: false,
    }),
  ).toBe("restored");
  expect(afterSpace.scrollTop).toBe(180);

  // User scrolls to 220 then enters search with zero matches -> list unmounts (`target` becomes null)
  afterSpace.scrollTop = 220;
  ctrl.onScroll(220, "");
  ctrl.onQueryChange("", "zzz", 220);
  expect(
    ctrl.tryRestore(null, { query: "zzz", hasSections: false, isGrid: false, gridMeasured: false }),
  ).toBe("deferred");

  // Clicking a source tab while typing must NOT write scrollTop: 0 into browse memory
  expect(ctrl.onTabSelect("builtin", "zzz")).toBe(false);
  expect(readPickerMemory(key)).toEqual({ scrollTop: 220, activeTab: "builtin" });

  // Search scroll events must not overwrite browse memory
  ctrl.onScroll(0, "zzz");
  expect(readPickerMemory(key)?.scrollTop).toBe(220);

  // Clearing back to browse remounts the list and restores 220
  ctrl.onQueryChange("zzz", "", null);
  const remounted = { scrollTop: 0 };
  expect(
    ctrl.tryRestore(remounted, {
      query: "",
      hasSections: true,
      isGrid: false,
      gridMeasured: false,
    }),
  ).toBe("restored");
  expect(remounted.scrollTop).toBe(220);

  // Reopening a grid picker defers restore until ResizeObserver measures column width
  const gridCtrl = createPickerScrollController(key);
  const gridEl = { scrollTop: 0 };
  expect(
    gridCtrl.tryRestore(gridEl, {
      query: "",
      hasSections: true,
      isGrid: true,
      gridMeasured: false,
    }),
  ).toBe("deferred");
  expect(gridEl.scrollTop).toBe(0);
  expect(
    gridCtrl.tryRestore(gridEl, {
      query: "",
      hasSections: true,
      isGrid: true,
      gridMeasured: true,
    }),
  ).toBe("restored");
  expect(gridEl.scrollTop).toBe(220);

  // Clicking a tab only resets scrollTop to 0 when the query is exact-empty ""
  expect(gridCtrl.onTabSelect("project", " ")).toBe(false);
  expect(readPickerMemory(key)?.scrollTop).toBe(220);
  expect(gridCtrl.onTabSelect("project", "")).toBe(true);
  expect(readPickerMemory(key)).toEqual({ scrollTop: 0, activeTab: "project" });
});
