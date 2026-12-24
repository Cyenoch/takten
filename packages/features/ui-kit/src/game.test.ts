import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { GamepadSnapshot } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Box,
  DragArea,
  Draggable,
  DropTarget,
  FocusScope,
  inspectVectorGeometry,
  Row,
  Show,
  signal,
  Text,
  UiApi,
  uiPlugin,
  useDragged,
  type ReadSignal,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import {
  Button,
  Cooldown,
  Dialogue,
  ItemGrid,
  transfer,
  type ItemStack,
  type SlotMove,
} from "./index";

const STEP = 1 / 60;
const WEST = 2;
const CONFIRM = 0;
const RIGHT = 15;

function setup(view: () => UiChild) {
  const platform = headlessForTests({ viewport: { width: 400, height: 300 } });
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
  ui.mount(view);
  frames(2);
  const press = (button: number) => {
    const pad = (on: boolean): GamepadSnapshot => ({
      index: 0,
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, (_, i) => ({
        pressed: on && i === button,
        value: Number(on && i === button),
      })),
    });
    platform.input.setGamepads([pad(true)]);
    frames();
    platform.input.setGamepads([pad(false)]);
    frames();
  };
  const pointer = (type: "down" | "move" | "up", x: number, y: number, buttons = 1, id = 1) =>
    platform.input.emit({
      type: `pointer${type}`,
      id,
      pointerType: "mouse",
      x,
      y,
      buttons: type === "up" ? 0 : buttons,
    });
  return { ui, platform, frames, press, pointer };
}

test("pieces fill a slot up, what has no room stays, and other items only change places as a whole", () => {
  const max = () => 10;
  const [a, b] = [
    (count: number) => ({ item: "a", count }),
    (count: number) => ({ item: "b", count }),
  ];
  expect(transfer(a(7), undefined, { count: 4, max })).toEqual([a(3), a(4)]);
  expect(transfer(a(7), a(6), { max })).toEqual([a(3), a(10)]);
  expect(transfer(a(4), a(6), { max })).toEqual([undefined, a(10)]);
  expect(transfer(a(7), a(10), { max })).toEqual([a(7), a(10)]);
  expect(transfer(a(7), b(2), { max })).toEqual([b(2), a(7)]);
  expect(transfer(a(7), b(2), { count: 4, max })).toEqual([a(7), b(2)]);
});

function bag() {
  const slots = signal<readonly (ItemStack<string> | undefined)[]>([
    { item: "egg", count: 7 },
    undefined,
    { item: "egg", count: 1 },
  ]);
  const onMove = ({ from, to, count }: SlotMove) => {
    const next = [...slots.peek()];
    const source = next[from.index];
    if (source) [next[from.index], next[to.index]] = transfer(source, next[to.index], { count });
    slots.set(next);
  };
  let grid!: UiNode;
  let dragged!: ReadSignal<unknown>;
  const content = () => {
    dragged = useDragged();
    grid = ItemGrid({ slots, columns: 3, onMove }, (stack) => Text(() => stack().count));
    return grid;
  };
  const t = setup(() => FocusScope({}, () => DragArea(content)));
  return { ...t, counts: () => slots.peek().map((s) => s?.count ?? 0), grid, dragged };
}

test("with a gamepad alone, half of a stack goes into the next slot", () => {
  const t = bag();
  expect(t.ui.focus.focused?.parent?.id).toBe(t.grid.children[0]?.id);
  t.press(WEST);
  t.press(RIGHT);
  t.press(CONFIRM);
  expect(t.counts()).toEqual([3, 4, 1]);
  // The focus is on what was put down, so it can go on from there.
  t.press(CONFIRM);
  t.press(RIGHT);
  t.press(CONFIRM);
  expect(t.counts()).toEqual([3, 0, 5]);
});

test("the right mouse button drags half of a stack, the left one all of it", () => {
  const t = bag();
  const at = (i: number) => {
    const r = t.ui.rectOf(t.grid.children[i] as UiNode);
    return [r.x + r.width / 2, r.y + r.height / 2] as const;
  };
  const drag = (from: number, to: number, buttons: number) => {
    t.pointer("down", ...at(from), buttons);
    t.pointer("move", at(from)[0] + 12, at(from)[1], buttons);
    t.pointer("move", ...at(to), buttons);
    t.frames();
    t.pointer("up", ...at(to));
    t.frames();
  };
  drag(0, 1, 2);
  expect(t.counts()).toEqual([3, 4, 1]);
  drag(0, 2, 1);
  expect(t.counts()).toEqual([0, 4, 4]);
});

test("what the gamepad carries is put back when the mouse takes over", () => {
  const t = bag();
  t.press(RIGHT);
  t.press(CONFIRM);
  expect(t.dragged()).toBeDefined();
  t.pointer("down", 390, 290);
  t.pointer("up", 390, 290);
  t.frames(2);
  expect(t.dragged()).toBeUndefined();
  expect(t.counts()).toEqual([7, 0, 1]);
});

test("a second finger neither takes over what is carried nor drops it", () => {
  const t = bag();
  const at = (i: number) => {
    const r = t.ui.rectOf(t.grid.children[i] as UiNode);
    return [r.x + r.width / 2, r.y + r.height / 2] as const;
  };
  t.pointer("down", ...at(0));
  t.pointer("move", ...at(1));
  t.pointer("down", ...at(2), 1, 2);
  t.pointer("move", at(2)[0] + 20, at(2)[1] + 20, 1, 2);
  t.pointer("up", at(2)[0] + 20, at(2)[1] + 20, 0, 2);
  expect(t.counts()).toEqual([7, 0, 1]);
  t.pointer("up", ...at(1));
  expect(t.counts()).toEqual([0, 7, 1]);
});

test("nothing is dropped on a target that disappeared under it or is disabled", () => {
  const there = signal(true);
  const dropped: string[] = [];
  let thing!: UiNode;
  const t = setup(() =>
    DragArea(() =>
      Row({ align: "start" }, [
        (thing = Draggable({ data: 1, width: 50, height: 50 })),
        Show(there, () =>
          DropTarget({ width: 50, height: 50, onDrop: () => dropped.push("gone") }),
        ),
        DropTarget({ width: 50, height: 50, disabled: true, onDrop: () => dropped.push("off") }),
      ]),
    ),
  );
  expect(t.ui.rectOf(thing).width).toBe(50);
  const drag = (x: number) => {
    t.pointer("down", 25, 25);
    t.pointer("move", 40, 25);
    t.pointer("move", x, 25);
  };
  drag(125);
  t.pointer("up", 125, 25);
  drag(75);
  there.set(false);
  t.pointer("up", 75, 25);
  expect(dropped).toEqual([]);
});

test("what is taken out of the tree or covered neither drops nor is dropped on", () => {
  const thingThere = signal(true);
  const targetThere = signal(true);
  const covered = signal(false);
  const dropped: number[] = [];
  let thing!: UiNode;
  const t = setup(() =>
    DragArea(() => [
      FocusScope({ direction: "row", align: "start" }, () => {
        thing = Draggable({ data: 1, width: 50, height: 50 });
        return [
          () => thingThere() && thing,
          DropTarget({
            width: 50,
            height: 50,
            display: () => (targetThere() ? "flex" : "none"),
            onDrop: (data) => dropped.push(data as number),
          }),
        ];
      }),
      Show(covered, () =>
        Box({ position: "absolute", left: 50, top: 0, width: 50, height: 50, hit: "block" }),
      ),
    ]),
  );
  const drag = () => {
    t.pointer("down", 25, 25);
    t.pointer("move", 40, 25);
    t.pointer("move", 75, 25);
    t.frames();
  };
  const drop = () => {
    t.frames(2);
    t.pointer("up", 75, 25);
    t.frames(30);
    return dropped.length;
  };
  drag();
  expect(drop()).toBe(1);
  drag();
  targetThere.set(false);
  expect(drop()).toBe(1);
  targetThere.set(true);
  covered.set(true);
  t.frames(2);
  drag();
  expect(drop()).toBe(1);
  covered.set(false);
  t.frames(30);
  // Carried by the gamepad.
  t.press(CONFIRM);
  expect(t.ui.focus.focused).toBe(thing);
  thingThere.set(false);
  t.frames(60);
  expect(t.ui.focus.focused).not.toBe(thing);
  t.press(CONFIRM);
  expect(dropped.length).toBe(1);
});

test("a key that puts back what the mouse drags ends the drag", () => {
  const asked: unknown[] = [];
  const accepts = (data: unknown) => asked.push(data) > 0;
  const t = setup(() =>
    DragArea(() =>
      FocusScope({ direction: "row", align: "start" }, () => [
        Draggable({ data: 1, width: 50, height: 50 }),
        DropTarget({ width: 50, height: 50, accepts, onDrop: () => asked.push("dropped") }),
      ]),
    ),
  );
  t.pointer("down", 25, 25);
  t.pointer("move", 40, 25);
  for (let i = 0; i < 2; i++) {
    t.platform.input.emit({ type: "keydown", code: "Enter" });
    t.platform.input.emit({ type: "keyup", code: "Enter" });
    t.frames();
  }
  t.pointer("move", 75, 25);
  t.pointer("up", 75, 25);
  expect(asked).not.toContain(undefined);
  expect(asked).not.toContain("dropped");
});

test("a dialogue goes on with the gamepad after a tap", () => {
  let next = 0;
  const t = setup(() => FocusScope({}, () => Dialogue({ line: "Hi", onNext: () => next++ })));
  t.press(CONFIRM);
  t.pointer("down", 30, 30);
  t.pointer("up", 30, 30);
  expect(next).toBe(1);
  t.press(CONFIRM);
  expect(next).toBe(2);
});

test("a tap in the middle of a line shows all of it, the next one goes on", () => {
  const line = signal("Hello there, little egg.");
  let next = 0;
  let view!: UiNode;
  const t = setup(() => (view = Dialogue({ line, onNext: () => next++ })));
  const shown = () => (view.children[0] as UiNode).text?.visibleCharacters;
  t.frames(10);
  expect(shown()).toBeGreaterThan(0);
  t.press(CONFIRM);
  expect([shown(), next]).toEqual([-1, 0]);
  t.press(CONFIRM);
  expect(next).toBe(1);
  line.set("Run!");
  t.frames(2);
  expect(shown()).toBeGreaterThanOrEqual(0);
  t.press(CONFIRM);
  expect([shown(), next]).toEqual([-1, 1]);
});

test("a cooldown covers as much of its box as is left of it with zero steady vector rebuilds", () => {
  const left = signal(1);
  let node!: UiNode;
  const t = setup(() => Box({ width: 60, height: 40 }, (node = Cooldown({ left, radius: 8 }))));
  t.frames(2);
  const vectorChild = node.children[0]!;
  expect(vectorChild.vector?.kind).toBe("sector");
  const covered = () => {
    const geom = inspectVectorGeometry(vectorChild)!;
    // Sample a fine grid inside the 60x40 box to verify rounded-clip sector coverage fraction.
    let hits = 0;
    const cols = 60;
    const rows = 40;
    for (let r = 0; r < rows; r++) {
      const y = r + 0.5;
      for (let c = 0; c < cols; c++) {
        const x = c + 0.5;
        if (geom.containsPoint(x, y)) hits++;
      }
    }
    return hits;
  };
  const all = covered();
  expect(all).toBeGreaterThan(60 * 40 - 8 * 8);
  t.ui.resetDiagnostics();
  for (const share of [0.75, 0.5, 0.25]) {
    left.set(share);
    t.frames();
    expect(covered()).toBeCloseTo(all * share, -1);
  }
  expect(t.ui.diagnostics.vectorRebuilds).toBe(0);
  expect(t.ui.diagnostics.vectorGeometryBytes).toBe(0);
  left.set(0);
  t.frames();
  expect(covered()).toBe(0);
  expect(vectorChild.vector?.sweep).toBe(0);
});

describe("the first confirm after a click", () => {
  const confirm = {
    gamepad: (t: ReturnType<typeof setup>) => t.press(CONFIRM),
    keyboard: (t: ReturnType<typeof setup>) => {
      t.platform.input.emit({ type: "keydown", code: "Enter" });
      t.frames();
      t.platform.input.emit({ type: "keyup", code: "Enter" });
      t.frames();
    },
  };
  const clickOn = (t: ReturnType<typeof setup>, node: UiNode) => {
    const r = t.ui.rectOf(node);
    t.pointer("down", r.x + r.width / 2, r.y + r.height / 2);
    t.pointer("up", r.x + r.width / 2, r.y + r.height / 2);
    t.frames();
  };

  test.each(["gamepad", "keyboard"] as const)("goes on in a dialogue (%s)", (device) => {
    let next = 0;
    let dialogue!: UiNode;
    const t = setup(() =>
      FocusScope({}, () => [
        (dialogue = Dialogue({ line: "Hi", onNext: () => next++ })),
        Button({}, "Skip"),
      ]),
    );
    confirm[device](t);
    clickOn(t, dialogue);
    const before = next;
    confirm[device](t);
    expect(next).toBe(before + 1);
  });

  test("only shows the focus on a button, so nothing is bought twice", () => {
    let bought = 0;
    let buy!: UiNode;
    const t = setup(() =>
      FocusScope({}, () => [
        (buy = Button({ onPress: () => bought++ }, "Buy")),
        Button({}, "Leave"),
      ]),
    );
    confirm.gamepad(t);
    clickOn(t, buy);
    const before = bought;
    confirm.gamepad(t);
    expect(bought).toBe(before);
    confirm.gamepad(t);
    expect(bought).toBe(before + 1);
  });
});

test("Cooldown resolves transparent and theme percentages", () => {
  let clear!: UiNode;
  let accent!: UiNode;
  const t = setup(() => [
    (clear = Cooldown({ left: 0.5, color: "transparent" })),
    (accent = Cooldown({ left: 0.5, color: "accent/50" })),
  ]);
  t.frames(2);
  expect(clear.children[0]!.paint.opacity).toBe(0);
  expect(accent.children[0]!.paint.opacity).toBeCloseTo(0.5);
});
