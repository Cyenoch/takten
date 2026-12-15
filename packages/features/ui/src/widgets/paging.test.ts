import { expect, test } from "bun:test";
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
  For,
  Scroll,
  signal,
  UiApi,
  uiPlugin,
  useDragged,
  type ScrollNode,
  type UiChild,
  type UiNode,
} from "../index";
import { inspect } from "../inspect";

const STEP = 1 / 60;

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

function pager() {
  let view!: ScrollNode;
  const t = setup(
    () =>
      (view = Scroll(
        { scroll: "horizontal", snap: true, width: 300, height: 100, gap: 10 },
        Array.from({ length: 5 }, (_, i) =>
          Box({ width: 300, shrink: 0 }, Box({ onPress() {} }, `Page ${i}`)),
        ),
      )),
  );
  const flick = (dx: number) => {
    t.pointer("down", 200, 80);
    for (let i = 1; i <= 4; i++) {
      t.pointer("move", 200 + (dx * i) / 4, 80);
      t.frames();
    }
    t.pointer("up", 200 + dx, 80);
  };
  return { ...t, view, flick };
}

test("a flick turns one page, however short or long, and it never rests between two", () => {
  const { view, flick, frames } = pager();
  const x = () => view.scroll.x();
  for (const [dx, page] of [
    [-30, 1],
    [-190, 2],
    [40, 1],
    [400, 0],
    [60, 0],
  ] as const) {
    flick(dx);
    frames(90);
    expect([x(), view.scroll.index()]).toEqual([page * 310, page]);
  }
});

test("caught in mid-turn by a tap, it still ends at a page, and a second finger does not move it", () => {
  const { view, frames, pointer } = pager();
  const x = () => view.scroll.x();
  view.scroll.toIndex(1);
  frames(4);
  expect(x() % 310).not.toBe(0);
  pointer("down", 200, 80);
  pointer("up", 200, 80);
  frames(90);
  expect(x() % 310).toBe(0);

  const rest = x();
  pointer("down", 200, 80);
  pointer("move", 180, 80);
  const held = x();
  pointer("down", 20, 80, 1, 2);
  pointer("move", 21, 80, 1, 2);
  expect(x()).toBe(held);
  pointer("up", 21, 80, 0, 2);
  pointer("up", 200, 80);
  frames(90);
  expect(x() % 310).toBe(0);
  expect(Math.abs(x() - rest)).toBeLessThanOrEqual(310);
});

test("a list still scrolls after the row under the finger was removed, and a thing after it was disabled", () => {
  const rows = signal(Array.from({ length: 10 }, (_, i) => i));
  const off = signal(false);
  let view!: ScrollNode;
  const t = setup(() =>
    DragArea(() => [
      (view = Scroll({ width: 100, height: 100 }, [
        For(rows, () => Box({ height: 50, shrink: 0, onPress() {} }), { animate: false }),
      ])),
      Draggable({ data: 1, width: 50, height: 50, disabled: off }),
      () => useDragged()() !== undefined && Box({ label: "carried" }),
    ]),
  );
  const touch = (type: "down" | "move" | "up", x: number, y: number, id: number) =>
    t.platform.input.emit({
      type: `pointer${type}`,
      id,
      pointerType: "touch",
      x,
      y,
      buttons: type === "up" ? 0 : 1,
    });
  touch("down", 20, 20, 1);
  rows.update((all) => all.slice(1));
  t.frames(2);
  touch("up", 20, 20, 1);
  touch("down", 20, 90, 2);
  touch("move", 20, 60, 2);
  touch("move", 20, 30, 2);
  expect(view.scroll.y()).toBeGreaterThan(0);
  touch("up", 20, 30, 2);

  const carried = () => JSON.stringify(inspect(t.ui.root)).includes("carried");
  touch("down", 20, 120, 3);
  off.set(true);
  touch("up", 20, 120, 3);
  off.set(false);
  t.frames();
  touch("down", 20, 120, 4);
  touch("move", 60, 120, 4);
  t.frames();
  expect(carried()).toBe(true);
});

test("it can start at a page, before anything is laid out", () => {
  let view!: ScrollNode;
  setup(() => {
    view = Scroll(
      { scroll: "horizontal", snap: true, width: 300, height: 100 },
      [0, 1, 2, 3].map(() => Box({ width: 300, shrink: 0 })),
    );
    view.scroll.toIndex(2, false);
    return view;
  });
  expect(view.scroll.x()).toBe(600);
});

test("it starts at that page also if the pages get their size later", () => {
  const width = signal(0);
  let view!: ScrollNode;
  const t = setup(() => {
    view = Scroll(
      { scroll: "horizontal", snap: true, width: 300, height: 100, padding: 1 },
      [0, 1, 2, 3].map(() => Box({ width, shrink: 0 })),
    );
    view.scroll.toIndex(2, false);
    return view;
  });
  width.set(300);
  t.frames(2);
  expect(view.scroll.index()).toBe(2);
  expect(view.scroll.x()).toBe(600);
});

test("wheel, shoulder buttons and focus also end at a page", () => {
  const { view, ui, frames, press } = pager();
  const x = () => view.scroll.x();
  (view.children[0] as UiNode).scroller?.by(120, 0);
  frames(90);
  expect(x()).toBe(310);
  ui.focus.move("right");
  press(5);
  frames(90);
  expect(x()).toBe(620);
  ui.focus.move("right");
  frames(90);
  expect(x() % 310).toBe(0);
});
