import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import {
  Box,
  Column,
  Grid,
  DragArea,
  Scroll,
  Text,
  UiApi,
  uiPlugin,
  type ScrollNode,
  type UiNode,
} from "@takten/ui";
import {
  Button,
  Checkbox,
  Dialogue,
  ItemGrid,
  ListBox,
  NumberInput,
  PageDots,
  Select,
  Slider,
  Split,
  Tabs,
  TextInput,
  Toggle,
  Tree,
} from "./index";

const PHONE = { width: 844, height: 390 };
const DESKTOP = { width: 1280, height: 720 };

function show(viewport: { width: number; height: number }, view: () => UiNode | UiNode[]) {
  const platform = headlessForTests({ viewport });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, scale: (v) => v.height / 720 })),
  );
  const ui = app.get(UiApi);
  ui.mount(view);
  const frames = (n: number) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(1000 / 60);
      app.frame(1 / 60);
    }
  };
  frames(30);
  const { scale } = ui.viewport.peek();
  /** CSS px around the middle of a node in which a finger reaches it or what is in it. */
  const reach = (node: UiNode) => {
    const r = ui.rectOf(node);
    const [cx, cy] = [r.x + r.width / 2, r.y + r.height / 2];
    const hits = (x: number, y: number) => {
      let n: UiNode | null = ui.hitTest(x * scale, y * scale) ?? null;
      while (n && n !== node) n = n.parent;
      return n === node;
    };
    const along = (dx: number, dy: number) => {
      let d = 0;
      while (d < 100 && hits(cx + (dx * (d + 0.5)) / scale, cy + (dy * (d + 0.5)) / scale))
        d += 0.5;
      return d;
    };
    return {
      width: along(-1, 0) + along(1, 0),
      height: along(0, -1) + along(0, 1),
    };
  };
  /** The box itself, and what is left of it next to its neighbours: that is measured in steps of half a pixel. */
  const expectFinger = (node: UiNode) => {
    expect(Math.min(node.box.width, node.box.height) * scale).toBeGreaterThanOrEqual(44 - 1e-6);
    const { width, height } = reach(node);
    expect(Math.min(width, height)).toBeGreaterThanOrEqual(43);
  };
  const tap = (x: number, y: number) => {
    for (const type of ["pointerdown", "pointerup"] as const)
      platform.input.emit({
        type,
        id: 1,
        pointerType: "touch",
        x: x * scale,
        y: y * scale,
        buttons: type === "pointerdown" ? 1 : 0,
      });
    frames(30);
  };
  return { ui, platform, frames, reach, expectFinger, tap, scale };
}

const byRole = (root: UiNode, role: string): UiNode[] => [
  ...(root.role === role ? [root] : []),
  ...root.children.flatMap((c) => byRole(c, role)),
];

const items = ["a", "b", "c"];
const controls: Record<string, () => UiNode> = {
  "small button": () => Button({ size: "sm", onPress() {} }, "i"),
  toggle: () => Toggle({ value: false }),
  checkbox: () => Checkbox({ value: false }),
  slider: () => Slider({ value: 0.5 }),
  select: () => Select({ value: 1, options: [{ value: 1, label: "One" }] }),
  "text input": () => TextInput({ value: "" }),
  dialogue: () => Dialogue({ line: "Hi", padding: 0, onNext() {} }),
};

test.each(Object.keys(controls))("a %s is at least 44 CSS px large on a phone", (name) => {
  let node!: UiNode;
  const t = show(PHONE, () =>
    Column({ padding: 100, align: "start" }, (node = (controls[name] as () => UiNode)())),
  );
  t.expectFinger(node);
});

test("neighbours in lists, tabs and grids are at least 44 CSS px large on a phone", () => {
  const t = show(PHONE, () =>
    Column({ width: 900, height: 700 }, [
      Tabs({
        value: "a",
        tabs: items.map((id) => ({ id, label: "i", content: () => Box({}) })),
      }),
      ListBox({ items, by: (i) => i, selected: new Set<string>(), height: 260 }, (i) => Text(i)),
      Tree(
        { roots: items, by: (i) => i, childrenOf: () => [], expanded: new Set(), height: 260 },
        (i) => Text(i),
      ),
    ]),
  );
  for (const role of ["tab", "option", "treeitem"]) {
    const found = byRole(t.ui.root, role);
    expect(found.length).toBe(3);
    for (const node of found) {
      t.expectFinger(node);
    }
  }
});

test("the arrow of a tree and the options of a select are at least 44 CSS px large on a phone", () => {
  let select!: UiNode;
  const options = items.map((value) => ({ value, label: value }));
  const t = show(PHONE, () =>
    Column({ width: 900, height: 700 }, [
      (select = Select({ value: "a", options })),
      Tree(
        {
          roots: items,
          by: (i) => i,
          childrenOf: (i) => (i === "b" ? ["b1"] : []),
          expanded: new Set(),
          height: 300,
        },
        (i) => Text(i),
      ),
    ]),
  );
  const row = byRole(t.ui.root, "treeitem")[1] as UiNode;
  const arrow = t.reach(row.children[0] as UiNode);
  expect(Math.min(arrow.width, arrow.height)).toBeGreaterThanOrEqual(43);
  const { x, y } = t.ui.rectOf(select);
  t.tap(x + 20, y + 20);
  const found = byRole(t.ui.root, "option");
  expect(found.length).toBe(3);
  for (const option of found) t.expectFinger(option);
});

test("the divider of a split and the slots of a grid are at least 44 CSS px large on a phone", () => {
  let split!: UiNode;
  let grid!: UiNode;
  const t = show(PHONE, () =>
    Column({ width: 900, height: 700 }, [
      (split = Split({ value: 0.5, height: 200 }, [Box({}), Box({})])),
      DragArea(
        () =>
          (grid = ItemGrid({ slots: [undefined, undefined], columns: 2, onMove() {} }, () =>
            Box({}),
          )),
      ),
    ]),
  );
  const divider = split.children[1] as UiNode;
  t.expectFinger(divider);
  for (const slot of grid.children) t.expectFinger(slot);
});

test("the halves of the page dots turn pages on a phone", () => {
  let scroll!: ScrollNode;
  let dots!: UiNode;
  const t = show(PHONE, () => [
    (scroll = Scroll(
      { scroll: "horizontal", snap: true, width: 300, height: 100 },
      items.map(() => Box({ width: 300, height: 100, shrink: 0 })),
    )),
    Column({ align: "start" }, (dots = PageDots({ of: scroll }))),
  ]);
  const r = t.ui.rectOf(dots);
  expect(r.width * t.scale).toBeGreaterThanOrEqual(88);
  expect(r.height * t.scale).toBeGreaterThanOrEqual(44 - 1e-6);
  t.tap(r.x + r.width * 0.9, r.y + 5);
  expect(scroll.scroll.index()).toBe(1);
  t.tap(r.x + r.width * 0.1, r.y + 5);
  expect(scroll.scroll.index()).toBe(0);
});

test.each([PHONE, DESKTOP])("controls stay as large as what is in them, %o", (viewport) => {
  let toggle!: UiNode;
  let label!: UiNode;
  let bubble!: UiNode;
  const t = show(viewport, () => [
    Box(
      { width: 200 },
      Tabs({
        value: "a",
        tabs: ["Inventory", "Equipment", "Achievements"].map((id) => ({
          id,
          label: id,
          content: () => Box({}),
        })),
      }),
    ),
    Grid({ width: 300, columns: ["auto", "1fr"] }, [
      (toggle = Toggle({ value: false }, (label = Text("Music and sounds")))),
      Box({ width: 900 }),
    ]),
    Column(
      { height: 20 },
      (bubble = Dialogue({ line: "One line that needs several rows ".repeat(9), onNext() {} })),
    ),
  ]);
  const tabs = byRole(t.ui.root, "tab");
  expect(tabs.length).toBe(3);
  for (const tab of tabs) {
    const text = tab.children[0] as UiNode;
    expect(tab.box.width).toBeGreaterThanOrEqual(text.box.width + 32);
    expect(text.box.width).toBeGreaterThan(50);
  }
  expect(toggle.box.width).toBeGreaterThan(label.box.width + 46);
  expect(bubble.box.height).toBeGreaterThan((bubble.children[0] as UiNode).box.height);
});

test("a list still shows the same rows when the phone is turned", () => {
  const many = Array.from({ length: 300 }, (_, i) => `i${i}`);
  let list!: ScrollNode;
  const t = show(
    PHONE,
    () =>
      (list = ListBox(
        { items: many, by: (i) => i, selected: new Set<string>(), height: 300 },
        (i) => Text(i),
      )),
  );
  const top = () => {
    const { y } = t.ui.rectOf(list);
    const rows = byRole(list, "option").filter(
      (r) => t.ui.rectOf(r).y + t.ui.rectOf(r).height > y + 1,
    );
    return rows
      .map((r) => ({ y: t.ui.rectOf(r).y, text: r.children[0]?.text?.value }))
      .sort((a, b) => a.y - b.y)[0]?.text;
  };
  list.scroll.scrollTo({ y: 5000 }, false);
  t.frames(2);
  const before = top();
  expect(before).not.toBe("i0");
  t.platform.setViewport({ width: 390, height: 844 });
  t.frames(2);
  expect(top()).toBe(before);
  t.platform.setViewport(PHONE);
  t.frames(2);
  list.scroll.scrollTo({ y: 1e9 }, false);
  t.frames(2);
  t.platform.setViewport({ width: 390, height: 844 });
  t.frames(2);
  const end = t.ui.rectOf(list).y + 300;
  const last = byRole(list, "option").find((r) => r.children[0]?.text?.value === "i299") as UiNode;
  expect(t.ui.rectOf(last).y + last.box.height).toBeCloseTo(end, 0);
  const beforeEnd = top();
  t.platform.setViewport(PHONE);
  t.frames(2);
  expect(top()).toBe(beforeEnd);
});

test("a tap on the place of the missing arrow selects a row without children", () => {
  let chosen: string | undefined;
  const t = show(PHONE, () =>
    Tree(
      {
        roots: items,
        by: (i) => i,
        childrenOf: () => [],
        expanded: new Set(),
        selected: "",
        onSelect: (i) => (chosen = i),
        width: 400,
        height: 300,
      },
      (i) => Text(i),
    ),
  );
  const row = byRole(t.ui.root, "treeitem")[1] as UiNode;
  const arrow = t.ui.rectOf(row.children[0] as UiNode);
  t.tap(arrow.x + arrow.width / 2, arrow.y + arrow.height / 2);
  expect(chosen).toBe("b");
});

test("a large screen keeps the sizes of the theme", () => {
  let button!: UiNode;
  let number!: UiNode;
  const t = show(DESKTOP, () =>
    Column({ align: "start" }, [
      (button = Button({ size: "sm", onPress() {} }, "i")),
      (number = NumberInput({ value: 1 })),
    ]),
  );
  expect([button.box.width, button.box.height]).toEqual([36, 36]);
  expect(t.ui.rectOf(number).height).toBeLessThan(60);
});
