import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { Rect } from "@takten/math";
import type { Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import {
  Box,
  Follow,
  FocusScope,
  signal,
  UiApi,
  uiPlugin,
  type UiChild,
  type UiNode,
} from "@takten/ui";

import { Menu, type MenuEntry } from "./menu";
import { Select, type SelectOption } from "./select";

const STEP = 1 / 60;

function setup(view: () => UiChild, viewport: Partial<Viewport> = {}) {
  const platform = headlessForTests({ viewport: { width: 800, height: 600, ...viewport } });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform })),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP);
    }
  };
  ui.mount(view, { safeArea: false });
  frames(2);
  const key = (code: string, framesAfter = 3) => {
    platform.input.emit({ type: "keydown", code });
    platform.input.emit({ type: "keyup", code });
    frames(framesAfter);
  };
  const click = (node: UiNode) => {
    const r = ui.rectOf(node);
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
    platform.input.emit({ type: "pointerdown", id: 1, pointerType: "mouse", x, y, buttons: 1 });
    platform.input.emit({ type: "pointerup", id: 1, pointerType: "mouse", x, y, buttons: 0 });
    frames(3);
  };
  const tap = (x: number, y: number) => {
    platform.input.emit({ type: "pointerdown", id: 1, pointerType: "mouse", x, y, buttons: 1 });
    platform.input.emit({ type: "pointerup", id: 1, pointerType: "mouse", x, y, buttons: 0 });
    frames(3);
  };
  return { ui, frames, key, click, tap };
}

/** The node labelled `label`, wherever it is drawn. */
function byLabel(root: UiNode, label: string): UiNode | undefined {
  if (root.label === label) return root;
  for (const child of root.children) {
    const found = byLabel(child, label);
    if (found) return found;
  }
  return undefined;
}

const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const labelOf = (node: UiNode | undefined) => node?.label;

/** A button that opens a menu of `items`, in a scope that has the keyboard. */
function withMenu(items: () => readonly MenuEntry[], trigger: Partial<Rect> = {}) {
  const open = signal(false);
  let button!: UiNode;
  const t = setup(() =>
    FocusScope({}, () => {
      button = Box({
        position: "absolute",
        left: trigger.x ?? 100,
        top: trigger.y ?? 100,
        width: trigger.width ?? 120,
        height: trigger.height ?? 40,
        label: "Open",
        autoFocus: true,
        onPress: () => open.set(true),
      });
      Menu({ open, onClose: () => open.set(false), anchor: button, items });
      return button;
    }),
  );
  return { ...t, open, button };
}

describe("Menu", () => {
  test.each(["confirm", "navigate then confirm"] as const)(
    "%s before anchor placement preserves the requested initial item",
    (input) => {
      const chosen: string[] = [];
      const t = setup(() => null);
      t.ui.mount(() => {
        const anchor = Follow({ space: "screen", at: { x: 160, y: 190 }, width: 20, height: 20 });
        Menu({
          anchor,
          open: true,
          onClose() {},
          initialId: "keep",
          items: [
            { id: "remove", label: "Remove", onSelect: () => chosen.push("remove") },
            { id: "keep", label: "Keep", onSelect: () => chosen.push("keep") },
          ],
        });
        return anchor;
      });
      if (input === "navigate then confirm") t.key("ArrowRight", 0);
      t.key("Enter", 0);
      expect(labelOf(t.ui.focus.focused)).toBeUndefined();
      t.frames();
      expect(chosen).toEqual([]);
      expect(labelOf(t.ui.focus.focused)).toBe("Keep");
      t.frames(2);
      expect(chosen).toEqual([]);
      expect(labelOf(t.ui.focus.focused)).toBe("Keep");
      t.key("Enter");
      expect(chosen).toEqual(["keep"]);
    },
  );

  test("arrow keys move through it past what is disabled, confirm chooses and gives the focus back", () => {
    const chosen: string[] = [];
    const t = withMenu(() => [
      { id: "a", label: "Attack", onSelect: () => chosen.push("a") },
      { id: "b", label: "Bag", disabled: true, onSelect: () => chosen.push("b") },
      { id: "sep", separator: true },
      { id: "c", label: "Cancel", onSelect: () => chosen.push("c") },
    ]);
    t.key("Enter");
    expect(t.open()).toBe(true);
    expect(labelOf(t.ui.focus.focused)).toBe("Attack");
    t.key("ArrowDown");
    expect(labelOf(t.ui.focus.focused)).toBe("Cancel");
    t.key("Enter");
    expect(chosen).toEqual(["c"]);
    expect(t.open()).toBe(false);
    t.frames(30);
    expect(t.ui.focus.focused).toBe(t.button);
  });

  test("Back closes it without choosing and gives the focus back", () => {
    const chosen: string[] = [];
    const t = withMenu(() => [{ id: "a", label: "Attack", onSelect: () => chosen.push("a") }]);
    t.key("Enter");
    t.key("Escape");
    expect(t.open()).toBe(false);
    expect(chosen).toEqual([]);
    t.frames(30);
    expect(t.ui.focus.focused).toBe(t.button);
  });

  test("an unavailable item can be reached, says why and is not chosen", () => {
    const chosen: string[] = [];
    const t = withMenu(() => [
      { id: "a", label: "Attack", onSelect: () => chosen.push("a") },
      {
        id: "buy",
        label: "Buy",
        unavailable: "Not enough gold",
        onSelect: () => chosen.push("buy"),
      },
    ]);
    t.key("Enter");
    t.key("ArrowDown");
    const buy = t.ui.focus.focused!;
    expect(labelOf(buy)).toBe("Buy");
    t.key("Enter");
    expect(chosen).toEqual([]);
    expect(t.open()).toBe(true);
    const texts: string[] = [];
    const walk = (n: UiNode) => {
      if (n.text?.value !== undefined && n.layout.display !== "none")
        texts.push(String(n.text.value));
      for (const c of n.children) walk(c);
    };
    walk(buy);
    expect(texts).toContain("Not enough gold");
  });

  test("a submenu opens toward it, Back closes only it, and choosing in it closes both", () => {
    const chosen: string[] = [];
    const t = withMenu(() => [
      {
        id: "items",
        label: "Items",
        items: [
          { id: "potion", label: "Potion", onSelect: () => chosen.push("potion") },
          { id: "ether", label: "Ether", onSelect: () => chosen.push("ether") },
        ],
      },
      { id: "run", label: "Run", onSelect: () => chosen.push("run") },
    ]);
    t.key("Enter");
    const items = t.ui.focus.focused!;
    expect(labelOf(items)).toBe("Items");
    t.key("ArrowRight");
    expect(labelOf(t.ui.focus.focused)).toBe("Potion");
    const potion = t.ui.rectOf(t.ui.focus.focused!);
    expect(potion.x).toBeGreaterThanOrEqual(t.ui.rectOf(items).x + t.ui.rectOf(items).width);
    t.key("Escape");
    expect(t.open()).toBe(true);
    t.frames(30);
    expect(t.ui.focus.focused).toBe(items);
    t.key("ArrowRight");
    t.key("ArrowDown");
    t.key("Enter");
    expect(chosen).toEqual(["ether"]);
    expect(t.open()).toBe(false);
  });

  test("with no room for one row it does not open, and the focus stays on its button", () => {
    // A button that leaves 26 units below it, less than a row, and none above.
    const t = withMenu(() => [{ id: "a", label: "Attack" }], { x: 100, y: 0, height: 560 });
    t.key("Enter");
    t.frames(3);
    expect(t.open()).toBe(false);
    t.frames(30);
    expect(t.ui.focus.focused).toBe(t.button);
  });
});

describe("Menu, while open", () => {
  test("an item that changes while open shows and does what it is now", () => {
    const chosen: string[] = [];
    const items = signal<readonly MenuEntry[]>([
      { id: "a", label: "Attack", onSelect: () => chosen.push("old") },
      { id: "b", label: "Bag" },
    ]);
    const t = withMenu(items);
    t.key("Enter");
    const first = t.ui.focus.focused!;
    expect(labelOf(first)).toBe("Attack");
    items.set([
      { id: "a", label: "Strike", onSelect: () => chosen.push("new") },
      { id: "b", label: "Bag" },
    ]);
    t.frames(2);
    expect(labelOf(first)).toBe("Strike");
    t.key("Enter");
    expect(chosen).toEqual(["new"]);
  });

  test("an item disabled while open cannot be chosen, also in a select", () => {
    const options = signal<readonly SelectOption<number>[]>([
      { value: 1, label: "One" },
      { value: 2, label: "Two" },
    ]);
    const value = signal(1);
    const t = setup(() => FocusScope({}, () => Select({ value, options, autoFocus: true })));
    t.key("Enter");
    t.key("ArrowDown");
    expect(labelOf(t.ui.focus.focused)).toBe("Two");
    const two = t.ui.focus.focused!;
    options.set([
      { value: 1, label: "One" },
      { value: 2, label: "Two", disabled: true },
    ]);
    t.frames(2);
    t.ui.focus.set(two);
    t.key("Enter");
    expect(value()).toBe(1);
  });

  test("a row added above while open does not take the focus", () => {
    const items = signal<readonly MenuEntry[]>([
      { id: "a", label: "Attack" },
      { id: "b", label: "Bag" },
    ]);
    const t = withMenu(items);
    t.key("Enter");
    t.key("ArrowDown");
    expect(labelOf(t.ui.focus.focused)).toBe("Bag");
    items.set([{ id: "z", label: "Zap" }, ...items.peek()]);
    t.frames(5);
    expect(labelOf(t.ui.focus.focused)).toBe("Bag");
  });

  test.each(["choosing in it", "closing from outside"] as const)(
    "after %s, it opens again without its submenu",
    (how) => {
      const t = withMenu(() => [
        {
          id: "items",
          label: "Items",
          items: [{ id: "potion", label: "Potion", onSelect() {} }],
        },
      ]);
      t.key("Enter");
      t.key("ArrowRight");
      expect(labelOf(t.ui.focus.focused)).toBe("Potion");
      if (how === "choosing in it") t.key("Enter");
      else t.open.set(false);
      t.frames(30);
      expect(t.open()).toBe(false);
      t.ui.focus.set(t.button);
      t.key("Enter");
      t.frames(5);
      expect(labelOf(t.ui.focus.focused)).toBe("Items");
      const potions: UiNode[] = [];
      const walk = (n: UiNode) => {
        if (n.label === "Potion") potions.push(n);
        for (const c of n.children) walk(c);
      };
      walk(t.ui.root);
      expect(potions).toEqual([]);
    },
  );

  test("with a submenu open, one press on another row of its parent closes it and acts on that row", () => {
    const chosen: string[] = [];
    const t = withMenu(() => [
      { id: "items", label: "Items", items: [{ id: "potion", label: "Potion", onSelect() {} }] },
      { id: "run", label: "Run", onSelect: () => chosen.push("run") },
    ]);
    t.key("Enter");
    t.key("ArrowRight");
    expect(byLabel(t.ui.root, "Potion")).toBeDefined();
    t.click(byLabel(t.ui.root, "Run")!);
    expect(chosen).toEqual(["run"]);
    expect(t.open()).toBe(false);
  });

  test("a press outside the whole menu closes it and does nothing else", () => {
    let behind = 0;
    const open = signal(false);
    let button!: UiNode;
    const t = setup(() =>
      FocusScope({}, () => [
        Box({
          position: "absolute",
          left: 600,
          top: 400,
          width: 100,
          height: 100,
          onPress: () => behind++,
        }),
        (() => {
          button = Box({
            position: "absolute",
            left: 100,
            top: 100,
            width: 120,
            height: 40,
            autoFocus: true,
            onPress: () => open.set(true),
          });
          Menu({
            open,
            onClose: () => open.set(false),
            anchor: button,
            items: [{ id: "items", label: "Items", items: [{ id: "potion", label: "Potion" }] }],
          });
          return button;
        })(),
      ]),
    );
    t.key("Enter");
    t.key("ArrowRight");
    expect(byLabel(t.ui.root, "Potion")).toBeDefined();
    t.tap(650, 450);
    expect(open()).toBe(false);
    expect(behind).toBe(0);
  });

  test("a select's own option view follows a relabelled option", () => {
    const options = signal<readonly SelectOption<number>[]>([{ value: 1, label: "One" }]);
    const t = setup(() =>
      FocusScope({}, () =>
        Select({
          value: 1,
          options,
          autoFocus: true,
          renderOption: (o) => Box({ label: `custom ${String(o.label)}` }),
        }),
      ),
    );
    t.key("Enter");
    expect(byLabel(t.ui.root, "custom One")).toBeDefined();
    options.set([{ value: 1, label: "Uno" }]);
    t.frames(3);
    expect(byLabel(t.ui.root, "custom Uno")).toBeDefined();
  });

  test("moving past the last item leads back to the first", () => {
    const t = withMenu(() => [
      { id: "a", label: "Attack" },
      { id: "b", label: "Bag" },
    ]);
    t.key("Enter");
    t.key("ArrowUp");
    expect(labelOf(t.ui.focus.focused)).toBe("Bag");
  });

  test("a submenu that had to go left opens with left", () => {
    const t = withMenu(
      () => [
        {
          id: "items",
          label: "Items",
          items: [{ id: "potion", label: "A potion with a long name", onSelect() {} }],
        },
      ],
      { x: 640, y: 100, width: 150 },
    );
    t.key("Enter");
    const items = t.ui.focus.focused!;
    t.key("ArrowRight");
    const potion = t.ui.focus.focused!;
    expect(labelOf(potion)).toBe("A potion with a long name");
    expect(t.ui.rectOf(potion).x).toBeLessThan(t.ui.rectOf(items).x);
    t.key("Escape");
    t.frames(30);
    expect(t.ui.focus.focused).toBe(items);
    t.key("ArrowLeft");
    expect(labelOf(t.ui.focus.focused)).toBe("A potion with a long name");
  });
});

describe("Select", () => {
  test("a long list in the middle of the screen shrinks to the room, off its select, with the chosen option in view", () => {
    const options = Array.from({ length: 40 }, (_, i) => ({ value: i, label: `Option ${i}` }));
    const value = signal(39);
    let select!: UiNode;
    const t = setup(
      () =>
        FocusScope({}, () =>
          Box(
            { position: "absolute", left: 100, top: 300, width: 200 },
            (select = Select({ value, options, autoFocus: true })),
          ),
        ),
      { height: 640 },
    );
    t.key("Enter");
    t.frames(30);
    const focused = t.ui.focus.focused!;
    expect(labelOf(focused)).toBe("Option 39");
    let list: UiNode | undefined;
    for (let n: UiNode | null = focused; n; n = n.parent) if (n.role === "listbox") list = n;
    const l = t.ui.rectOf(list!);
    const s = t.ui.rectOf(select);
    expect(overlaps(l, s)).toBe(false);
    // It takes the larger room, above or below, less the gap and the margin.
    const room = Math.max(s.y - 6 - 8, 640 - 8 - (s.y + s.height) - 6);
    expect(l.height).toBeLessThanOrEqual(room + 0.5);
    expect(l.height).toBeGreaterThan(room - 2);
    const f = t.ui.rectOf(focused);
    expect(f.y).toBeGreaterThanOrEqual(l.y - 0.5);
    expect(f.y + f.height).toBeLessThanOrEqual(l.y + l.height + 0.5);
    t.key("Enter");
    expect(value()).toBe(39);
  });
});
