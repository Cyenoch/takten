import { describe, expect, test } from "bun:test";

import { autoFill, minmax, repeat, toLayoutStyle, type Style } from "../style";
import { darkTheme } from "../theme";
import { invalidate, intrinsicWidth, layoutTree } from "./engine";
import type { LayoutNode, LeafMeasure } from "./types";

interface TestNode extends LayoutNode {
  parent: TestNode | null;
  readonly children: TestNode[];
  layout: LayoutNode["layout"];
}

function box(style: Style, children: readonly TestNode[] = [], measure?: LeafMeasure): TestNode {
  const node: TestNode = {
    parent: null,
    children: [...children],
    layout: toLayoutStyle(style, darkTheme),
    measure,
    box: { x: 0, y: 0, width: 0, height: 0 },
    cache: undefined,
  };
  for (const child of children) child.parent = node;
  return node;
}

/** Words of 10 px per letter with 10 px spaces, on lines 20 px high, broken like a browser would. */
function text(content: string, style: Style = {}): TestNode {
  const words = content.split(" ").map((w) => w.length * 10);
  return box(style, [], {
    minWidth: () => Math.max(...words),
    maxWidth: () => words.reduce((sum, w) => sum + w + 10, -10),
    height(width) {
      let lines = 1;
      let used = -10;
      for (const w of words) {
        if (used >= 0 && used + 10 + w > width + 0.01) {
          lines++;
          used = w;
        } else used += 10 + w;
      }
      return lines * 20;
    },
  });
}

type Box = readonly [x: number, y: number, width: number, height: number];

const boxes = (node: TestNode): Box[] =>
  node.children.map(({ box: b }) => {
    const round = (v: number) => Math.round(v * 100) / 100 + 0;
    return [round(b.x), round(b.y), round(b.width), round(b.height)];
  });

/** Lays out `container` as an item of a 1000 x 1000 page that does not stretch it. */
function layout(style: Style, children: readonly TestNode[]): { self: Box; items: Box[] } {
  const container = box(style, children);
  const page = box({ align: "start" }, [container]);
  layoutTree(page, 1000, 1000);
  return { self: boxes(page)[0] as Box, items: boxes(container) };
}

const row = { direction: "row" } as const;

describe("flex", () => {
  test("grow shares the free space, shrink takes it back in proportion to the size", () => {
    const a = layout({ ...row, width: 300, height: 50 }, [
      box({ width: 60, grow: 1 }),
      box({ width: 60, grow: 2 }),
    ]);
    expect(a.items).toEqual([
      [0, 0, 120, 50],
      [120, 0, 180, 50],
    ]);
    const b = layout({ ...row, width: 300, height: 50 }, [
      box({ width: 200 }),
      box({ width: 400, shrink: 1 }),
      box({ width: 50, shrink: 0 }),
    ]);
    expect(b.items.map((i) => i[2])).toEqual([83.33, 166.67, 50]);
  });

  test("factors that sum to less than 1 leave space over", () => {
    const { items } = layout({ ...row, width: 200, height: 10 }, [
      box({ basis: 0, grow: 0.25 }),
      box({ basis: 0, grow: 0.25 }),
    ]);
    expect(items).toEqual([
      [0, 0, 50, 10],
      [50, 0, 50, 10],
    ]);
  });

  test("an item at its maximum gives the rest to the others; a minimum takes from them", () => {
    const capped = layout({ ...row, width: 300 }, [
      box({ grow: 1, maxWidth: 50 }),
      box({ grow: 1 }),
      box({ grow: 1 }),
    ]);
    expect(capped.items.map((i) => i[2])).toEqual([50, 125, 125]);
    const floored = layout({ ...row, width: 300 }, [
      box({ basis: 0, grow: 1, minWidth: 200 }),
      box({ basis: 0, grow: 1 }),
    ]);
    expect(floored.items.map((i) => i[2])).toEqual([200, 100]);
  });

  test("text does not shrink below its longest word, unless the item clips", () => {
    const { items } = layout({ ...row, width: 100 }, [text("wonderful day"), box({ width: 60 })]);
    expect(items).toEqual([
      [0, 0, 90, 40],
      [90, 0, 10, 40],
    ]);
    const clipped = layout({ ...row, width: 100 }, [
      text("wonderful day", { overflow: "hidden" }),
      box({ width: 60, shrink: 0 }),
    ]);
    expect(clipped.items.map((i) => i[2])).toEqual([40, 60]);
  });

  // The numbers of the next test and of the overlapping spans below are Chrome's.
  test("the content of a row counts with its longest word, even if the basis is smaller", () => {
    const { self, items } = layout(row, [text("abcde", { basis: 20 }), box({ width: 30 })]);
    expect(self).toEqual([0, 0, 80, 20]);
    expect(items).toEqual([
      [0, 0, 50, 20],
      [50, 0, 30, 20],
    ]);
  });

  test("a container without a width is as wide as its content, up to the room it has", () => {
    const short = layout({ ...row, padding: 5, gap: 10 }, [text("ab"), text("abc")]);
    expect(short.self).toEqual([0, 0, 70, 30]);
    const long = layout({ maxWidth: 100 }, [text("aaaa bbbb cccc")]);
    expect(long.self).toEqual([0, 0, 100, 40]);
    expect(long.items).toEqual([[0, 0, 100, 40]]);
  });

  test("justify places the free space", () => {
    const xs = (justify: Style["justify"]) =>
      layout({ ...row, width: 100, justify }, [box({ width: 20 }), box({ width: 20 })]).items.map(
        (i) => i[0],
      );
    expect(xs("start")).toEqual([0, 20]);
    expect(xs("center")).toEqual([30, 50]);
    expect(xs("end")).toEqual([60, 80]);
    expect(xs("between")).toEqual([0, 80]);
    expect(xs("around")).toEqual([15, 65]);
    expect(xs("evenly")).toEqual([20, 60]);
  });

  test("align places items across the line; auto margins take the space first", () => {
    const { items } = layout({ ...row, width: 100, height: 40, align: "center" }, [
      box({ width: 10, height: 10 }),
      box({ width: 10, height: 10, alignSelf: "end" }),
      box({ width: 10, alignSelf: "stretch" }),
      box({ width: 10, height: 10, marginLeft: "auto" }),
    ]);
    expect(items).toEqual([
      [0, 15, 10, 10],
      [10, 30, 10, 10],
      [20, 0, 10, 40],
      [90, 15, 10, 10],
    ]);
  });

  test("wrapped lines stretch to fill the container and respect both gaps", () => {
    const { items } = layout({ ...row, wrap: true, width: 100, height: 100, gap: 10 }, [
      box({ width: 50 }),
      box({ width: 40, height: 20 }),
      box({ width: 60, height: 10 }),
    ]);
    // Lines of 20 and 10 px share the remaining 60 px.
    expect(items).toEqual([
      [0, 0, 50, 50],
      [60, 0, 40, 20],
      [0, 60, 60, 10],
    ]);
  });

  test("reversed directions start from the other end", () => {
    const { items } = layout({ direction: "row-reverse", width: 100, height: 10 }, [
      box({ width: 20, marginLeft: 5 }),
      box({ width: 30 }),
    ]);
    expect(items).toEqual([
      [80, 0, 20, 10],
      [45, 0, 30, 10],
    ]);
    const wrapped = layout(
      { ...row, wrap: "reverse", width: 50, height: 40, alignContent: "start" },
      [box({ width: 40, height: 10 }), box({ width: 40, height: 20 })],
    );
    expect(wrapped.items.map((i) => i[1])).toEqual([30, 10]);
  });

  test("in a column, text wraps at the width it gets and pushes what follows", () => {
    const { self, items } = layout({ width: 100, padding: 10, borderWidth: 2, gap: 4 }, [
      text("aaaa bbbb"),
      box({ height: 10 }),
    ]);
    expect(items).toEqual([
      [12, 12, 76, 40],
      [12, 56, 76, 10],
    ]);
    expect(self).toEqual([0, 0, 100, 78]);
  });

  test("a minimum height is space to grow into", () => {
    const { self, items } = layout({ width: 50, minHeight: 100 }, [
      box({ height: 20 }),
      box({ grow: 1 }),
    ]);
    expect(self[3]).toBe(100);
    expect(items[1]).toEqual([0, 20, 50, 80]);
  });

  test("percentages refer to the container, and to nothing while its height is unknown", () => {
    const fixed = layout({ width: 200, height: 100 }, [box({ width: "50%", height: "25%" })]);
    expect(fixed.items).toEqual([[0, 0, 100, 25]]);
    const auto = box({ width: 200 }, [box({ height: "50%" }, [box({ height: 30 })])]);
    layout({ ...row, align: "start" }, [auto]);
    expect(boxes(auto)).toEqual([[0, 0, 200, 30]]);
  });

  test("the aspect ratio follows whichever side is known", () => {
    expect(layout({ width: 160 }, [box({ aspectRatio: 2 })]).items).toEqual([[0, 0, 160, 80]]);
    expect(layout({ ...row, height: 50 }, [box({ aspectRatio: 2 })]).items).toEqual([
      [0, 0, 100, 50],
    ]);
  });

  test("absolute children use the padding box and do not affect the others", () => {
    const { self, items } = layout({ width: 200, height: 100, borderWidth: 5, padding: 20 }, [
      box({ position: "absolute", inset: 10 }),
      box({ position: "absolute", right: 0, bottom: 0, width: 30, height: 20 }),
      box({ position: "absolute", left: 0, right: 0, width: 50, height: 10, marginX: "auto" }),
      box({ height: 10 }),
      box({ position: "absolute", width: "50%", height: 10, top: 0 }),
    ]);
    expect(self).toEqual([0, 0, 200, 100]);
    expect(items).toEqual([
      [15, 15, 170, 70],
      [165, 75, 30, 20],
      [75, 25, 50, 10],
      [25, 25, 150, 10],
      [25, 5, 95, 10],
    ]);
  });
});

describe("grid", () => {
  test("fr tracks share what fixed tracks and gaps leave", () => {
    const { items } = layout(
      { display: "grid", width: 320, columns: [100, "1fr", "3fr"], gap: 10, autoRows: 40 },
      [box({}), box({}), box({}), box({})],
    );
    expect(items).toEqual([
      [0, 0, 100, 40],
      [110, 0, 50, 40],
      [170, 0, 150, 40],
      [0, 50, 100, 40],
    ]);
  });

  test("1fr does not go below its content, minmax(0, 1fr) does", () => {
    const columns = (c: Style["columns"]) =>
      layout({ display: "grid", width: 100, columns: c }, [text("wonderful"), box({})]).items.map(
        (i) => i[2],
      );
    expect(columns(["1fr", "1fr"])).toEqual([90, 10]);
    expect(columns(repeat(2, minmax(0, "1fr")))).toEqual([50, 50]);
  });

  test("auto columns fit their content and stretch over the rest", () => {
    const { items } = layout({ display: "grid", width: 100, columns: ["auto", "auto"] }, [
      text("ab"),
      text("abcd"),
    ]);
    expect(items).toEqual([
      [0, 0, 40, 20],
      [40, 0, 60, 20],
    ]);
    const packed = layout(
      { display: "grid", width: 100, columns: ["auto", "auto"], justify: "center" },
      [text("ab"), text("abcd")],
    );
    expect(packed.items.map((i) => i[0])).toEqual([20, 40]);
  });

  test("auto-fill repeats as often as the minimum fits", () => {
    const { items } = layout(
      {
        display: "grid",
        width: 250,
        columns: [autoFill(minmax(70, "1fr"))],
        gap: 10,
        autoRows: 10,
      },
      [box({}), box({}), box({}), box({})],
    );
    expect(items).toEqual([
      [0, 0, 76.67, 10],
      [86.67, 0, 76.67, 10],
      [173.33, 0, 76.67, 10],
      [0, 20, 76.67, 10],
    ]);
  });

  test("placement: lines, negative lines, spans, and automatic items around them", () => {
    const { items } = layout({ display: "grid", width: 300, columns: 3, autoRows: 10 }, [
      box({ gridColumn: "1 / -1" }),
      box({ gridColumn: 2, gridRow: 2 }),
      box({}),
      box({ gridColumn: "span 2" }),
      box({}),
    ]);
    expect(items).toEqual([
      [0, 0, 300, 10],
      [100, 10, 100, 10],
      [0, 10, 100, 10],
      [0, 20, 200, 10],
      [200, 20, 100, 10],
    ]);
  });

  test("dense packing fills the holes that the normal order leaves", () => {
    const place = (autoFlow: Style["autoFlow"]) =>
      layout({ display: "grid", width: 200, columns: 2, autoRows: 10, autoFlow }, [
        box({}),
        box({ gridColumn: "span 2" }),
        box({}),
      ]).items[2];
    expect(place("row")).toEqual([0, 20, 100, 10]);
    expect(place("row dense")).toEqual([100, 0, 100, 10]);
  });

  test("an item spanning two columns widens them only as far as it needs", () => {
    const { self, items } = layout({ display: "grid", columns: ["auto", "auto"], columnGap: 10 }, [
      text("ab"),
      text("ab"),
      text("abcdefghi", { gridColumn: "span 2" }),
    ]);
    expect(self[2]).toBe(90);
    expect(items.map((i) => i[2])).toEqual([40, 40, 90]);
  });

  test("items that span overlapping rows share what they need", () => {
    const { self, items } = layout({ display: "grid", columns: [50, 50] }, [
      box({ gridRow: "1 / span 2", gridColumn: 1, height: 60 }),
      box({ gridRow: "2 / span 2", gridColumn: 2, height: 100 }),
    ]);
    expect(self).toEqual([0, 0, 100, 130]);
    expect(items[1]).toEqual([50, 30, 50, 100]);
  });

  test("rows are as high as their highest item, whose neighbours stretch", () => {
    const { self, items } = layout({ display: "grid", width: 100, columns: 2, rowGap: 5 }, [
      text("aaa bbb"),
      box({}),
      box({ height: 10, alignSelf: "end" }),
      box({ height: 30 }),
    ]);
    expect(self[3]).toBe(75);
    expect(items).toEqual([
      [0, 0, 50, 40],
      [50, 0, 50, 40],
      [0, 65, 50, 10],
      [50, 45, 50, 30],
    ]);
  });

  test("a stack is as large as its largest child and centres the others in it", () => {
    const { self, items } = layout({ display: "stack", justify: "center", align: "center" }, [
      box({ width: 100, height: 40 }),
      box({ width: 20, height: 20 }),
    ]);
    expect(self).toEqual([0, 0, 100, 40]);
    expect(items[1]).toEqual([40, 10, 20, 20]);
  });
});

describe("incremental layout", () => {
  test("a change only lays out its ancestors again, and only reports boxes that moved", () => {
    const leaf = text("ab");
    const changing = box({}, [leaf]);
    const clean = box({ grow: 1 }, [box({}, [text("x")]), box({}, [text("y")])]);
    const page = box(row, [changing, clean, box({ width: 10 })]);
    const root = box({}, [page]);
    const first = layoutTree(root, 500, 100);
    expect(layoutTree(root, 500, 100).placements).toBe(0);

    leaf.layout = toLayoutStyle({ height: 30 }, darkTheme);
    invalidate(leaf);
    const second = layoutTree(root, 500, 100);
    expect(second.moved).toEqual([leaf]);
    expect(second.placements).toBe(4);
    expect(first.placements).toBe(10);
  });

  test("a node that was hidden while it changed appears with its new size", () => {
    const leaf = box({ height: 10 });
    const panel = box({ display: "none" }, [leaf]);
    const root = box({ align: "start" }, [panel]);
    layoutTree(root, 100, 100);
    leaf.layout = toLayoutStyle({ height: 25, width: 5 }, darkTheme);
    invalidate(leaf);
    layoutTree(root, 100, 100);
    panel.layout = toLayoutStyle({}, darkTheme);
    invalidate(panel);
    layoutTree(root, 100, 100);
    expect(boxes(root)).toEqual([[0, 0, 5, 25]]);
  });
});

describe("percentage padding and baseline alignment", () => {
  const baselineLeaf = (w: number, h: number, base: number): TestNode =>
    box({ width: w, height: h }, [], {
      minWidth: () => w,
      maxWidth: () => w,
      height: () => h,
      baseline: () => base,
    });

  test("resolves percentage padding against parent box width in flex, grid, and absolute boxes", () => {
    const flexChild = box({ width: 50, height: 20 });
    const flexBox = box({ padding: "10%", paddingTop: "5%" }, [flexChild]);
    const gridChild = box({ height: 20 });
    const gridBox = box({ display: "grid", columns: ["1fr"], paddingLeft: "25%", width: 200 }, [
      gridChild,
    ]);
    const absChild = box({ position: "absolute", left: 0, top: 0, width: "100%", padding: "10%" }, [
      box({ height: 10 }),
    ]);

    const container = box({ width: 200, align: "start" }, [flexBox, gridBox, absChild]);
    const root = box({ align: "start" }, [container]);
    layoutTree(root, 400, 300);

    // Container width is 200: 10% = 20 on L/R/B, 5% = 10 on Top.
    expect(flexChild.box).toEqual({ x: 20, y: 10, width: 50, height: 20 });
    expect(flexBox.box).toEqual({ x: 0, y: 0, width: 90, height: 50 });

    // Grid item fills remaining 150px after 25% of 200 (= 50) left padding.
    expect(gridChild.box).toEqual({ x: 50, y: 0, width: 150, height: 20 });

    // Parent resize re-resolves percentage padding.
    container.layout = toLayoutStyle({ width: 100, align: "start" }, darkTheme);
    invalidate(container);
    layoutTree(root, 400, 300);
    expect(flexChild.box).toEqual({ x: 10, y: 5, width: 50, height: 20 });
    expect(flexBox.box).toEqual({ x: 0, y: 0, width: 70, height: 35 });
  });

  test("aligns Row children along first-line baseline across mixed text, containers, and boxes", () => {
    const small = baselineLeaf(30, 16, 12);
    const large = baselineLeaf(40, 32, 26);
    const nested = box({ paddingTop: 4 }, [baselineLeaf(20, 20, 14)]); // baseline = 4 + 14 = 18
    const solid = box({ width: 20, height: 10 }); // bottom edge = 10 acts as baseline
    const r = box({ display: "flex", direction: "row", align: "baseline", width: 200 }, [
      small,
      large,
      nested,
      solid,
    ]);
    layoutTree(box({ align: "start" }, [r]), 200, 200);

    // Max baseline is `large` at y = 26 -> large sits at y = 0.
    expect(large.box.y).toBe(0);
    expect(small.box.y).toBe(14); // 26 - 12
    expect(nested.box.y).toBe(8); // 26 - 18
    expect(solid.box.y).toBe(16); // 26 - 10
    expect(r.box.height).toBe(32); // max(14+16=30, 0+32=32, 8+24=32, 16+10=26)

    // alignSelf: "baseline" inside an align: "start" row only shifts baseline participants.
    const a = baselineLeaf(20, 14, 10);
    const b = baselineLeaf(20, 28, 22);
    a.layout = toLayoutStyle({ alignSelf: "baseline" }, darkTheme);
    b.layout = toLayoutStyle({ alignSelf: "baseline" }, darkTheme);
    const topItem = box({ width: 20, height: 40 });
    const rowSelf = box({ display: "flex", direction: "row", align: "start", width: 200 }, [
      a,
      b,
      topItem,
    ]);
    layoutTree(rowSelf, 200, 200);
    expect(b.box.y).toBe(0);
    expect(a.box.y).toBe(12); // 22 - 10
    expect(topItem.box.y).toBe(0);
  });

  test("grid auto-columns with percentage-padded children do not drift across relayouts and intrinsic queries preserve descendant invalidation", () => {
    const grandchild = box({ width: 50, height: 20 });
    const pctChild = box({ padding: "10%" }, [grandchild]);
    const grid = box({ display: "grid", columns: ["auto"], width: 200 }, [pctChild]);
    const root = box({ align: "start" }, [grid]);

    layoutTree(root, 400, 300);
    const initialW = pctChild.box.width;

    // Repeated invalidation + relayout on the Grid must produce identical widths (zero cumulative drift).
    for (let i = 0; i < 3; i++) {
      invalidate(grid);
      layoutTree(root, 400, 300);
      expect(pctChild.box.width).toBe(initialW);
    }

    // Running intrinsicWidth on a cached parent must neither corrupt percentage padding nor break descendant invalidation.
    const cachedChild = box({ padding: "10%" }, [box({ width: 40, height: 15 })]);
    const cachedParent = box({ width: 200 }, [cachedChild]);
    const host = box({ align: "start" }, [cachedParent]);
    layoutTree(host, 400, 300);
    const savedPaddingLeft = cachedChild.layout.padding.left;
    expect(savedPaddingLeft).toBe(20);

    expect(intrinsicWidth(cachedParent, "max")).toBe(40);
    expect(cachedChild.layout.padding.left).toBe(20);

    // Grandchild invalidation still propagates through cachedChild to cachedParent and relayouts on next pass.
    cachedChild.children[0]!.layout = toLayoutStyle({ width: 70, height: 15 }, darkTheme);
    invalidate(cachedChild.children[0]!);
    layoutTree(host, 400, 300);
    expect(cachedChild.children[0]!.box.width).toBe(70);
  });
});
