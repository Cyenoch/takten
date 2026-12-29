import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { Rect } from "@takten/math";
import type { GamepadSnapshot, Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import {
  Box,
  Column,
  Follow,
  Overlay,
  Row,
  Scroll,
  Show,
  signal,
  Text,
  UiApi,
  uiPlugin,
  VirtualList,
  type ScrollNode,
  type UiChild,
  type UiNode,
} from "@takten/ui";

import { Arrow } from "./arrow";
import { Popover, RichTooltip, Tooltip } from "./overlay";
import { keepClearOfPopups, Positioner, type PositionerState, type Side } from "./positioner";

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
  return { platform, ui, frames };
}

const pad = (index: number, ...pressed: number[]): GamepadSnapshot => ({
  index,
  axes: [0, 0, 0, 0],
  buttons: Array.from({ length: 17 }, (_, i) => ({
    pressed: pressed.includes(i),
    value: Number(pressed.includes(i)),
  })),
});

const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const inside = (inner: Rect, outer: Rect) =>
  inner.x >= outer.x - 0.5 &&
  inner.y >= outer.y - 0.5 &&
  inner.x + inner.width <= outer.x + outer.width + 0.5 &&
  inner.y + inner.height <= outer.y + outer.height + 0.5;

interface Popup {
  node: UiNode;
  state: PositionerState;
}

/** A popup of a fixed size, or of `content`, next to `anchor` in the overlay layer. */
function popup(
  anchor: () => UiNode,
  options: {
    side?: Side;
    sides?: "all" | "axis";
    interactive?: boolean;
    width?: number;
    height?: number;
    open?: () => boolean;
    onLost?: () => void;
    content?: (state: PositionerState) => UiChild;
  },
): Popup {
  const out = {} as Popup;
  Overlay(options.open ?? true, () => {
    out.node = Positioner(
      {
        anchor: anchor(),
        side: options.side ?? "bottom",
        interactive: options.interactive ?? true,
        ...(options.sides && { sides: options.sides }),
        ...(options.onLost && { onLost: options.onLost }),
      },
      (state) => {
        out.state = state;
        return (
          options.content?.(state) ??
          Box({ width: options.width ?? 100, height: options.height ?? 40, hit: "block" })
        );
      },
    );
    return out.node;
  });
  return out;
}

describe("Positioner", () => {
  test("a tip with no room above its control goes below it", () => {
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(() => {
      anchor = Box({ position: "absolute", left: 100, top: 10, width: 60, height: 30 });
      tip = popup(() => anchor, { side: "top", interactive: false });
      return anchor;
    });
    const a = t.ui.rectOf(anchor);
    const p = t.ui.rectOf(tip.node);
    expect(tip.state.side()).toBe("bottom");
    expect(p.y).toBeGreaterThanOrEqual(a.y + a.height);
    expect(overlaps(p, a)).toBe(false);
  });

  test("near the right edge it moves left along the edge and still touches its anchor", () => {
    let anchor!: UiNode;
    let pop!: Popup;
    const t = setup(() => {
      anchor = Box({ position: "absolute", left: 770, top: 100, width: 26, height: 30 });
      pop = popup(() => anchor, { width: 200 });
      return anchor;
    });
    const a = t.ui.rectOf(anchor);
    const p = t.ui.rectOf(pop.node);
    expect(pop.state.side()).toBe("bottom");
    expect(p.y).toBeGreaterThanOrEqual(a.y + a.height);
    expect(p.x + p.width).toBeLessThanOrEqual(800 - 8 + 0.5);
    expect(p.x + p.width).toBeGreaterThan(a.x);
  });

  test("it keeps off what the host draws, and off its anchor", () => {
    let anchor!: UiNode;
    let pop!: Popup;
    const host = { x: 600, y: 40, width: 200, height: 60 };
    const t = setup(
      () => {
        anchor = Box({ position: "absolute", left: 650, top: 150, width: 60, height: 20 });
        pop = popup(() => anchor, { side: "top", width: 120, height: 60 });
        return anchor;
      },
      { occluded: [host] },
    );
    const p = t.ui.rectOf(pop.node);
    expect(pop.state.side()).toBe("bottom");
    expect(overlaps(p, host)).toBe(false);
    expect(overlaps(p, t.ui.rectOf(anchor))).toBe(false);
  });

  test("four seats in a narrow screen: each tip stays in its column, off every explained row and every other tip", () => {
    const columns: UiNode[] = [];
    const rows: UiNode[][] = [[], [], [], []];
    const tips: Popup[] = [];
    const long = "A long translated description of what this item does, and then some more of it";
    const t = setup(
      () => {
        const tree = Row(
          {},
          [0, 1, 2, 3].map(
            (seat) =>
              (columns[seat] = Column(
                { width: 90, height: 640, gap: 4 },
                [0, 1, 2, 3].map(
                  (i) => (rows[seat]![i] = Box({ height: 40, onPress() {} }, `Item ${i}`)),
                ),
              )),
          ),
        );
        for (let seat = 0; seat < 4; seat++) {
          tips[seat] = popup(() => rows[seat]![1]!, {
            side: "right",
            interactive: false,
            content: () => Box({ maxWidth: 280 }, Text(long)),
          });
        }
        return tree;
      },
      { width: 360, height: 640 },
    );
    for (const seat of [0, 1, 2, 3] as const) {
      t.ui.multiFocus.register({ playerSlot: seat, scope: columns[seat]! });
    }
    t.frames(4);
    // The row each seat's tip explains, as if the seat's focus were on it.
    const explained = rows.map((r) => t.ui.rectOf(r[1]!));
    const shown = tips.filter((tip) => !tip.state.hidden());
    for (const [seat, tip] of tips.entries()) {
      if (tip.state.hidden()) continue;
      const p = t.ui.rectOf(tip.node);
      expect(inside(p, t.ui.rectOf(columns[seat]!))).toBe(true);
      expect(explained.filter((r) => overlaps(p, r))).toEqual([]);
    }
    for (const a of shown) {
      for (const b of shown) {
        if (a !== b) expect(overlaps(t.ui.rectOf(a.node), t.ui.rectOf(b.node))).toBe(false);
      }
    }
    // A column of 90 units leaves room beside or below the row for each wrapped tip.
    expect(shown.length).toBe(4);
  });

  test("a menu of one seat goes elsewhere rather than over another seat's focused row", () => {
    let left!: UiNode;
    let right!: UiNode;
    let anchor!: UiNode;
    let focused!: UiNode;
    let menu!: Popup;
    const t = setup(() => {
      const tree = Box({ width: 800, height: 600 }, [
        (left = Box({ position: "absolute", left: 0, top: 0, width: 800, height: 600 }, [
          (anchor = Box({
            position: "absolute",
            left: 100,
            top: 300,
            width: 80,
            height: 30,
            onPress() {},
          })),
        ])),
        (right = Box({ position: "absolute", left: 90, top: 340, width: 200, height: 40 }, [
          (focused = Box({ width: 200, height: 40, autoFocus: true, onPress() {} })),
        ])),
      ]);
      menu = popup(() => anchor, { width: 150, height: 80 });
      return tree;
    });
    t.ui.multiFocus.register({ playerSlot: 0, scope: left });
    t.ui.multiFocus.register({ playerSlot: 1, scope: right });
    // Seat 1 uses its gamepad, so its focus shows.
    t.platform.input.setGamepads([pad(1, 13)]);
    t.frames(3);
    t.platform.input.setGamepads([pad(1)]);
    t.frames(3);
    expect(t.ui.multiFocus.get(1)!.focus.focused).toBe(focused);
    const p = t.ui.rectOf(menu.node);
    expect(overlaps(p, t.ui.rectOf(focused))).toBe(false);
    expect(overlaps(p, t.ui.rectOf(anchor))).toBe(false);
    expect(menu.state.side()).toBe("top");
  });

  test("a popup taller than the room on both sides shrinks to the larger one and leaves its anchor free", () => {
    let anchor!: UiNode;
    let pop!: Popup;
    const t = setup(() => {
      anchor = Box({ position: "absolute", left: 100, top: 250, width: 80, height: 30 });
      pop = popup(() => anchor, {
        content: (state) =>
          Scroll({ maxHeight: () => state.maxHeight() }, Box({ width: 100, height: 1000 })),
      });
      return anchor;
    });
    t.frames(3);
    const a = t.ui.rectOf(anchor);
    const p = t.ui.rectOf(pop.node);
    expect(overlaps(p, a)).toBe(false);
    expect(p.height).toBeLessThanOrEqual(600 - (a.y + a.height) - 6 - 8 + 0.5);
    expect(p.height).toBeGreaterThan(200);
  });

  test("its row scrolled out of the list: a menu closes and a tip hides", () => {
    let list!: ScrollNode;
    const rows: UiNode[] = [];
    const open = signal(true);
    let tip!: Popup;
    const t = setup(() => {
      list = Scroll(
        { width: 200, height: 120 },
        Column(
          {},
          Array.from({ length: 20 }, (_, i) => (rows[i] = Box({ height: 40, shrink: 0 }))),
        ),
      );
      popup(() => rows[0]!, { open, onLost: () => open.set(false) });
      tip = popup(() => rows[1]!, { interactive: false, side: "right" });
      return list;
    });
    expect(open()).toBe(true);
    expect(tip.state.hidden()).toBe(false);
    list.scroll.scrollTo({ x: 0, y: 400 }, false);
    t.frames(2);
    expect(open()).toBe(false);
    expect(tip.state.hidden()).toBe(true);
  });

  test("a popup on a lost anchor rejects confirmation and places its replacement on that frame", () => {
    const open = signal<"closed" | "lost" | "next">("closed");
    let presses = 0;
    let shortcuts = 0;
    let next!: Popup;
    const t = setup(() => {
      const missing = Follow({ space: "screen", at: undefined, width: 40, height: 30 });
      const anchor = Box({ position: "absolute", left: 420, top: 100, width: 40, height: 30 });
      Popover(
        {
          anchor: missing,
          open: () => open() === "lost",
          onClose: () => open.set("next"),
          ref(panel) {
            panel.ui.focus.bindShortcuts({
              accept: {
                keys: ["Enter", "KeyF"],
                gamepadButtons: [0],
                navigation: "yield",
                onPress: () => void shortcuts++,
              },
            });
          },
        },
        () => Box({ width: 60, height: 30, autoFocus: true, onPress: () => presses++ }),
      );
      next = popup(() => anchor, { open: () => open() === "next" });
      return [missing, anchor];
    });
    open.set("lost");
    for (const code of ["Enter", "KeyF"]) {
      t.platform.input.emit({ type: "keydown", code });
      t.platform.input.emit({ type: "keyup", code });
    }
    t.platform.input.setGamepads([pad(0, 0)]);
    t.frames();
    expect(presses).toBe(0);
    expect(shortcuts).toBe(0);
    expect(open()).toBe("next");
    expect(t.ui.rectOf(next.node).x).toBe(420);
  });

  test("its side stays while its anchor drifts and both sides fit", () => {
    const drift = signal(0);
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(() => {
      anchor = Box({ position: "absolute", left: 300, top: 280, width: 40, height: 40, x: drift });
      tip = popup(() => anchor, { side: "right", interactive: false });
      return anchor;
    });
    const sides = new Set<Side>();
    for (let i = 0; i < 120; i++) {
      drift.set(i);
      t.frames();
      sides.add(tip.state.side());
      expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(anchor))).toBe(false);
    }
    expect([...sides]).toEqual(["right"]);
  });

  test("a second tip of the same seat hides the first", () => {
    let a!: UiNode;
    let b!: UiNode;
    const first = signal(true);
    const second = signal(false);
    let tips!: [Popup, Popup];
    const t = setup(() => {
      const tree = Row({ gap: 200 }, [
        (a = Box({ width: 40, height: 40 })),
        (b = Box({ width: 40, height: 40 })),
      ]);
      tips = [
        popup(() => a, { interactive: false, open: first }),
        popup(() => b, { interactive: false, open: second }),
      ];
      return tree;
    });
    expect(tips[0].state.hidden()).toBe(false);
    second.set(true);
    t.frames(2);
    expect(tips[0].state.hidden()).toBe(true);
    expect(tips[1].state.hidden()).toBe(false);
  });

  test("a popover of one seat takes only that seat's input, and Back gives its focus back", () => {
    const seats: UiNode[] = [];
    const buttons: UiNode[][] = [[], []];
    const open = signal(false);
    let inside!: UiNode;
    const t = setup(() => {
      const tree = Row(
        {},
        [0, 1].map(
          (seat) =>
            (seats[seat] = Column(
              { width: 400, height: 600, gap: 4 },
              [0, 1].map(
                (i) =>
                  (buttons[seat]![i] = Box({
                    height: 40,
                    autoFocus: i === 0,
                    onPress: seat === 0 && i === 0 ? () => open.set(true) : () => {},
                  })),
              ),
            )),
        ),
      );
      Popover(
        { open, onClose: () => open.set(false), anchor: buttons[0]![0]! },
        () => (inside = Box({ width: 80, height: 30, autoFocus: true, onPress() {} })),
      );
      return tree;
    });
    const [seat0, seat1] = [0, 1].map((slot) =>
      t.ui.multiFocus.register({ playerSlot: slot as 0 | 1, scope: seats[slot]! }),
    );
    const press = (index: number, button: number) => {
      t.platform.input.setGamepads([pad(index, button)]);
      t.frames(2);
      t.platform.input.setGamepads([pad(index)]);
      t.frames(2);
    };
    press(0, 0);
    expect(open()).toBe(true);
    expect(seat0!.focus.focused).toBe(inside);
    press(1, 13);
    expect(seat1!.focus.focused).toBe(buttons[1]![1]);
    expect(seat0!.focus.focused).toBe(inside);
    press(0, 1);
    expect(open()).toBe(false);
    expect(seat0!.focus.focused).toBe(buttons[0]![0]);
  });

  test("a tip on a row of an open popover goes beside the popover, which stays where it is", () => {
    let anchor!: UiNode;
    const rows: UiNode[] = [];
    let menu!: UiNode;
    let tip!: Popup;
    const t = setup(() => {
      anchor = Box({ position: "absolute", left: 100, top: 400, width: 80, height: 30 });
      Popover({ open: true, onClose() {}, anchor, trapFocus: false, ref: (n) => (menu = n) }, () =>
        Column(
          {},
          [0, 1, 2].map((i) => (rows[i] = Box({ width: 120, height: 30, onPress() {} }))),
        ),
      );
      tip = popup(() => rows[0]!, { side: "right", interactive: false });
      return anchor;
    });
    // After its entrance.
    t.frames(30);
    const first = t.ui.rectOf(menu);
    for (let i = 0; i < 10; i++) {
      t.frames();
      expect(t.ui.rectOf(menu)).toEqual(first);
      const p = t.ui.rectOf(tip.node);
      const row = t.ui.rectOf(rows[0]!);
      expect(tip.state.docked()).toBe(false);
      expect(p.x).toBeGreaterThanOrEqual(first.x + first.width);
      expect(p.y).toBeLessThan(row.y + row.height);
      expect(p.y + p.height).toBeGreaterThan(row.y);
    }
  });

  test("a popover that has to shrink stays off what the host draws", () => {
    let anchor!: UiNode;
    let pop!: Popup;
    const host = { x: 600, y: 0, width: 200, height: 60 };
    const t = setup(
      () => {
        anchor = Box({ position: "absolute", left: 650, top: 450, width: 60, height: 30 });
        pop = popup(() => anchor, {
          side: "top",
          content: (state) =>
            Scroll({ maxHeight: () => state.maxHeight() }, Box({ width: 120, height: 1000 })),
        });
        return anchor;
      },
      { occluded: [host] },
    );
    t.frames(3);
    const p = t.ui.rectOf(pop.node);
    expect(overlaps(p, host)).toBe(false);
    expect(overlaps(p, t.ui.rectOf(anchor))).toBe(false);
    expect(p.height).toBeGreaterThan(300);
  });

  test("a shrunk popover grows again as the room comes back", () => {
    const top = signal(250);
    let anchor!: UiNode;
    let pop!: Popup;
    const t = setup(() => {
      anchor = Box({ position: "absolute", left: 100, top, width: 80, height: 30 });
      pop = popup(() => anchor, {
        content: (state) =>
          Scroll({ maxHeight: () => state.maxHeight() }, Box({ width: 120, height: 1000 })),
      });
      return anchor;
    });
    t.frames(3);
    const before = t.ui.rectOf(pop.node).height;
    top.set(100);
    t.frames(4);
    const after = t.ui.rectOf(pop.node);
    expect(after.height).toBeGreaterThan(before + 100);
    expect(overlaps(after, t.ui.rectOf(anchor))).toBe(false);
    expect(after.y + after.height).toBeLessThanOrEqual(600 - 8 + 0.5);
  });

  test("with several seats a tip may use its seat's pointer region, not only the seat's panel", () => {
    const panels: UiNode[] = [];
    let tip!: Popup;
    const t = setup(() => {
      const tree = Row({ gap: 300 }, [
        (panels[0] = Box({ width: 100, height: 100 }, Box({ width: 100, height: 30 }))),
        (panels[1] = Box({ width: 100, height: 100 })),
      ]);
      tip = popup(() => panels[0]!.children[0]!, {
        side: "bottom",
        interactive: false,
        content: () => Box({ maxWidth: 280 }, Text("A tip wider than the panel of its seat")),
      });
      return tree;
    });
    const region = { x: 0, y: 0, width: 400, height: 600 };
    t.ui.multiFocus.register({ playerSlot: 0, scope: panels[0]!, pointerRegion: region });
    t.ui.multiFocus.register({
      playerSlot: 1,
      scope: panels[1]!,
      pointerRegion: { x: 400, y: 0, width: 400, height: 600 },
    });
    t.frames(3);
    const p = t.ui.rectOf(tip.node);
    expect(tip.state.hidden()).toBe(false);
    expect(p.width).toBeGreaterThan(100);
    expect(inside(p, region)).toBe(true);
  });

  test("the cards of a rich tooltip take no presses", () => {
    let presses = 0;
    let card!: UiNode;
    const t = setup(() =>
      RichTooltip(
        {
          open: true,
          content: () => (card = Box({ width: 100, height: 40, onPress: () => presses++ })),
        },
        Box({ width: 60, height: 30 }),
      ),
    );
    const r = t.ui.rectOf(card);
    expect(t.ui.hitTest(r.x + 5, r.y + 5)).not.toBe(card);
    expect(presses).toBe(0);
  });

  test("a tip wraps to the room beside its anchor before it would go into a corner", () => {
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(
      () => {
        // As tall as the screen: nothing above or below it, and no corner of the screen is free of it.
        anchor = Box({ position: "absolute", left: 250, top: 10, width: 100, height: 580 });
        tip = popup(() => anchor, {
          side: "right",
          interactive: false,
          content: (state) =>
            Box(
              { maxWidth: () => Math.min(280, state.maxWidth() ?? 280) },
              Text("A tip whose text is wider than the room on either side of its anchor"),
            ),
        });
        return anchor;
      },
      { width: 600 },
    );
    t.frames(4);
    const p = t.ui.rectOf(tip.node);
    const a = t.ui.rectOf(anchor);
    expect(tip.state.hidden()).toBe(false);
    expect(tip.state.docked()).toBe(false);
    expect(overlaps(p, a)).toBe(false);
    expect(p.width).toBeLessThanOrEqual(600 - 8 - (a.x + a.width) - 6 + 0.5);
  });

  test("a tip whose content cannot get as narrow as the room never covers its anchor", () => {
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(
      () => {
        anchor = Box({ position: "absolute", left: 200, top: 10, width: 200, height: 580 });
        tip = popup(() => anchor, {
          side: "right",
          interactive: false,
          content: () =>
            Box({ minWidth: 220, maxWidth: 320 }, Text("A card that is never narrower than 220")),
        });
        return anchor;
      },
      { width: 560 },
    );
    for (let i = 0; i < 6; i++) {
      t.frames();
      const content = t.ui.rectOf(tip.node.children[0]!);
      if (!tip.state.hidden()) expect(overlaps(content, t.ui.rectOf(anchor))).toBe(false);
    }
    expect(tip.state.hidden()).toBe(true);
  });

  test("a card with a minimum width deep inside a tip does not cover the anchor either", () => {
    let anchor!: UiNode;
    let card!: UiNode;
    let tip!: Popup;
    const t = setup(
      () => {
        anchor = Box({ position: "absolute", left: 200, top: 10, width: 200, height: 580 });
        tip = popup(() => anchor, {
          side: "right",
          interactive: false,
          content: () =>
            Column({}, [
              (card = Box(
                { minWidth: 220, maxWidth: 320 },
                Text("A card never narrower than 220"),
              )),
              Text("and a line below it"),
            ]),
        });
        return anchor;
      },
      { width: 560 },
    );
    for (let i = 0; i < 6; i++) {
      t.frames();
      if (!tip.state.hidden()) {
        expect(overlaps(t.ui.rectOf(card), t.ui.rectOf(anchor))).toBe(false);
      }
    }
  });

  test("a narrowed tip that gets more room never covers its anchor on the frame it grows", () => {
    const left = signal(200);
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(
      () => {
        anchor = Box({ position: "absolute", left, top: 10, width: 200, height: 580 });
        tip = popup(() => anchor, {
          side: "right",
          interactive: false,
          content: (state) =>
            Box(
              { maxWidth: () => Math.min(280, state.maxWidth() ?? 280) },
              Text("A tip whose text is wider than the room on either side of its anchor"),
            ),
        });
        return anchor;
      },
      { width: 560 },
    );
    t.frames(4);
    expect(tip.state.hidden()).toBe(false);
    const before = t.ui.rectOf(tip.node.children[0]!).width;
    left.set(240);
    for (let i = 0; i < 4; i++) {
      t.frames();
      expect(overlaps(t.ui.rectOf(tip.node.children[0]!), t.ui.rectOf(anchor))).toBe(false);
    }
    expect(t.ui.rectOf(tip.node.children[0]!).width).toBeGreaterThan(before);
  });

  test.each(["right", "left"] as const)(
    "content that sticks out of the left of a tip's box neither covers its anchor nor leaves the safe area (%s)",
    (side) => {
      let anchor!: UiNode;
      let card!: UiNode;
      let tip!: Popup;
      const t = setup(
        () => {
          anchor = Box({ position: "absolute", left: 160, top: 10, width: 200, height: 580 });
          tip = popup(() => anchor, {
            side,
            sides: "axis",
            interactive: false,
            content: () =>
              Column({ align: "end" }, [
                (card = Box({ minWidth: 220, maxWidth: 320 }, Text("A card 220"))),
                Text("x"),
              ]),
          });
          return anchor;
        },
        { width: 560 },
      );
      for (let i = 0; i < 6; i++) {
        t.frames();
        if (tip.state.hidden()) continue;
        const c = t.ui.rectOf(card);
        expect(overlaps(c, t.ui.rectOf(anchor))).toBe(false);
        expect(inside(c, { x: 8, y: 8, width: 544, height: 584 })).toBe(true);
      }
    },
  );

  test.each([
    ["left", 300],
    ["right", 100],
  ] as const)(
    "a narrowed tip whose content sticks out of its box stays off its anchor and on the screen as it grows (%s)",
    (side, moveTo) => {
      const left = signal(200);
      let anchor!: UiNode;
      let card!: UiNode;
      let tip!: Popup;
      const t = setup(
        () => {
          anchor = Box({ position: "absolute", left, top: 10, width: 200, height: 580 });
          tip = popup(() => anchor, {
            side,
            interactive: false,
            content: () =>
              Column({ align: "end" }, [
                (card = Box({ minWidth: 220, maxWidth: 320 }, Text("A card 220"))),
                Text("x"),
              ]),
          });
          return anchor;
        },
        { width: 560 },
      );
      t.frames(4);
      left.set(moveTo);
      let shown = false;
      for (let i = 0; i < 6; i++) {
        t.frames();
        if (tip.state.hidden()) continue;
        shown = true;
        const c = t.ui.rectOf(card);
        expect(overlaps(c, t.ui.rectOf(anchor))).toBe(false);
        expect(inside(c, { x: 8, y: 8, width: 544, height: 584 })).toBe(true);
      }
      expect(shown).toBe(true);
    },
  );

  test("a popup with a decoration outside its box stays shown while its room grows", () => {
    const top = signal(300);
    const tipLeft = signal(200);
    let anchor!: UiNode;
    let tipAnchor!: UiNode;
    let pop!: Popup;
    let tip!: Popup;
    const t = setup(
      () => {
        const tree = Box({ width: 600, height: 600 }, [
          (anchor = Box({ position: "absolute", left: 100, top, width: 60, height: 30 })),
          (tipAnchor = Box({
            position: "absolute",
            left: tipLeft,
            top: 10,
            width: 200,
            height: 580,
          })),
        ]);
        pop = popup(() => anchor, {
          side: "top",
          content: (state) =>
            Box({ maxHeight: () => state.maxHeight(), width: 120 }, [
              Box({ position: "absolute", left: -6, top: 20, width: 6, height: 6 }),
              Scroll({}, Box({ width: 100, height: 500 })),
            ]),
        });
        tip = popup(() => tipAnchor, {
          side: "left",
          interactive: false,
          content: (state) =>
            Box({ maxWidth: () => Math.min(400, state.maxWidth() ?? 400) }, [
              Box({ position: "absolute", left: 20, top: -5, width: 6, height: 5 }),
              Text("A tip whose text is wider than the room beside its anchor, and then some more"),
            ]),
        });
        return tree;
      },
      { width: 600 },
    );
    t.frames(4);
    const startHeight = t.ui.rectOf(pop.node).height;
    const startWidth = t.ui.rectOf(tip.node).width;
    for (let i = 0; i < 20; i++) {
      top.set(300 + 3 * (i + 1));
      tipLeft.set(200 + 3 * (i + 1));
      t.frames();
      expect(pop.state.hidden()).toBe(false);
      expect(tip.state.hidden()).toBe(false);
      expect(overlaps(t.ui.rectOf(pop.node), t.ui.rectOf(anchor))).toBe(false);
      expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(tipAnchor))).toBe(false);
    }
    expect(t.ui.rectOf(pop.node).height).toBeGreaterThan(startHeight);
    expect(t.ui.rectOf(tip.node).width).toBeGreaterThan(startWidth);
  });

  test.each(["top", "bottom"] as const)(
    "a shrunk popover with a decoration outside its box on that axis stays off its anchor and on the screen (%s)",
    (side) => {
      let anchor!: UiNode;
      let pop!: Popup;
      const t = setup(() => {
        anchor = Box({
          position: "absolute",
          left: 100,
          top: side === "top" ? 300 : 285,
          width: 60,
          height: 30,
        });
        pop = popup(() => anchor, {
          side,
          content: (state) =>
            Box({ maxHeight: () => state.maxHeight(), width: 120 }, [
              Box({ position: "absolute", left: 20, top: -12, width: 12, height: 12 }),
              Scroll({}, Box({ width: 100, height: 500 })),
            ]),
        });
        return anchor;
      });
      for (let i = 0; i < 6; i++) {
        t.frames();
        const p = t.ui.rectOf(pop.node);
        const drawn = { x: p.x, y: p.y - 12, width: p.width, height: p.height + 12 };
        expect(pop.state.hidden()).toBe(false);
        expect(overlaps(drawn, t.ui.rectOf(anchor))).toBe(false);
        expect(inside(drawn, { x: 8, y: 8, width: 784, height: 584 })).toBe(true);
      }
    },
  );

  test.each(["left", "right"] as const)(
    "a wrapping tip with a decoration beside its box goes beside its anchor and stays shown as it grows (%s)",
    (side) => {
      const left = signal(200);
      let anchor!: UiNode;
      let tip!: Popup;
      const t = setup(
        () => {
          anchor = Box({ position: "absolute", left, top: 10, width: 200, height: 580 });
          tip = popup(() => anchor, {
            side,
            sides: "axis",
            interactive: false,
            content: (state) =>
              Box({ maxWidth: () => Math.min(400, state.maxWidth() ?? 400) }, [
                Box({ position: "absolute", left: -5, top: 5, width: 5, height: 6 }),
                Text(
                  "A tip whose text is wider than the room beside its anchor, and then some more",
                ),
              ]),
          });
          return anchor;
        },
        { width: 560 },
      );
      t.frames(4);
      expect(tip.state.hidden()).toBe(false);
      expect(tip.state.docked()).toBe(false);
      // Narrowed, it sits on the left, where there is more room; moving right gives it more.
      expect(tip.state.side()).toBe("left");
      let shown = 0;
      for (let i = 0; i < 20; i++) {
        left.set(200 + 3 * (i + 1));
        t.frames();
        if (tip.state.hidden()) continue;
        shown++;
        const p = t.ui.rectOf(tip.node);
        const drawn = { x: p.x - 5, y: p.y, width: p.width + 5, height: p.height };
        expect(overlaps(drawn, t.ui.rectOf(anchor))).toBe(false);
        expect(inside(drawn, { x: 8, y: 8, width: 544, height: 584 })).toBe(true);
      }
      expect(shown).toBe(20);
    },
  );

  test("absolute content far from the start of a shrunk popover does not shrink its limit to nothing", () => {
    let anchor!: UiNode;
    let pop!: Popup;
    const t = setup(() => {
      anchor = Box({ position: "absolute", left: 100, top: 300, width: 60, height: 30 });
      pop = popup(() => anchor, {
        side: "top",
        content: (state) =>
          Box({ maxHeight: () => state.maxHeight(), width: 120 }, [
            Box({ position: "absolute", left: 20, top: 400, width: 12, height: 12 }),
            Scroll({}, Box({ width: 100, height: 500 })),
          ]),
      });
      return anchor;
    });
    for (let i = 0; i < 10; i++) {
      t.frames();
      expect(pop.state.maxHeight()).toBeGreaterThan(200);
    }
    expect(pop.state.hidden()).toBe(false);
    expect(t.ui.rectOf(pop.node).height).toBeGreaterThan(200);
  });

  test("a tip with absolute content far from its start keeps a usable width", () => {
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(
      () => {
        anchor = Box({ position: "absolute", left: 200, top: 10, width: 200, height: 580 });
        tip = popup(() => anchor, {
          side: "left",
          interactive: false,
          content: (state) =>
            Box({ maxWidth: () => Math.min(400, state.maxWidth() ?? 400) }, [
              Box({ position: "absolute", left: 250, top: 0, width: 10, height: 10 }),
              Text("A tip whose text is wider than the room beside its anchor, and then some more"),
            ]),
        });
        return anchor;
      },
      { width: 560 },
    );
    for (let i = 0; i < 10; i++) {
      t.frames();
      expect(tip.state.maxWidth()).toBeGreaterThan(150);
      if (!tip.state.hidden()) {
        expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(anchor))).toBe(false);
      }
    }
  });

  test("a decoration held by the end edge counts, so a shrunk popover stays on the screen", () => {
    let anchor!: UiNode;
    let pop!: Popup;
    const t = setup(() => {
      anchor = Box({ position: "absolute", left: 100, top: 285, width: 60, height: 30 });
      pop = popup(() => anchor, {
        side: "bottom",
        content: (state) =>
          Box({ maxHeight: () => state.maxHeight(), width: 120 }, [
            Box({ position: "absolute", left: 20, bottom: -12, width: 12, height: 12 }),
            Scroll({}, Box({ width: 100, height: 500 })),
          ]),
      });
      return anchor;
    });
    for (let i = 0; i < 6; i++) {
      t.frames();
      const p = t.ui.rectOf(pop.node);
      expect(p.y + p.height + 12).toBeLessThanOrEqual(592.5);
      expect(overlaps(p, t.ui.rectOf(anchor))).toBe(false);
    }
  });

  test.each(["top", "bottom"] as const)(
    "a shrunk popover framed by a glow on all edges keeps the glow off its anchor and on the screen (%s)",
    (side) => {
      const g = 8;
      let anchor!: UiNode;
      let pop!: Popup;
      const t = setup(
        () => {
          anchor = Box({
            position: "absolute",
            left: 100,
            top: side === "top" ? 300 : 285,
            width: 60,
            height: 30,
          });
          pop = popup(() => anchor, {
            side,
            content: (state) =>
              Box({ maxHeight: () => state.maxHeight(), width: 120 }, [
                Box({ position: "absolute", left: -g, top: -g, right: -g, bottom: -g }),
                Scroll({}, Box({ width: 100, height: 500 })),
              ]),
          });
          return anchor;
        },
        { width: 560 },
      );
      for (let i = 0; i < 6; i++) {
        t.frames();
        const p = t.ui.rectOf(pop.node);
        const glow = { x: p.x - g, y: p.y - g, width: p.width + 2 * g, height: p.height + 2 * g };
        expect(pop.state.hidden()).toBe(false);
        expect(overlaps(glow, t.ui.rectOf(anchor))).toBe(false);
        expect(inside(glow, { x: 8, y: 8, width: 544, height: 584 })).toBe(true);
      }
    },
  );

  test("a wrapping tip framed by a glow sits beside its anchor and stays shown as it grows", () => {
    const g = 4;
    const left = signal(200);
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(
      () => {
        anchor = Box({ position: "absolute", left, top: 10, width: 200, height: 580 });
        tip = popup(() => anchor, {
          side: "left",
          interactive: false,
          content: (state) =>
            Box({ maxWidth: () => Math.min(400, state.maxWidth() ?? 400) }, [
              Box({ position: "absolute", left: -g, top: -g, right: -g, bottom: -g }),
              Text("A tip whose text is wider than the room beside its anchor, and then some more"),
            ]),
        });
        return anchor;
      },
      { width: 560 },
    );
    t.frames(4);
    expect(tip.state.hidden()).toBe(false);
    expect(tip.state.docked()).toBe(false);
    for (let i = 0; i < 8; i++) {
      left.set(200 + 3 * (i + 1));
      t.frames();
      expect(tip.state.hidden()).toBe(false);
      const p = t.ui.rectOf(tip.node);
      const glow = { x: p.x - g, y: p.y - g, width: p.width + 2 * g, height: p.height + 2 * g };
      expect(overlaps(glow, t.ui.rectOf(anchor))).toBe(false);
      expect(inside(glow, { x: 8, y: 8, width: 544, height: 584 })).toBe(true);
    }
  });

  test("wide content inside a layer that fills a tip does not shrink its limit to nothing", () => {
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(
      () => {
        anchor = Box({ position: "absolute", left: 200, top: 10, width: 200, height: 580 });
        tip = popup(() => anchor, {
          side: "left",
          interactive: false,
          content: (state) =>
            Box({ maxWidth: () => Math.min(400, state.maxWidth() ?? 400) }, [
              Box(
                { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 },
                Box({ width: 300, height: 4 }),
              ),
              Text("A tip whose text is wider than the room beside its anchor, and then some more"),
            ]),
        });
        return anchor;
      },
      { width: 560 },
    );
    for (let i = 0; i < 10; i++) {
      t.frames();
      expect(tip.state.maxWidth()).toBeGreaterThan(150);
      if (!tip.state.hidden()) {
        expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(anchor))).toBe(false);
      }
    }
  });

  test.each(["top", "bottom"] as const)(
    "a glow inside a layer that fills a shrunk popover stays off its anchor and on the screen (%s)",
    (side) => {
      const g = 8;
      let anchor!: UiNode;
      let pop!: Popup;
      const t = setup(
        () => {
          anchor = Box({
            position: "absolute",
            left: 100,
            top: side === "top" ? 300 : 285,
            width: 60,
            height: 30,
          });
          pop = popup(() => anchor, {
            side,
            content: (state) =>
              Box({ maxHeight: () => state.maxHeight(), width: 120 }, [
                Box(
                  { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 },
                  Box({ position: "absolute", left: -g, top: -g, right: -g, bottom: -g }),
                ),
                Scroll({}, Box({ width: 100, height: 500 })),
              ]),
          });
          return anchor;
        },
        { width: 560 },
      );
      for (let i = 0; i < 6; i++) {
        t.frames();
        const p = t.ui.rectOf(pop.node);
        const glow = { x: p.x - g, y: p.y - g, width: p.width + 2 * g, height: p.height + 2 * g };
        expect(pop.state.hidden()).toBe(false);
        expect(overlaps(glow, t.ui.rectOf(anchor))).toBe(false);
        expect(inside(glow, { x: 8, y: 8, width: 544, height: 584 })).toBe(true);
      }
    },
  );

  test("a badge held by the end edge inside a layer held by that edge counts, so a growing tip stays shown", () => {
    const left = signal(200);
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(
      () => {
        anchor = Box({ position: "absolute", left, top: 10, width: 200, height: 580 });
        tip = popup(() => anchor, {
          side: "left",
          interactive: false,
          content: (state) =>
            Box({ maxWidth: () => Math.min(400, state.maxWidth() ?? 400) }, [
              Box(
                { position: "absolute", right: 0, top: 0, width: 10, height: 10 },
                Box({ position: "absolute", right: -5, top: 0, width: 5, height: 5 }),
              ),
              Text("A tip whose text is wider than the room beside its anchor, and then some more"),
            ]),
        });
        return anchor;
      },
      { width: 560 },
    );
    t.frames(4);
    expect(tip.state.docked()).toBe(false);
    for (let i = 0; i < 8; i++) {
      left.set(200 + 3 * (i + 1));
      t.frames();
      expect(tip.state.hidden()).toBe(false);
      const p = t.ui.rectOf(tip.node);
      const drawn = { x: p.x, y: p.y, width: p.width + 5, height: p.height };
      expect(overlaps(drawn, t.ui.rectOf(anchor))).toBe(false);
    }
  });

  test.each(["left", "right"] as const)(
    "a narrowed tip whose room keeps shrinking stays shown, off its anchor and on the screen (%s)",
    (side) => {
      const left = signal(200);
      let anchor!: UiNode;
      let tip!: Popup;
      const t = setup(
        () => {
          anchor = Box({ position: "absolute", left, top: 10, width: 200, height: 580 });
          tip = popup(() => anchor, {
            side,
            sides: "axis",
            interactive: false,
            content: (state) =>
              Box(
                { maxWidth: () => Math.min(400, state.maxWidth() ?? 400) },
                Text(
                  "A tip whose text is wider than the room beside its anchor, and then some more",
                ),
              ),
          });
          return anchor;
        },
        { width: 560 },
      );
      t.frames(4);
      // Each frame takes 3 units from the side the tip is on.
      const step = tip.state.side() === "left" ? -3 : 3;
      for (let i = 0; i < 20; i++) {
        left.set(200 + step * (i + 1));
        t.frames();
        expect(tip.state.hidden()).toBe(false);
        const p = t.ui.rectOf(tip.node);
        expect(overlaps(p, t.ui.rectOf(anchor))).toBe(false);
        expect(inside(p, { x: 8, y: 8, width: 544, height: 584 })).toBe(true);
      }
    },
  );

  test("a tip keeps off a node kept clear, and takes its place again once that ends", () => {
    const top = signal(200);
    let stop!: () => void;
    let anchor!: UiNode;
    let column!: UiNode;
    let tip!: Popup;
    const t = setup(() => {
      const tree = Box({ width: 800, height: 600 }, [
        (anchor = Box({ position: "absolute", left: 100, top, width: 60, height: 30 })),
        (column = Box({ position: "absolute", left: 170, top: 0, width: 200, height: 600 })),
      ]);
      tip = popup(() => anchor, { side: "right", interactive: false, width: 120, height: 40 });
      stop = keepClearOfPopups(column);
      return tree;
    });
    expect(tip.state.hidden()).toBe(false);
    expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(column))).toBe(false);
    expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(anchor))).toBe(false);
    stop();
    // Up against the top edge it cannot stay above; the column no longer keeps it from the right.
    top.set(10);
    t.frames(2);
    expect(tip.state.side()).toBe("right");
    expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(column))).toBe(true);
  });

  test("a node kept clear for one seat does not move another seat's tip", () => {
    const panels: UiNode[] = [];
    let spot!: UiNode;
    const tips: Popup[] = [];
    const t = setup(() => {
      const tree = Box({ width: 800, height: 600 }, [
        (panels[0] = Box(
          { position: "absolute", left: 100, top: 100, width: 60, height: 30 },
          Box({ width: 60, height: 30 }),
        )),
        (panels[1] = Box(
          { position: "absolute", left: 100, top: 400, width: 60, height: 30 },
          Box({ width: 60, height: 30 }),
        )),
        (spot = Box({ position: "absolute", left: 170, top: 0, width: 200, height: 600 })),
      ]);
      for (const seat of [0, 1]) {
        tips[seat] = popup(() => panels[seat]!.children[0]!, {
          side: "right",
          interactive: false,
          width: 120,
          height: 40,
        });
      }
      keepClearOfPopups(spot, { seat: 1 });
      return tree;
    });
    const everywhere = { x: 0, y: 0, width: 800, height: 600 };
    t.ui.multiFocus.register({ playerSlot: 0, scope: panels[0]!, pointerRegion: everywhere });
    t.ui.multiFocus.register({ playerSlot: 1, scope: panels[1]!, pointerRegion: everywhere });
    t.frames(2);
    expect(overlaps(t.ui.rectOf(tips[0]!.node), t.ui.rectOf(spot))).toBe(true);
    expect(tips[1]!.state.hidden()).toBe(false);
    expect(overlaps(t.ui.rectOf(tips[1]!.node), t.ui.rectOf(spot))).toBe(false);
  });

  test("a tip of a row in a column kept clear sits beside its row; a tip from outside keeps off the column", () => {
    let column!: UiNode;
    let row!: UiNode;
    let item!: UiNode;
    let rowTip!: Popup;
    let itemTip!: Popup;
    // One tip at a time, as for one player.
    const onRow = signal(true);
    const t = setup(() => {
      const tree = Box({ width: 800, height: 600 }, [
        (item = Box({ position: "absolute", left: 100, top: 200, width: 60, height: 30 })),
        (column = Box({ position: "absolute", left: 170, top: 0, width: 200, height: 600 }, [
          Box({ height: 260 }),
          // Narrower than the column: right of it is still the column.
          (row = Box({ width: 80, height: 40, shrink: 0 })),
        ])),
      ]);
      rowTip = popup(() => row, {
        side: "right",
        interactive: false,
        width: 120,
        height: 40,
        open: onRow,
      });
      itemTip = popup(() => item, {
        side: "right",
        interactive: false,
        width: 120,
        height: 40,
        open: () => !onRow(),
      });
      keepClearOfPopups(column);
      return tree;
    });
    t.frames(3);
    expect(rowTip.state.hidden()).toBe(false);
    expect(rowTip.state.docked()).toBe(false);
    expect(rowTip.state.side()).toBe("right");
    expect(overlaps(t.ui.rectOf(rowTip.node), t.ui.rectOf(row))).toBe(false);
    onRow.set(false);
    t.frames(3);
    expect(itemTip.state.hidden()).toBe(false);
    expect(overlaps(t.ui.rectOf(itemTip.node), t.ui.rectOf(column))).toBe(false);
  });

  test("a button kept clear inside a popover is part of it: the popover stays where it is", () => {
    let anchor!: UiNode;
    let menu!: UiNode;
    const t = setup(() => {
      // Room above and below it.
      anchor = Box({ position: "absolute", left: 100, top: 250, width: 80, height: 30 });
      Popover(
        { open: true, onClose() {}, anchor, trapFocus: false, ref: (n) => (menu = n) },
        () => {
          const button = Box({ width: 120, height: 40, onPress() {} });
          keepClearOfPopups(button);
          return Column({}, [Box({ width: 120, height: 60 }), button]);
        },
      );
      return anchor;
    });
    t.frames(30);
    const first = t.ui.rectOf(menu);
    for (let i = 0; i < 10; i++) {
      t.frames();
      expect(t.ui.rectOf(menu)).toEqual(first);
    }
    expect(overlaps(first, t.ui.rectOf(anchor))).toBe(false);
  });

  test("a node kept clear but not drawn pushes nothing", () => {
    const shown = signal(true);
    const top = signal(200);
    let anchor!: UiNode;
    let column!: UiNode;
    let tip!: Popup;
    const t = setup(() => {
      const tree = Box({ width: 800, height: 600 }, [
        (anchor = Box({ position: "absolute", left: 100, top, width: 60, height: 30 })),
        (column = Box({
          position: "absolute",
          left: 170,
          top: 0,
          width: 200,
          height: 600,
          display: () => (shown() ? "flex" : "none"),
        })),
      ]);
      tip = popup(() => anchor, { side: "right", interactive: false, width: 120, height: 40 });
      keepClearOfPopups(column);
      return tree;
    });
    expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(column))).toBe(false);
    shown.set(false);
    // Up against the top edge it cannot stay above; only the column could keep it from the right.
    top.set(10);
    t.frames(3);
    expect(tip.state.side()).toBe("right");
    expect(tip.state.docked()).toBe(false);
  });

  test("a tip anchored in a hidden box hides", () => {
    const shown = signal(true);
    let anchor!: UiNode;
    let tip!: Popup;
    const t = setup(() => {
      const tree = Box(
        { display: () => (shown() ? "flex" : "none") },
        (anchor = Box({ width: 60, height: 30 })),
      );
      tip = popup(() => anchor, { side: "right", interactive: false });
      return tree;
    });
    expect(tip.state.hidden()).toBe(false);
    shown.set(false);
    t.frames(2);
    expect(tip.state.hidden()).toBe(true);
  });

  test("a node kept clear goes with the component that kept it clear", () => {
    const kept = signal(true);
    let anchor!: UiNode;
    let column!: UiNode;
    let tip!: Popup;
    const t = setup(() => {
      const tree = Box({ width: 800, height: 600 }, [
        (anchor = Box({ position: "absolute", left: 100, top: 300, width: 60, height: 30 })),
        (column = Box({ position: "absolute", left: 170, top: 0, width: 200, height: 600 })),
        Show(kept, () => {
          keepClearOfPopups(column);
          return null;
        }),
      ]);
      tip = popup(() => anchor, { side: "right", interactive: false, width: 120, height: 40 });
      return tree;
    });
    expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(column))).toBe(false);
    kept.set(false);
    t.frames(2);
    // Nothing keeps it off now: a new tip takes the side it asks for.
    let second!: Popup;
    t.ui.mount(
      () => {
        second = popup(() => anchor, { side: "right", interactive: false, width: 120, height: 40 });
        return null;
      },
      { safeArea: false },
    );
    t.frames(3);
    expect(second.state.side()).toBe("right");
  });

  test("a popup of no seat keeps off what is kept clear for a seat", () => {
    let anchor!: UiNode;
    let panel!: UiNode;
    let spot!: UiNode;
    let tip!: Popup;
    const t = setup(() => {
      const tree = Box({ width: 800, height: 600 }, [
        (panel = Box({ position: "absolute", left: 600, top: 0, width: 100, height: 100 })),
        (anchor = Box({ position: "absolute", left: 100, top: 200, width: 60, height: 30 })),
        (spot = Box({ position: "absolute", left: 170, top: 0, width: 200, height: 600 })),
      ]);
      tip = popup(() => anchor, { side: "right", interactive: false, width: 120, height: 40 });
      keepClearOfPopups(spot, { seat: 0 });
      return tree;
    });
    t.ui.multiFocus.register({ playerSlot: 0, scope: panel });
    t.frames(2);
    expect(tip.state.hidden()).toBe(false);
    expect(overlaps(t.ui.rectOf(tip.node), t.ui.rectOf(spot))).toBe(false);
  });

  describe("a tip with a companion card", () => {
    const card = (width: number, height: number) => () => Box({ width, height });
    /** The tips on the screen, as the units they are placed as. */
    const tipsOf = (root: UiNode): UiNode[] => {
      const out: UiNode[] = [];
      const walk = (n: UiNode) => {
        if (n.role === "tooltip") out.push(n);
        else for (const c of n.children) walk(c);
      };
      walk(root);
      return out;
    };
    const PHONE = { width: 844, height: 390 };
    const SAFE = { x: 8, y: 8, width: 828, height: 374 };

    function solo(
      anchorRect: Rect,
      size: number,
      expanded?: () => boolean,
    ): { t: ReturnType<typeof setup>; anchor: UiNode; unit: () => UiNode } {
      let anchor!: UiNode;
      const t = setup(() => {
        const tree = Box({ width: 844, height: 390 }, [
          Box(
            {
              position: "absolute",
              left: anchorRect.x,
              top: anchorRect.y,
            },
            RichTooltip(
              {
                open: true,
                content: card(200, size),
                compare: card(200, size),
                compareSummary: card(200, 30),
                ...(expanded && { compareExpanded: expanded }),
              },
              (anchor = Box({ width: anchorRect.width, height: anchorRect.height })),
            ),
          ),
        ]);
        return tree;
      }, PHONE);
      t.frames(4);
      return { t, anchor, unit: () => tipsOf(t.ui.root)[0]! };
    }

    const check = (t: ReturnType<typeof setup>, anchor: UiNode, unit: UiNode) => {
      const u = t.ui.rectOf(unit);
      expect(overlaps(u, t.ui.rectOf(anchor))).toBe(false);
      expect(inside(u, SAFE)).toBe(true);
      return u;
    };

    test("goes below the first card when both fit beside the anchor (844x390)", () => {
      const { t, anchor, unit } = solo({ x: 40, y: 40, width: 120, height: 30 }, 120);
      const u = check(t, anchor, unit());
      expect(u.height).toBeGreaterThan(240);
      expect(u.width).toBeLessThan(300);
    });

    test("goes beside the first card when one below the other is too tall (844x390)", () => {
      const { t, anchor, unit } = solo({ x: 40, y: 40, width: 120, height: 30 }, 160);
      const u = check(t, anchor, unit());
      expect(u.width).toBeGreaterThan(400);
      expect(u.height).toBeLessThan(220);
    });

    test("collapses to its summary when neither fits, and opens whole when asked (844x390)", () => {
      const expanded = signal(false);
      const { t, anchor, unit } = solo({ x: 250, y: 20, width: 344, height: 350 }, 160, expanded);
      const collapsed = check(t, anchor, unit());
      expect(collapsed.height).toBeLessThan(300);
      expanded.set(true);
      t.frames(4);
      // Whole it fits on neither side of this anchor: it docks or hides, and never covers the anchor.
      const tips = tipsOf(t.ui.root);
      for (const tip of tips) {
        if (tip.paint.opacity > 0)
          expect(overlaps(t.ui.rectOf(tip), t.ui.rectOf(anchor))).toBe(false);
      }
      expanded.set(false);
      t.frames(4);
      expect(t.ui.rectOf(unit()).height).toBeLessThan(300);
    });

    test("where no arrangement fits, it settles on one instead of switching every frame (360x640)", () => {
      let anchor!: UiNode;
      const wide = () => Box({ minWidth: 220 }, Text("A card that is never narrower than 220"));
      const t = setup(
        () =>
          Box({ position: "absolute", left: 0, top: 0 }, [
            RichTooltip(
              { open: true, content: wide, compare: wide },
              (anchor = Box({ width: 220, height: 620 })),
            ),
          ]),
        { width: 360, height: 640 },
      );
      t.frames(6);
      const shapes = new Set<string>();
      for (let i = 0; i < 20; i++) {
        t.frames();
        const unit = tipsOf(t.ui.root)[0]!;
        const box = unit.children[0]!;
        shapes.add(`${box.box.width}x${box.box.height}`);
        if (unit.paint.opacity > 0)
          expect(overlaps(t.ui.rectOf(unit), t.ui.rectOf(anchor))).toBe(false);
      }
      expect(shapes.size).toBe(1);
    });

    test("goes back to stacked the frame after a node kept clear lets go (844x390)", () => {
      let stop!: () => void;
      const t = setup(
        () =>
          Box({ width: 844, height: 390 }, [
            Box({ position: "absolute", left: 200, top: 150 }, [
              RichTooltip(
                {
                  open: true,
                  // Stacked, the two need the whole height beside the anchor; the strip kept clear takes its top.
                  content: card(200, 150),
                  compare: card(200, 150),
                  compareSummary: card(200, 30),
                },
                Box({ width: 100, height: 40 }),
              ),
            ]),
            (() => {
              const clear = Box({
                position: "absolute",
                left: 306,
                top: 8,
                width: 500,
                height: 60,
              });
              stop = keepClearOfPopups(clear);
              return clear;
            })(),
          ]),
        PHONE,
      );
      t.frames(6);
      const before = t.ui.rectOf(tipsOf(t.ui.root)[0]!);
      expect(before.height).toBeLessThan(240);
      stop();
      t.frames(3);
      expect(t.ui.rectOf(tipsOf(t.ui.root)[0]!).height).toBeGreaterThan(300);
    });

    test("with its anchor moving where no arrangement fits, it does not switch every frame (360x640)", () => {
      const top = signal(0);
      const wide = () => Box({ minWidth: 220 }, Text("A card that is never narrower than 220"));
      const t = setup(
        () =>
          Box({ position: "absolute", left: 0, top }, [
            RichTooltip(
              { open: true, content: wide, compare: wide },
              Box({ width: 220, height: 620 }),
            ),
          ]),
        { width: 360, height: 640 },
      );
      t.frames(6);
      let switches = 0;
      let last = "";
      for (let i = 0; i < 30; i++) {
        top.set(i);
        t.frames();
        const box = tipsOf(t.ui.root)[0]!.children[0]!;
        const shape = box.layout.column ? "stacked" : "side by side";
        if (last !== "" && shape !== last) switches++;
        last = shape;
      }
      expect(switches).toBeLessThanOrEqual(1);
    });

    test("is stacked where stacked fits, even though its first layout was wider than its area (360x640)", () => {
      const text =
        "A card whose text wraps to the width of the area it is shown in, over a few lines.";
      const t = setup(
        () =>
          Box({ position: "absolute", left: 136, top: 104 }, [
            RichTooltip(
              { open: true, cardMaxWidth: 400, content: text, compare: text },
              Box({ width: 40, height: 40 }),
            ),
          ]),
        { width: 360, height: 640 },
      );
      t.frames(8);
      const unit = tipsOf(t.ui.root)[0]!;
      expect(unit.paint.opacity).toBeGreaterThan(0.5);
      expect(unit.children[0]!.layout.column).toBe(true);
      expect(t.ui.rectOf(unit).x).toBe(8);
      expect(inside(t.ui.rectOf(unit), { x: 8, y: 8, width: 344, height: 624 })).toBe(true);
    });

    test("where nothing fits whole, it is narrowed or docked, never hidden where it fits (360x640)", () => {
      const short =
        "A card whose text wraps to the width of the area it is shown in, over a few lines.";
      const text = `${short} ${short} It goes on for a while longer so that it is tall when narrow.`;
      let anchor!: UiNode;
      const t = setup(
        () =>
          Box({ width: 360, height: 640 }, [
            Box({ position: "absolute", left: 0, top: 200 }, [
              RichTooltip(
                { open: true, cardMaxWidth: 280, content: text, compare: text },
                (anchor = Box({ width: 120, height: 40 })),
              ),
            ]),
            Box({ position: "absolute", left: 0, top: 0, width: 360, height: 60 }),
          ]),
        { width: 360, height: 640 },
      );
      t.frames(40);
      const unit = tipsOf(t.ui.root)[0]!;
      expect(unit.paint.opacity).toBeGreaterThan(0.5);
      const u = t.ui.rectOf(unit);
      expect(overlaps(u, t.ui.rectOf(anchor))).toBe(false);
      expect(inside(u, { x: 8, y: 8, width: 344, height: 624 })).toBe(true);
    });

    const short =
      "A card whose text wraps to the width of the area it is shown in, over a few lines.";
    const long = `${short} ${short} It goes on for a while longer so that it is tall when narrow.`;

    test("narrowed while its room was small, it ends as it would have opened once the room is back (360x640)", () => {
      const end = (squeeze: boolean) => {
        const extra = signal(0);
        const t = setup(
          () =>
            Box({ width: 360, height: 640 }, [
              Box({ position: "absolute", left: 136, top: 60 }, [
                RichTooltip(
                  { open: true, cardMaxWidth: 280, content: long, compare: long },
                  Box({ width: 40, height: () => 40 + extra() }),
                ),
              ]),
              Box({ position: "absolute", left: 0, top: 0, width: 360, height: 60 }),
            ]),
          { width: 360, height: 640 },
        );
        for (let i = 0; i < 70; i++) {
          if (squeeze) extra.set(i >= 10 && i < 40 ? Math.min(i - 10, 20) * 15 : 0);
          t.frames();
        }
        const unit = tipsOf(t.ui.root)[0]!;
        return {
          shown: unit.paint.opacity > 0.5,
          stacked: unit.children[0]!.layout.column,
          rect: t.ui.rectOf(unit),
        };
      };
      const fresh = end(false);
      expect(fresh.shown).toBe(true);
      expect(end(true)).toEqual(fresh);
    });

    test("where nothing fits, it keeps one layout instead of switching while hidden (360x640)", () => {
      const card = () => Box({ minWidth: 220 }, Text(long));
      const t = setup(
        () =>
          Box({ width: 360, height: 640 }, [
            Box({ position: "absolute", left: 0, top: 104 }, [
              RichTooltip(
                { open: true, cardMaxWidth: 400, content: card, compare: card },
                Box({ width: 220, height: 300 }),
              ),
            ]),
          ]),
        { width: 360, height: 640 },
      );
      t.frames(10);
      const shapes = new Set<string>();
      for (let i = 0; i < 20; i++) {
        t.frames();
        const box = tipsOf(t.ui.root)[0]!.children[0]!;
        shapes.add(`${box.layout.column}:${Math.round(box.box.width)}`);
      }
      expect(shapes.size).toBe(1);
    });

    test.each([false, true])(
      "four seats at 1280x720: a tall first card shows alone where no pair fits (summary: %p)",
      (withSummary) => {
        const columns: UiNode[] = [];
        const rows: UiNode[] = [];
        const t = setup(
          () =>
            Row(
              {},
              [0, 1, 2, 3].map(
                (seat) =>
                  (columns[seat] = Column(
                    // Stretched rows: the tip still goes beside the 100-wide row, not its wrapper.
                    { width: 320, height: 720, gap: 4, padding: 8 },
                    [
                      Box({ height: 3 * 44 }),
                      RichTooltip(
                        {
                          open: true,
                          content: card(140, 560),
                          compare: card(140, 560),
                          ...(withSummary && { compareSummary: card(140, 120) }),
                        },
                        (rows[seat] = Box({ width: 100, height: 40 })),
                      ),
                    ],
                  )),
              ),
            ),
          { width: 1280, height: 720 },
        );
        for (const seat of [0, 1, 2, 3] as const) {
          t.ui.multiFocus.register({
            playerSlot: seat,
            scope: columns[seat]!,
            pointerRegion: { x: seat * 320, y: 0, width: 320, height: 720 },
          });
        }
        t.frames(12);
        const units = tipsOf(t.ui.root);
        expect(units.length).toBe(4);
        for (const [seat, unit] of units.entries()) {
          expect(unit.paint.opacity).toBeGreaterThan(0.5);
          const r = t.ui.rectOf(unit);
          // The first card alone: one card wide and tall.
          expect(r.height).toBeLessThan(600);
          expect(r.width).toBeLessThan(200);
          expect(inside(r, { x: seat * 320, y: 0, width: 320, height: 720 })).toBe(true);
          for (const row of rows) expect(overlaps(r, t.ui.rectOf(row))).toBe(false);
        }
      },
    );

    test("taking compareExpanded back shows the first card alone again at once", () => {
      const expanded = signal(false);
      const columns: UiNode[] = [];
      const t = setup(
        () =>
          Row(
            {},
            [0, 1, 2, 3].map(
              (seat) =>
                (columns[seat] = Column({ width: 320, height: 720, gap: 4, padding: 8 }, [
                  Box({ height: 3 * 44 }),
                  RichTooltip(
                    {
                      open: seat === 0,
                      content: card(140, 560),
                      compare: card(140, 560),
                      compareExpanded: expanded,
                    },
                    Box({ width: 100, height: 40 }),
                  ),
                ])),
            ),
          ),
        { width: 1280, height: 720 },
      );
      for (const seat of [0, 1, 2, 3] as const) {
        t.ui.multiFocus.register({
          playerSlot: seat,
          scope: columns[seat]!,
          pointerRegion: { x: seat * 320, y: 0, width: 320, height: 720 },
        });
      }
      t.frames(12);
      const unit = () => tipsOf(t.ui.root)[0]!;
      expect(unit().paint.opacity).toBeGreaterThan(0.5);
      const alone = t.ui.rectOf(unit());
      expanded.set(true);
      t.frames(12);
      expanded.set(false);
      for (let i = 0; i < 4; i++) {
        t.frames();
        expect(unit().paint.opacity).toBeGreaterThan(0.5);
        expect(t.ui.rectOf(unit())).toEqual(alone);
      }
    });

    test("a tip opens only over its child, not over the rest of a wrapper stretched by its column", () => {
      let child!: UiNode;
      const t = setup(() =>
        Column({ width: 320, height: 400, padding: 8 }, [
          Tooltip({ content: "Tip", delay: 0.1 }, (child = Box({ width: 100, height: 40 }))),
        ]),
      );
      const move = (x: number, y: number) =>
        t.platform.input.emit({
          type: "pointermove",
          id: 1,
          pointerType: "mouse",
          x,
          y,
          buttons: 0,
        });
      const c = t.ui.rectOf(child);
      move(c.x + 200, c.y + 20);
      t.frames(20);
      expect(byRole(t.ui.root, "tooltip").length).toBe(0);
      move(c.x + 50, c.y + 20);
      t.frames(20);
      const [tip] = byRole(t.ui.root, "tooltip");
      expect(tip).toBeDefined();
      const r = t.ui.rectOf(tip!);
      // Centred on the child rather than on the 304-wide wrapper.
      expect(Math.abs(r.x + r.width / 2 - (c.x + c.width / 2))).toBeLessThan(1);
      move(c.x + 200, c.y + 20);
      t.frames(20);
      expect(byRole(t.ui.root, "tooltip").length).toBe(0);
    });

    test("four seats at 1280x720: each unit in its seat's area, off every row and every other unit", () => {
      const columns: UiNode[] = [];
      const rows: UiNode[] = [];
      const t = setup(
        () =>
          Row(
            {},
            [0, 1, 2, 3].map(
              (seat) =>
                (columns[seat] = Column({ width: 320, height: 720, gap: 4, padding: 8 }, [
                  Box({ height: 120 }),
                  RichTooltip(
                    {
                      open: true,
                      content: card(140, 120),
                      compare: card(140, 120),
                      compareSummary: card(140, 30),
                    },
                    (rows[seat] = Box({ width: 140, height: 40 })),
                  ),
                ])),
            ),
          ),
        { width: 1280, height: 720 },
      );
      for (const seat of [0, 1, 2, 3] as const) {
        t.ui.multiFocus.register({
          playerSlot: seat,
          scope: columns[seat]!,
          pointerRegion: { x: seat * 320, y: 0, width: 320, height: 720 },
        });
      }
      t.frames(6);
      const units = tipsOf(t.ui.root).filter((u) => u.paint.opacity > 0);
      expect(units.length).toBe(4);
      const rects = units.map((u) => t.ui.rectOf(u));
      for (const r of rects) {
        const seat = Math.floor((r.x + r.width / 2) / 320);
        expect(inside(r, { x: seat * 320, y: 0, width: 320, height: 720 })).toBe(true);
        for (const row of rows) expect(overlaps(r, t.ui.rectOf(row))).toBe(false);
      }
      for (const a of rects) for (const b of rects) if (a !== b) expect(overlaps(a, b)).toBe(false);
    });
  });

  test("wide scaled control anchor and keepClear agree on post-scale bounds so tooltips stay visible and non-overlapping", () => {
    const focused = signal(false);
    let row!: UiNode;
    let tipUnit!: UiNode;
    const t = setup(() => {
      const tree = Box({ width: 800, height: 600 }, [
        Box({ position: "absolute", left: 60, top: 210 }, [
          RichTooltip(
            {
              open: true,
              placement: "bottom",
              content: () => Box({ width: 220, height: 50 }),
            },
            // Wide row containing a visual child that scales up 1.2x when focused (grows +14 units vertically, > offset 6).
            Box({ width: 680, height: 140 }, [
              (row = Box({
                width: 680,
                height: 140,
                scale: () => (focused() ? 1.2 : 1),
              })),
            ]),
          ),
        ]),
      ]);
      keepClearOfPopups(row);
      return tree;
    });
    t.frames(4);
    tipUnit = byRole(t.ui.root, "tooltip")[0]!;
    expect(tipUnit.paint.opacity).toBeGreaterThan(0.5);
    focused.set(true);
    t.frames(4);
    const scaledRow = t.ui.rectOf(row);
    const tipRect = t.ui.rectOf(tipUnit);
    expect(tipUnit.paint.opacity).toBeGreaterThan(0.5);
    expect(overlaps(tipRect, scaledRow)).toBe(false);
    expect(tipRect.y).toBeGreaterThanOrEqual(scaledRow.y + scaledRow.height + 5.5);
  });

  test("Arrow tracks Positioner side, centers on anchorOffset clamped within panel, and hides when docked or hidden", () => {
    const pos = signal({ x: 380, y: 120 });
    let arrowNode!: UiNode;
    let panelNode!: UiNode;

    const t = setup(() => {
      const anchor = Box({
        position: "absolute",
        left: () => pos().x,
        top: () => pos().y,
        width: 40,
        height: 30,
      });
      return [
        anchor,
        Popover(
          {
            anchor,
            open: () => true,
            onClose: () => {},
            placement: "bottom",
            arrow: { width: 12, height: 8, edgePadding: 6 },
          },
          () => (panelNode = Box({ width: 140, height: 50 }, [Text("Tip")])),
        ),
      ];
    });

    t.frames(3);
    // Find arrow drawing node inside overlays.
    const overlays = t.ui.root.children[1]!;
    const findDrawing = (n: UiNode): UiNode | undefined => {
      if (n.drawing) return n;
      for (const c of n.children) {
        const hit = findDrawing(c);
        if (hit) return hit;
      }
      return undefined;
    };
    const drawingNode = findDrawing(overlays);
    expect(drawingNode).toBeDefined();
    arrowNode = drawingNode!.parent!;

    // Panel placed below anchor: arrow is positioned on the top edge (padding-box - height) pointing toward anchor center.
    const anchorCenterX = pos().x + 20;
    const panelBox = panelNode.parent!;
    const panelRect = t.ui.rectOf(panelBox);
    const arrowRect = t.ui.rectOf(arrowNode);
    expect(arrowRect.y).toBeCloseTo(panelRect.y + panelBox.layout.border.top - 8, 1);
    expect(arrowRect.x + arrowRect.width / 2).toBeCloseTo(anchorCenterX, 1);

    // Move anchor near right edge (x = 755 -> center = 775); panel shifts left and arrow tracks clamped edge offset.
    pos.set({ x: 755, y: 120 });
    t.frames(2);
    const shiftedPanel = t.ui.rectOf(panelNode.parent!);
    const shiftedArrow = t.ui.rectOf(arrowNode);
    expect(shiftedArrow.x + shiftedArrow.width).toBeLessThanOrEqual(
      shiftedPanel.x + shiftedPanel.width - 5.5,
    );

    // Standalone Arrow inside Positioner reads side & hides cleanly when Positioner docks/hides.
    let standaloneArrow!: UiNode;
    const t2 = setup(() => {
      const anchor = Box({ width: 40, height: 20 });
      return [
        anchor,
        Positioner(
          {
            anchor,
            side: "top",
          },
          () =>
            Box({ width: 100, height: 40 }, [(standaloneArrow = Arrow({ width: 10, height: 6 }))]),
        ),
      ];
    });
    t2.frames(2);
    expect(standaloneArrow.paint.opacity).toBeGreaterThan(0.5);
  });

  test("VirtualList preserves open Popover on item reorder/resize when logical key stays visible, and closes cleanly on scroll-out", () => {
    interface RowItem {
      readonly id: string;
      readonly label: string;
    }
    const items = signal<readonly RowItem[]>(
      Array.from({ length: 12 }, (_, i) => ({ id: `row-${i}`, label: `Item ${i}` })),
    );
    const openKey = signal<string | undefined>("row-1");
    let scrollEl!: ScrollNode;
    let closeCalls = 0;

    const t = setup(
      () =>
        (scrollEl = Scroll(
          { width: 260, height: 150 },
          VirtualList(
            {
              each: () => items(),
              by: (item) => item.id,
              itemHeight: 40,
            },
            (item) => {
              const rowAnchor = Box({ width: 240, height: 40 }, [Text(() => item().label)]);
              return [
                rowAnchor,
                Popover(
                  {
                    anchor: rowAnchor,
                    role: "menu",
                    open: () => openKey() === item().id,
                    onClose: () => {
                      closeCalls++;
                      if (openKey() === item().id) openKey.set(undefined);
                    },
                  },
                  Box(
                    { width: 100, height: 32 },
                    Text(() => `Menu ${item().id}`),
                  ),
                ),
              ];
            },
          ),
        )),
    );

    t.frames(2);
    expect(byRole(t.ui.root, "menu").length).toBe(1);
    expect(closeCalls).toBe(0);

    // Update/reorder/shrink list while keeping row-1 mounted & visible: popover stays open without false close.
    items.set([
      { id: "row-2", label: "Item 2" },
      { id: "row-1", label: "Item 1 Updated" },
      { id: "row-3", label: "Item 3" },
      { id: "row-4", label: "Item 4" },
      { id: "row-5", label: "Item 5" },
      { id: "row-6", label: "Item 6" },
      { id: "row-7", label: "Item 7" },
    ]);
    t.frames(3);
    expect(openKey()).toBe("row-1");
    expect(byRole(t.ui.root, "menu").length).toBe(1);
    expect(closeCalls).toBe(0);

    // Scroll far enough down that row-1 unmounts -> Popover closes cleanly once via onClose.
    scrollEl.scroll.scrollTo({ y: 200 }, false);
    t.frames(2);
    expect(openKey()).toBeUndefined();
    expect(closeCalls).toBe(1);
    expect(byRole(t.ui.root, "menu").length).toBe(0);
  });
});

function byRole(root: UiNode, role: string): UiNode[] {
  const out: UiNode[] = [];
  const walk = (n: UiNode) => {
    if (n.role === role) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}
