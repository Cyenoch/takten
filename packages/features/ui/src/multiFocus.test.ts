import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { bindingLabel } from "@takten/input";
import type { Rect } from "@takten/math";
import type { GamepadSnapshot, Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Box,
  Column,
  FocusScope,
  Follow,
  MultiFocusManager,
  Row,
  Scroll,
  Show,
  signal,
  Text,
  UiApi,
  uiPlugin,
  useUi,
  type PlayerSlot,
  type ScrollNode,
  type UiOptions,
  type UiChild,
  type UiNavigationKeys,
  type UiNode,
} from "./index";
import { portal } from "./control";

const STEP = 1 / 60;

const WASD_KEYS: UiNavigationKeys = {
  directions: { KeyW: "up", KeyS: "down", KeyA: "left", KeyD: "right" },
  confirm: ["KeyF"],
  back: ["KeyQ"],
};

const ARROW_KEYS: UiNavigationKeys = {
  directions: { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" },
  confirm: ["Enter"],
  back: ["Escape"],
};

const IJKL_KEYS: UiNavigationKeys = {
  directions: { KeyI: "up", KeyK: "down", KeyJ: "left", KeyL: "right" },
  confirm: ["KeyU"],
  back: ["KeyO"],
};

const NUMPAD_KEYS: UiNavigationKeys = {
  directions: { Numpad8: "up", Numpad2: "down", Numpad4: "left", Numpad6: "right" },
  confirm: ["NumpadEnter"],
  back: ["Numpad0"],
};

const pad = (index: number, ...pressed: number[]): GamepadSnapshot => ({
  index,
  axes: [0, 0, 0, 0],
  buttons: Array.from({ length: 17 }, (_, i) => ({
    pressed: pressed.includes(i),
    value: Number(pressed.includes(i)),
  })),
});

function setup(
  view?: () => UiChild,
  viewport: Partial<Viewport> = {},
  options: Omit<UiOptions, "platform"> = {},
) {
  const platform = headlessForTests({
    viewport: { width: 800, height: 600, ...viewport },
  });
  const plugin = uiPlugin({ platform, ...options });
  const app = buildTestApp(
    createApp().use(assetsPlugin).use(headlessRender()).use(textPlugin()).use(plugin),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP);
    }
  };
  if (view) ui.mount(view, { safeArea: false });
  frames();
  const key = (code: string, keyName?: string) => {
    platform.input.emit({
      type: "keydown",
      code,
      ...(keyName !== undefined && { key: keyName }),
    });
    platform.input.emit({ type: "keyup", code });
  };
  const pointer = (
    type: "down" | "move" | "up" | "cancel",
    x: number,
    y: number,
    id = 1,
    pointerType: "mouse" | "touch" = "mouse",
  ) =>
    platform.input.emit({
      type: `pointer${type}`,
      id,
      pointerType,
      x,
      y,
      buttons: type === "up" || type === "cancel" ? 0 : 1,
    });
  return { app, platform, ui, input: plugin.input, frames, key, pointer };
}

describe("MultiFocusManager", () => {
  test("focus requested during construction follows each seat and preserves its scroll", () => {
    const t = setup();
    const shown = signal(true);
    const scopes: UiNode[] = [];
    const lists: ScrollNode[] = [];
    t.ui.mount(() =>
      [0, 1].map((slot) => {
        // Request order differs from tree order when the channel claims its controls.
        const last = Box({ height: 30, shrink: 0, focusable: true, autoFocus: true });
        return (scopes[slot] = Box(
          { width: 300, height: 100 },
          (lists[slot] = Scroll({ height: 80 }, [
            Box({ height: 200, shrink: 0, focusable: true }),
            Box({
              height: 30,
              shrink: 0,
              focusable: true,
              focusId: "chosen" + slot,
              ref: (node) => t.ui.focus.set(node, false),
            }),
            () => (shown() ? last : null),
          ])),
        ));
      }),
    );
    const seats = ([0, 1] as const).map((playerSlot) =>
      t.ui.multiFocus.register({ playerSlot, scope: scopes[playerSlot]! }),
    );
    t.frames(3);
    expect(t.ui.focus.focused?.id).toBeUndefined();
    expect(seats.map((seat) => seat.focus.focused?.focusId)).toEqual(["chosen0", "chosen1"]);
    expect(lists.map((list) => list.scroll.y())).toEqual([0, 0]);
    // Recycling the retained row must not replay its initial request on either seat.
    shown.set(false);
    t.frames();
    shown.set(true);
    t.frames(3);
    expect(seats.map((seat) => seat.focus.focused?.focusId)).toEqual(["chosen0", "chosen1"]);
    expect(lists.map((list) => list.scroll.y())).toEqual([0, 0]);
  });

  test("a concealed seat ends its own confirmation and ignores input until a fresh press", () => {
    let visible = true;
    let left!: UiNode;
    let right!: UiNode;
    const events: string[] = [];
    const action = (id: string) =>
      Box({
        focusId: id,
        width: 60,
        height: 40,
        onPress: () => events.push(id),
        onPressEnd: () => events.push(`${id} end`),
      });
    const t = setup(() => [
      Follow(
        { space: "screen", at: () => (visible ? { x: 120, y: 100 } : undefined) },
        (left = Box(
          {
            onBack() {
              events.push("back");
              return true;
            },
            onShoulder() {
              events.push("shoulder");
              return true;
            },
          },
          action("left"),
        )),
      ),
      (right = Box({}, action("right"))),
    ]);
    const seat = t.ui.multiFocus.register({
      playerSlot: 0,
      scope: left,
      navigation: WASD_KEYS,
      shortcuts: { inspect: { keys: ["KeyR"], onPress: () => void events.push("inspect") } },
    });
    const other = t.ui.multiFocus.register({ playerSlot: 1, scope: right, navigation: ARROW_KEYS });
    t.frames();
    t.platform.input.emit({ type: "keydown", code: "Enter" });
    t.platform.input.setGamepads([pad(0, 0)]);
    t.frames();
    expect(events).toEqual(["right", "left"]);
    visible = false;
    t.frames(3);
    expect(seat.focus.byId("left")).toBeUndefined();
    expect(seat.focus.focused).toBeUndefined();
    expect(seat.focus.shortcutBinding("inspect")).toBeUndefined();
    expect(other.focus.focused?.pressed).toBe(true);
    t.key("KeyF");
    t.key("KeyR");
    t.key("KeyQ");
    t.platform.input.setGamepads([pad(0, 0, 5)]);
    t.frames();
    visible = true;
    t.frames(3);
    expect(seat.focus.shortcutBinding("inspect")?.keys).toEqual(["KeyR"]);
    expect(events).toEqual(["right", "left", "left end"]);
    t.platform.input.setGamepads([pad(0)]);
    t.frames();
    t.platform.input.emit({ type: "keyup", code: "Enter" });
    t.key("KeyF");
    expect(events).toEqual(["right", "left", "left end", "right end", "left", "left end"]);
  });

  test("a seat's Start shortcut opens a visible global focus scope after another seat uses the mouse", () => {
    let left!: UiNode;
    let right!: UiNode;
    let pause!: UiNode;
    const t = setup(() =>
      Row({}, [
        (left = Box({ width: 200, height: 100, onPress() {} })),
        (right = Box({ width: 200, height: 100 })),
      ]),
    );
    t.ui.multiFocus.register({ playerSlot: 0, scope: left });
    t.ui.multiFocus.register({
      playerSlot: 1,
      scope: right,
      shortcuts: {
        pause: {
          gamepadButtons: [9],
          onPress: () => {
            t.ui.mount(() => FocusScope({}, () => (pause = Box({ focusable: true }, "Resume"))));
          },
        },
      },
    });
    t.frames();
    const rect = t.ui.rectOf(left);
    t.pointer("down", rect.x + 10, rect.y + 10);
    t.pointer("up", rect.x + 10, rect.y + 10);
    t.platform.input.setGamepads([pad(1, 9)]);
    t.frames();
    expect(pause.focused).toBe(true);
  });

  test("a pointer-driven seat keeps a nested scope hidden until its own keyboard input", () => {
    let base!: UiNode;
    let other!: UiNode;
    let panel!: UiNode;
    let action!: UiNode;
    const t = setup(() =>
      Row({}, [
        (base = Box({ width: 200, height: 200 }, Box({ onPress() {} }, "Open"))),
        (other = Box({ width: 200, height: 200 })),
        (panel = Box({}, (action = Box({ focusable: true }, "Back")))),
      ]),
    );
    const seat = t.ui.multiFocus.register({
      playerSlot: 0,
      scope: base,
      navigation: WASD_KEYS,
    });
    t.ui.multiFocus.register({ playerSlot: 1, scope: other });
    t.frames();
    const rect = t.ui.rectOf(base.children[0]!);
    t.pointer("down", rect.x + 2, rect.y + 2);
    t.pointer("up", rect.x + 2, rect.y + 2);
    t.platform.input.setGamepads([pad(1, 13)]);
    t.frames();
    const close = seat.openScope(panel);
    t.frames();
    expect(action.focused).toBe(false);
    close();

    seat.focus.bindShortcuts({
      panel: {
        keys: ["KeyR"],
        onPress: () => {
          seat.openScope(panel);
        },
      },
    });
    t.key("KeyR");
    t.frames();
    expect(action.focused).toBe(true);
  });

  test("the owner's press on its blocked base closes its portaled popup and presses nothing there", () => {
    let base!: UiNode;
    let anchor!: UiNode;
    let other!: UiNode;
    let popup!: UiNode;
    let basePresses = 0;
    let closed = 0;
    const t = setup(() => {
      popup = Box({ position: "absolute", left: 300, top: 300, width: 80, height: 80 });
      portal(useUi().overlays, popup);
      return (base = Box({ width: 200, height: 200, onPress: () => basePresses++ }, [
        (anchor = Box({ width: 60, height: 40, onPress: () => basePresses++ })),
        (other = Box({ width: 60, height: 40, onPress: () => basePresses++ })),
      ]));
    });
    t.ui.multiFocus.register({ playerSlot: 0, scope: base }).openScope(popup);
    const stop = t.ui.dismissable({
      node: popup,
      anchor,
      dismiss: () => {
        closed++;
        stop();
      },
      swallow: true,
    });
    t.frames();
    const r = t.ui.rectOf(other);
    t.pointer("down", r.x + 5, r.y + 5);
    t.pointer("up", r.x + 5, r.y + 5);
    expect(closed).toBe(1);
    expect(basePresses).toBe(0);
  });

  test("a press of no seat closes every seat's popover", () => {
    const seats: UiNode[] = [];
    const popovers: UiNode[] = [];
    const t = setup(() =>
      Row({ gap: 200 }, [
        (seats[0] = Box(
          { width: 300, height: 600 },
          (popovers[0] = Box({ width: 50, height: 50 })),
        )),
        (seats[1] = Box(
          { width: 300, height: 600 },
          (popovers[1] = Box({ width: 50, height: 50 })),
        )),
      ]),
    );
    const closed: number[] = [];
    for (const slot of [0, 1] as const) {
      t.ui.multiFocus.register({
        playerSlot: slot,
        scope: seats[slot]!,
        pointerRegion: { x: slot * 500, y: 0, width: 300, height: 600 },
      });
      const stop = t.ui.dismissable({
        node: popovers[slot]!,
        anchor: undefined,
        dismiss: () => {
          closed.push(slot);
          stop();
        },
        swallow: false,
      });
    }
    t.pointer("down", 400, 300);
    t.pointer("up", 400, 300);
    expect(closed).toEqual([1, 0]);
  });

  test("a mouse of no seat on a seat's panel closes the other seat's popover", () => {
    const seats: UiNode[] = [];
    let control!: UiNode;
    let popover!: UiNode;
    let presses = 0;
    const t = setup(() =>
      Row({}, [
        (seats[0] = Box(
          { width: 400, height: 600 },
          (control = Box({ width: 80, height: 40, onPress: () => presses++ })),
        )),
        (seats[1] = Box({ width: 400, height: 600 }, (popover = Box({ width: 50, height: 50 })))),
      ]),
    );
    t.ui.multiFocus.register({ playerSlot: 0, scope: seats[0]! });
    t.ui.multiFocus.register({ playerSlot: 1, scope: seats[1]! });
    let closed = 0;
    const stop = t.ui.dismissable({
      node: popover,
      anchor: undefined,
      dismiss: () => {
        closed++;
        stop();
      },
      swallow: false,
    });
    const r = t.ui.rectOf(control);
    t.pointer("down", r.x + 5, r.y + 5);
    t.pointer("up", r.x + 5, r.y + 5);
    expect(closed).toBe(1);
    expect(presses).toBe(1);
  });

  test("a press inside another seat's popover closes nothing below it", () => {
    const seats: UiNode[] = [];
    const t = setup(() =>
      Row({}, [
        (seats[0] = Box({ width: 400, height: 600 })),
        (seats[1] = Box({ width: 400, height: 600 })),
      ]),
    );
    for (const slot of [0, 1] as const) {
      t.ui.multiFocus.register({
        playerSlot: slot,
        scope: seats[slot]!,
        pointerRegion: { x: slot * 400, y: 0, width: 400, height: 600 },
      });
    }
    let own!: UiNode;
    let spilling!: UiNode;
    t.ui.mount(
      () => [
        (own = Box({
          position: "absolute",
          left: 20,
          top: 20,
          width: 60,
          height: 60,
          hit: "block",
        })),
        // The right seat's popover reaches into the left half.
        (spilling = Box({
          position: "absolute",
          left: 300,
          top: 200,
          width: 200,
          height: 100,
          hit: "block",
        })),
      ],
      { safeArea: false },
    );
    t.frames();
    const closed: string[] = [];
    const open = (name: string, node: UiNode, anchor: UiNode) => {
      const stop = t.ui.dismissable({
        node,
        anchor,
        dismiss: () => {
          closed.push(name);
          stop();
        },
        swallow: true,
      });
    };
    open("left", own, seats[0]!);
    open("right", spilling, seats[1]!);
    t.pointer("down", 350, 250);
    t.pointer("up", 350, 250);
    expect(closed).toEqual([]);
  });

  test("a press dismisses only what its own seat or nobody opened", () => {
    let left!: UiNode;
    let right!: UiNode;
    let anchor!: UiNode;
    let popover!: UiNode;
    let rightPresses = 0;
    const t = setup(() =>
      Row({}, [
        (left = Box({ width: 400, height: 600 }, [
          (anchor = Box({ width: 80, height: 40, onPress() {} })),
          (popover = Box({ width: 120, height: 60 })),
        ])),
        (right = Box(
          { width: 400, height: 600 },
          Box({ width: 80, height: 40, onPress: () => rightPresses++ }),
        )),
      ]),
    );
    t.ui.multiFocus.register({
      playerSlot: 0,
      scope: left,
      pointerRegion: { x: 0, y: 0, width: 400, height: 600 },
    });
    t.ui.multiFocus.register({
      playerSlot: 1,
      scope: right,
      pointerRegion: { x: 400, y: 0, width: 400, height: 600 },
    });
    const closed: string[] = [];
    // Like a popover: closing it ends its registration.
    const open = (name: string, node: UiNode, anchor: UiNode | undefined) => {
      const stop = t.ui.dismissable({
        node,
        anchor,
        dismiss: () => {
          closed.push(name);
          stop();
        },
        swallow: name !== "shared",
      });
    };
    open("seat 0", popover, anchor);
    let shared!: UiNode;
    t.ui.mount(
      () => (shared = Box({ position: "absolute", left: 600, top: 500, width: 10, height: 10 })),
      {
        safeArea: false,
      },
    );
    t.frames();
    open("shared", shared, undefined);

    t.pointer("down", 420, 20);
    t.pointer("up", 420, 20);
    expect(closed).toEqual(["shared"]);
    expect(rightPresses).toBe(1);

    t.pointer("down", 200, 300);
    t.pointer("up", 200, 300);
    expect(closed).toEqual(["shared", "seat 0"]);
  });

  test("a seat can rejoin with the same panel after being released with an open scope", () => {
    let base!: UiNode;
    let panel!: UiNode;
    let presses = 0;
    const t = setup(
      () =>
        (base = Box(
          {},
          (panel = Box(
            {},
            Box({
              width: 80,
              height: 80,
              focusId: "continue",
              onPress: () => {
                presses++;
              },
            }),
          )),
        )),
    );
    const options = { playerSlot: 0 as const, scope: base };
    const seat = t.ui.multiFocus.register(options);
    seat.openScope(panel);
    seat.release();
    const rejoined = t.ui.multiFocus.register(options);
    expect(rejoined.focus.byId("continue")?.focusId).toBe("continue");
    t.pointer("down", 20, 20);
    t.pointer("up", 20, 20);
    expect(presses).toBe(1);
  });

  test.each(["pending", "settled"] as const)(
    "closing a scope with the pointer does not arm a %s choice",
    (state) => {
      const open = signal(state === "pending");
      let confirmed = 0;
      const t = setup(() =>
        FocusScope({}, () => [
          Box({
            autoFocus: true,
            onPress: () => {
              confirmed++;
            },
          }),
          Box({ focusable: true }),
          Show(open, () =>
            FocusScope({}, () => Box({ width: 80, height: 50, onPress: () => open.set(false) })),
          ),
        ]),
      );
      if (state === "settled") {
        t.key("ArrowDown");
        open.set(true);
        t.frames();
      }
      t.pointer("down", 20, 20, 1, "mouse");
      t.pointer("up", 20, 20, 1, "mouse");
      expect(open.peek()).toBe(false);
      t.frames();
      t.key("Enter");
      expect(confirmed).toBe(0);
      t.key("Enter");
      expect(confirmed).toBe(1);
    },
  );

  test("a nested overlay receives pointer presses while its base scope is inactive", () => {
    let base!: UiNode;
    let overlay!: UiNode;
    let basePresses = 0;
    let presses = 0;
    const t = setup(
      () =>
        (base = Box(
          {
            width: 200,
            height: 120,
            onPress: () => {
              basePresses++;
            },
          },
          (overlay = Box({
            width: 80,
            height: 50,
            onPress: () => {
              presses++;
            },
          })),
        )),
    );
    const close = t.ui.multiFocus.register({ playerSlot: 0, scope: base }).openScope(overlay);
    t.pointer("down", 20, 20);
    t.pointer("up", 20, 20);
    t.pointer("down", 100, 20);
    t.pointer("up", 100, 20);
    expect(presses).toBe(1);
    expect(basePresses).toBe(0);
    close();
    t.pointer("down", 20, 20);
    t.pointer("up", 20, 20);
    expect(presses).toBe(2);
  });

  test("a scroll outside a base seat scope receives wheel and touch drag", () => {
    let base!: UiNode;
    let list!: ScrollNode;
    const t = setup(
      () =>
        (list = Scroll(
          { width: 100, height: 100 },
          (base = Box({ height: 300, shrink: 0 }, Box({ height: 100, onPress() {} }))),
        )),
    );
    t.ui.multiFocus.register({ playerSlot: 0, scope: base });
    t.platform.input.emit({ type: "wheel", x: 50, y: 50, dx: 0, dy: 20 });
    t.frames(60);
    expect(list.scroll.y()).toBe(20);
    t.pointer("down", 50, 70);
    t.pointer("move", 50, 30);
    t.pointer("move", 50, 10);
    t.pointer("up", 50, 10);
    expect(list.scroll.y()).toBeGreaterThan(20);
  });

  test("closing an inner overlay returns its mounted content to the parent overlay", () => {
    let base!: UiNode;
    let outer!: UiNode;
    let inner!: UiNode;
    let presses = 0;
    const t = setup(() => {
      portal(
        useUi().overlays,
        (outer = Box(
          { width: 100, height: 100 },
          (inner = Box({
            width: 80,
            height: 80,
            onPress: () => {
              presses++;
            },
          })),
        )),
      );
      return (base = Box({}));
    });
    const seat = t.ui.multiFocus.register({ playerSlot: 0, scope: base });
    seat.openScope(outer);
    seat.openScope(inner)();
    t.pointer("down", 20, 20);
    t.pointer("up", 20, 20);
    expect(presses).toBe(1);
  });

  test.each([false, true])(
    "an empty overlay blocks presses behind it and above the seat (portaled=%s)",
    (portaled) => {
      let base!: UiNode;
      let overlay!: UiNode;
      let presses = 0;
      const t = setup(() => {
        overlay = Box({ width: 80, height: 80 });
        if (portaled) portal(useUi().overlays, overlay);
        return Box(
          {
            width: 100,
            height: 100,
            onPress: () => {
              presses++;
            },
          },
          (base = Box({ width: 100, height: 100 }, portaled ? null : overlay)),
        );
      });
      t.ui.multiFocus.register({ playerSlot: 0, scope: base }).openScope(overlay);
      t.pointer("down", 20, 20);
      t.pointer("up", 20, 20);
      expect(presses).toBe(0);
    },
  );

  test.each([false, true])(
    "an active overlay blocks presses in the base scope and its ancestors (portaled=%s)",
    (portaled) => {
      let base!: UiNode;
      let overlay!: UiNode;
      let basePresses = 0;
      let ancestorPresses = 0;
      const t = setup(() => {
        overlay = Box({ width: 40, height: 40 });
        if (portaled) portal(useUi().overlays, overlay);
        return Box(
          {
            width: 100,
            height: 100,
            onPress: () => {
              ancestorPresses++;
            },
          },
          (base = Box(
            {
              width: 100,
              height: 100,
              onPress: () => {
                basePresses++;
              },
            },
            portaled ? null : overlay,
          )),
        );
      });
      t.ui.multiFocus.register({ playerSlot: 0, scope: base }).openScope(overlay);
      t.pointer("down", 80, 80);
      t.pointer("up", 80, 80);
      expect([basePresses, ancestorPresses]).toEqual([0, 0]);
    },
  );

  test("closing sibling overlays out of order restores the original focused control", () => {
    let base!: UiNode;
    let previous!: UiNode;
    let a!: UiNode;
    let b!: UiNode;
    const t = setup(() =>
      Column({}, [
        (base = Box({}, [
          Box({ focusable: true }),
          (previous = Box({ autoFocus: true, focusable: true })),
        ])),
        (a = Box({}, Box({ focusable: true }))),
        (b = Box({}, Box({ focusable: true }))),
      ]),
    );
    const seat = t.ui.multiFocus.register({ playerSlot: 0, scope: base, navigation: WASD_KEYS });
    t.frames();
    seat.focus.step(-1);
    seat.focus.step(1);
    expect(seat.focus.focused?.id).toBe(previous.id);
    const closeA = seat.openScope(a);
    t.frames();
    const closeB = seat.openScope(b);
    t.frames();
    closeA();
    closeB();
    t.frames();
    expect(seat.focus.focused?.id).toBe(previous.id);
  });

  test("a shared modifier does not switch a gamepad seat to keyboard prompts", () => {
    const scopes: UiNode[] = [];
    const t = setup(() =>
      Column(
        {},
        [0, 1].map((slot) => (scopes[slot] = Box({}))),
      ),
    );
    t.ui.multiFocus.register({ playerSlot: 0, scope: scopes[0]!, navigation: WASD_KEYS });
    const right = t.ui.multiFocus.register({
      playerSlot: 1,
      scope: scopes[1]!,
      navigation: ARROW_KEYS,
    });
    t.platform.input.setGamepads([pad(1, 13)]);
    t.frames();
    expect(right.inputDevice().kind).toBe("gamepad");
    t.key("ShiftLeft");
    expect(right.inputDevice().kind).toBe("gamepad");
  });

  test("a released seat's mounted overlay cannot receive pointer or global focus", () => {
    let base!: UiNode;
    let overlay!: UiNode;
    let presses = 0;
    const t = setup(() =>
      Column({}, [
        (base = Box({})),
        (overlay = Box(
          { width: 120, height: 100 },
          Box({
            focusId: "overlay-action",
            width: 80,
            height: 80,
            onPress: () => {
              presses++;
            },
          }),
        )),
      ]),
    );
    const seat = t.ui.multiFocus.register({ playerSlot: 0, scope: base });
    seat.openScope(overlay);
    seat.release();
    t.pointer("down", 20, 20);
    t.pointer("up", 20, 20);
    expect(presses).toBe(0);
    expect(t.ui.focus.byId("overlay-action")).toBeUndefined();
  });

  test("an extra gamepad axis resting at its minimum does not change the seat's device", () => {
    let scope!: UiNode;
    const t = setup(() => (scope = Box({})));
    const seat = t.ui.multiFocus.register({ playerSlot: 0, scope });
    t.platform.input.setGamepads([{ ...pad(0), axes: [0, 0, 0, 0, -1] }]);
    t.frames();
    expect(seat.inputDevice().kind).toBe("keyboard");
  });

  test("key prompts use the last device and pad identity of their own focus channel", () => {
    const scopes: UiNode[] = [];
    const labels = new Map<string, string>();
    const t = setup(
      () =>
        Column(
          {},
          [0, 1].map(
            (slot) => (scopes[slot] = Box({}, Text(`[key=confirm${slot}]`, { markup: true }))),
          ),
        ),
      {},
      {
        resolveKey(action, device, channel) {
          const last = channel?.inputDevice();
          const label = `${channel?.playerSlot}:${device}:${last?.kind === "gamepad" ? last.id : ""}`;
          labels.set(action, label);
          return { label };
        },
      },
    );
    const left = t.ui.multiFocus.register({ playerSlot: 0, scope: scopes[0]! });
    const right = t.ui.multiFocus.register({
      playerSlot: 1,
      scope: scopes[1]!,
      navigation: ARROW_KEYS,
    });
    t.platform.input.setGamepads([{ ...pad(0, 13), id: "controller A" }]);
    t.frames();
    t.key("ArrowDown");
    t.frames();
    expect(left.inputDevice()).toEqual({ kind: "gamepad", index: 0, id: "controller A" });
    expect(right.inputDevice()).toEqual({ kind: "keyboard" });
    expect(labels.get("confirm0")).toBe("0:gamepad:controller A");
    expect(labels.get("confirm1")).toBe("1:keyboard:");
  });

  test("a portaled seat scope traps only that seat and restores focus when Back closes it", () => {
    let first!: UiNode;
    let second!: UiNode;
    let previous!: UiNode;
    let next!: UiNode;
    let modal!: UiNode;
    let modalButton!: UiNode;
    let close: () => void;
    let presses = 0;
    const open = signal(false);
    const t = setup(() => {
      const ui = useUi();
      return Column({}, [
        (first = Box({}, (previous = Box({ focusable: true, autoFocus: true })))),
        (second = Box({}, (next = Box({ focusable: true })))),
        Show(open, () => {
          modal = Box(
            {
              width: 800,
              height: 600,
              onBack: () => {
                close();
                open.set(false);
                return true;
              },
            },
            (modalButton = Box({
              width: 800,
              height: 600,
              autoFocus: true,
              onPress: () => {
                presses++;
              },
            })),
          );
          close = ui.multiFocus.get(0)!.openScope(modal);
          portal(ui.overlays, modal);
          return null;
        }),
      ]);
    });
    const left = t.ui.multiFocus.register({
      playerSlot: 0,
      scope: first,
      navigation: WASD_KEYS,
      pointerRegion: { x: 0, y: 0, width: 400, height: 600 },
    });
    const right = t.ui.multiFocus.register({
      playerSlot: 1,
      scope: second,
      navigation: ARROW_KEYS,
    });
    t.frames();
    expect(left.focus.focused).toBe(previous);
    open.set(true);
    t.frames();
    expect(left.focus.focused).toBe(modalButton);
    t.key("ArrowDown");
    expect(right.focus.focused).toBe(next);
    t.pointer("down", 600, 20);
    t.pointer("up", 600, 20);
    expect(presses).toBe(0);
    t.key("KeyQ");
    t.frames();
    expect(open.peek()).toBe(false);
    expect(left.focus.focused).toBe(previous);
    expect(right.focus.focused).toBe(next);
  });

  test("shared shortcut bindings favor the seat that owns the keyboard", () => {
    const scopes: UiNode[] = [];
    const t = setup(() =>
      Column(
        {},
        [0, 1, 2].map((i) => (scopes[i] = FocusScope({}))),
      ),
    );
    const presses: number[] = [];
    for (const playerSlot of [0, 1, 2] as const) {
      t.ui.multiFocus.register({
        playerSlot,
        scope: scopes[playerSlot]!,
        ...(playerSlot === 0 && { keyboard: { kind: "none" } as const }),
        ...(playerSlot === 2 && { navigation: WASD_KEYS }),
        shortcuts: {
          ready: {
            keys: ["KeyR"],
            gamepadButtons: [3],
            onPress: () => {
              presses.push(playerSlot);
            },
          },
        },
      });
    }
    t.key("KeyR");
    t.platform.input.setGamepads([pad(0, 3)]);
    t.frames();
    expect(presses).toEqual([2, 0]);
  });

  test("pad shortcuts reserve no navigation keys and later keyboard bindings take effect", () => {
    let scope!: UiNode;
    let inspected = 0;
    const t = setup(
      () =>
        (scope = FocusScope({}, () =>
          Box({ autoFocus: true, focusable: true, width: 40, height: 40 }),
        )),
    );
    const seat = t.ui.multiFocus.register({
      playerSlot: 0,
      scope,
      shortcuts: { inspect: { gamepadButtons: [2], onPress() {} } },
    });
    const keys: string[] = [];
    t.input.onEvent((event) => {
      if (event.type === "keydown") keys.push(event.code);
    });
    t.key("Enter");
    expect(keys).toEqual(["Enter"]);
    seat.focus.bindShortcuts({
      inspect: {
        keys: ["KeyR"],
        onPress() {
          inspected++;
        },
      },
    });
    t.key("KeyR");
    expect(inspected).toBe(1);
    expect(keys).toEqual(["Enter"]);
  });

  test("a consumed seat modifier shortcut never reaches gameplay", () => {
    let scope!: UiNode;
    let pressed = 0;
    const t = setup(() => (scope = FocusScope({})));
    t.ui.multiFocus.register({
      playerSlot: 0,
      scope,
      navigation: WASD_KEYS,
      shortcuts: {
        inspect: {
          keys: ["ShiftLeft"],
          onPress() {
            pressed++;
          },
        },
      },
    });
    const keys: string[] = [];
    t.input.onEvent((event) => {
      if (event.type === "keydown") keys.push(event.code);
    });
    t.key("ShiftLeft");
    expect(pressed).toBe(1);
    expect(keys).toEqual([]);
  });

  test("a focused global control outside a scope does not suppress seat shortcuts", () => {
    let scope!: UiNode;
    let global!: UiNode;
    let pressed = 0;
    const t = setup(() =>
      Column({}, [
        (global = Box({ focusable: true, width: 40, height: 40 })),
        (scope = FocusScope({})),
      ]),
    );
    t.ui.multiFocus.register({
      playerSlot: 0,
      scope,
      shortcuts: {
        inspect: {
          gamepadButtons: [2],
          onPress() {
            pressed++;
          },
        },
      },
    });
    t.ui.focus.set(global);
    t.platform.input.setGamepads([pad(0, 2)]);
    t.frames();
    expect(pressed).toBe(1);
  });

  test("named shortcuts route physical key bindings and independent button edges to their seats", () => {
    const scopes: UiNode[] = [];
    const presses: string[] = [];
    const t = setup(() =>
      Column(
        {},
        [0, 1].map((i) => (scopes[i] = FocusScope({}))),
      ),
    );
    const register = (i: 0 | 1) =>
      t.ui.multiFocus.register({
        playerSlot: i,
        scope: scopes[i]!,
        shortcuts: {
          inspect: {
            keys: [i === 0 ? "KeyR" : "Comma"],
            gamepadButtons: [2],
            onPress: () => {
              presses.push(`inspect ${i}`);
            },
          },
          pin: {
            gamepadButtons: [8],
            onPress: () => {
              presses.push(`pin ${i}`);
            },
          },
          details: {
            gamepadButtons: [3],
            onPress: () => {
              presses.push(`details ${i}`);
            },
          },
        },
      });
    const first = register(0);
    const second = register(1);
    expect(bindingLabel(`key:${second.focus.shortcutBinding("inspect")!.keys![0]!}`)).toBe(",");
    expect(bindingLabel(`pad:${first.focus.shortcutBinding("pin")!.gamepadButtons![0]!}`)).toBe(
      "Select",
    );
    t.key("KeyR");
    t.key("Comma");
    t.platform.input.setGamepads([pad(0, 2), pad(1)]);
    t.frames(2);
    t.platform.input.setGamepads([pad(0, 2), pad(1, 2, 8, 3)]);
    t.frames(2);
    expect(presses).toEqual([
      "inspect 0",
      "inspect 1",
      "inspect 0",
      "inspect 1",
      "details 1",
      "pin 1",
    ]);
  });

  test("supports 4 concurrent players navigating and activating without stealing focus", () => {
    const counts = [0, 0, 0, 0];
    const scopes: UiNode[] = [];
    const buttons: UiNode[][] = [[], [], [], []];
    const navs = [WASD_KEYS, ARROW_KEYS, IJKL_KEYS, NUMPAD_KEYS];

    const t = setup(() =>
      Column({ width: 800, height: 600 }, [
        Row(
          { height: 300 },
          [0, 1].map(
            (slot) =>
              (scopes[slot] = FocusScope(
                { width: 400, height: 300, wrapFocus: true, gap: "sm", padding: "sm" },
                () => [
                  (buttons[slot]![0] = Box(
                    { autoFocus: true, focusId: "buy", onPress: () => (counts[slot]! += 1) },
                    `P${slot} Buy`,
                  )),
                  (buttons[slot]![1] = Box(
                    { focusId: "ready", onPress: () => (counts[slot]! += 10) },
                    `P${slot} Ready`,
                  )),
                ],
              )),
          ),
        ),
        Row(
          { height: 300 },
          [2, 3].map(
            (slot) =>
              (scopes[slot] = FocusScope(
                { width: 400, height: 300, wrapFocus: true, gap: "sm", padding: "sm" },
                () => [
                  (buttons[slot]![0] = Box(
                    { autoFocus: true, focusId: "buy", onPress: () => (counts[slot]! += 1) },
                    `P${slot} Buy`,
                  )),
                  (buttons[slot]![1] = Box(
                    { focusId: "ready", onPress: () => (counts[slot]! += 10) },
                    `P${slot} Ready`,
                  )),
                ],
              )),
          ),
        ),
      ]),
    );

    const manager = new MultiFocusManager(t.ui);
    const channels = ([0, 1, 2, 3] as const).map((slot) =>
      manager.register({
        playerSlot: slot,
        scope: scopes[slot]!,
        navigation: navs[slot],
      }),
    );

    t.frames();
    // Global single-player focus stays idle while each channel settles its own autoFocus.
    expect(t.ui.focus.focused).toBeUndefined();
    expect(t.ui.focus.scopeCount).toBe(0);
    for (let s = 0; s < 4; s++) {
      expect(channels[s]!.focus.focused).toBe(buttons[s]![0]);
      expect(channels[s]!.focus.byId("buy")).toBe(buttons[s]![0]);
      expect(channels[s]!.focus.byId("ready")).toBe(buttons[s]![1]);
    }

    // Move P1 down & confirm, move P3 down & confirm via keyboard without touching P0 or P2.
    t.key("ArrowDown");
    t.key("Enter");
    t.key("Numpad2");
    t.key("NumpadEnter");
    expect(channels[0]!.focus.focused).toBe(buttons[0]![0]);
    expect(channels[1]!.focus.focused).toBe(buttons[1]![1]);
    expect(channels[2]!.focus.focused).toBe(buttons[2]![0]);
    expect(channels[3]!.focus.focused).toBe(buttons[3]![1]);
    expect(counts).toEqual([0, 10, 0, 10]);

    // Drive P0 with gamepad 0 and P2 with gamepad 2 simultaneously in the same frames.
    t.platform.input.setGamepads([pad(0, 13), pad(2, 0)]);
    t.frames(2);
    t.platform.input.setGamepads([pad(0, 0), pad(2)]);
    t.frames(2);
    expect(channels[0]!.focus.focused).toBe(buttons[0]![1]);
    expect(channels[1]!.focus.focused).toBe(buttons[1]![1]);
    expect(channels[2]!.focus.focused).toBe(buttons[2]![0]);
    expect(channels[3]!.focus.focused).toBe(buttons[3]![1]);
    expect(counts).toEqual([10, 10, 1, 10]);

    // Focus visibility & focusStyle stay independent across channels.
    expect(channels[0]!.focus.visible).toBe(true);
    expect(channels[1]!.focus.visible).toBe(true);
    channels[0]!.focus.pointerUsed();
    expect(channels[0]!.focus.visible).toBe(false);
    expect(channels[1]!.focus.visible).toBe(true);
    expect(buttons[1]![1]!.focused).toBe(true);
    expect(t.ui.isFocusVisibleFor(buttons[1]![1]!)).toBe(true);

    manager.dispose();
  });

  test("routes pointer hit regions and multi-touch independently without stealing sibling focus", () => {
    const p1Presses = { count: 0 };
    const p2Presses = { count: 0 };
    const p1Region = signal<Rect>({ x: 0, y: 0, width: 400, height: 600 });
    const p2Region = signal<Rect>({ x: 400, y: 0, width: 400, height: 600 });

    let p1Scope!: UiNode;
    let p2Scope!: UiNode;
    let p1Btn!: UiNode;
    let p1OverflowBtn!: UiNode;
    let p2Btn!: UiNode;

    const t = setup(() =>
      Box({ position: "absolute", inset: 0 }, [
        (p1Scope = Box({ position: "absolute", left: 0, top: 0, width: 400, height: 600 }, [
          (p1Btn = Box(
            {
              position: "absolute",
              left: 20,
              top: 20,
              width: 120,
              height: 40,
              onPress: () => p1Presses.count++,
            },
            "P1",
          )),
          // Visually spills into P2's right half, but P1's pointerRegion blocks hits past x=400.
          (p1OverflowBtn = Box(
            {
              position: "absolute",
              left: 420,
              top: 100,
              width: 100,
              height: 40,
              onPress: () => p1Presses.count++,
            },
            "Leak",
          )),
        ])),
        (p2Scope = Box({ position: "absolute", left: 400, top: 0, width: 400, height: 600 }, [
          (p2Btn = Box(
            {
              position: "absolute",
              left: 20,
              top: 20,
              width: 120,
              height: 40,
              autoFocus: true,
              onPress: () => p2Presses.count++,
            },
            "P2",
          )),
        ])),
      ]),
    );

    const ch0 = t.ui.multiFocus.register({
      playerSlot: 0,
      scope: p1Scope,
      navigation: WASD_KEYS,
      pointerRegion: p1Region,
    });
    const ch1 = t.ui.multiFocus.register({
      playerSlot: 1,
      scope: p2Scope,
      navigation: ARROW_KEYS,
      pointerRegion: p2Region,
    });

    t.frames();
    // P2 focuses via keyboard so its focus ring is visible.
    t.key("ArrowDown");
    expect(ch1.focus.visible).toBe(true);
    expect(ch1.focus.focused).toBe(p2Btn);

    // P1 clicks inside P1's region: P2's focus stays visible and untouched.
    t.pointer("down", 60, 40, 1, "mouse");
    t.pointer("up", 60, 40, 1, "mouse");
    expect(p1Presses.count).toBe(1);
    expect(ch1.focus.visible).toBe(true);
    expect(ch1.focus.focused).toBe(p2Btn);

    // Clicking P1's overflowing button at x=450 is blocked by P1's pointerRegion, matching ui.hitTest.
    expect(p1OverflowBtn.box.width).toBe(100);
    expect(t.ui.hitTest(450, 120)).toBeUndefined();
    expect(t.ui.hitTest(60, 40)?.id).toBe(p1Btn.id);
    t.pointer("down", 450, 120, 1, "mouse");
    t.pointer("up", 450, 120, 1, "mouse");
    expect(p1Presses.count).toBe(1);

    // Simultaneous multi-touch in P1 (finger id=10) and P2 (finger id=11).
    t.pointer("down", 60, 40, 10, "touch");
    t.pointer("down", 460, 40, 11, "touch");
    expect(p1Btn.pressed).toBe(true);
    expect(p2Btn.pressed).toBe(true);
    t.pointer("up", 60, 40, 10, "touch");
    t.pointer("up", 460, 40, 11, "touch");
    expect(p1Presses.count).toBe(2);
    expect(p2Presses.count).toBe(1);

    // pointerFilter can also isolate pointer ids per player.
    ch0.release();
    t.ui.multiFocus.register({
      playerSlot: 0,
      scope: p1Scope,
      pointerRegion: p1Region,
      pointerFilter: (e) => e.id === 20,
    });
    t.pointer("down", 60, 40, 21, "touch");
    t.pointer("up", 60, 40, 21, "touch");
    expect(p1Presses.count).toBe(2);
    t.pointer("down", 60, 40, 20, "touch");
    t.pointer("up", 60, 40, 20, "touch");
    expect(p1Presses.count).toBe(3);
  });

  test("validates playerSlot, rejects duplicates/overlaps, and cleans up on release and dispose", () => {
    let scopeA!: UiNode;
    let scopeB!: UiNode;
    let nested!: UiNode;
    let btnA!: UiNode;
    const showA = signal(true);

    const t = setup(() =>
      Row({}, [
        Show(
          showA,
          () =>
            (scopeA = FocusScope({}, () => [
              (btnA = Box({ autoFocus: true, onPress() {} }, "A")),
              (nested = Box({}, Box({ onPress() {} }, "Nested"))),
            ])),
        ),
        (scopeB = FocusScope({}, () => Box({ onPress() {} }, "B"))),
      ]),
    );

    const manager = t.ui.multiFocus;

    // Invalid slot numbers must be rejected explicitly.
    for (const bad of [-1, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => manager.register({ playerSlot: bad as PlayerSlot, scope: scopeA })).toThrow();
      expect(() => manager.get(bad as PlayerSlot)).toThrow();
      expect(() => manager.release(bad as PlayerSlot)).toThrow();
    }

    const ch0 = manager.register({ playerSlot: 0, scope: scopeA, navigation: WASD_KEYS });
    t.frames();
    expect(manager.has(0)).toBe(true);
    expect(manager.size).toBe(1);
    expect(ch0.focus.focused).toBe(btnA);

    // Duplicate slot registration throws explicitly.
    expect(() =>
      manager.register({ playerSlot: 0, scope: scopeB, navigation: ARROW_KEYS }),
    ).toThrow(/already registered/);

    // Duplicate or overlapping scope node throws explicitly.
    expect(() =>
      manager.register({ playerSlot: 1, scope: scopeA, navigation: ARROW_KEYS }),
    ).toThrow(/already bound/);
    expect(() =>
      manager.register({ playerSlot: 1, scope: nested, navigation: ARROW_KEYS }),
    ).toThrow(/overlaps/);

    // Unmounting scopeA automatically releases slot 0 without stale focus/references.
    showA.set(false);
    t.frames();
    expect(manager.has(0)).toBe(false);
    expect(manager.size).toBe(0);
    expect(ch0.active).toBe(false);
    expect(btnA.focused).toBe(false);

    // Slot 0 can be re-registered cleanly after release.
    const ch0b = manager.register({ playerSlot: 0, scope: scopeB, navigation: ARROW_KEYS });
    t.frames();
    t.key("ArrowDown");
    expect(ch0b.focus.focused).not.toBeUndefined();

    // Release clears focused node and returns false on redundant release.
    expect(manager.release(0)).toBe(true);
    expect(manager.release(0)).toBe(false);
    expect(ch0b.active).toBe(false);
    expect(ch0b.focus.focused).toBeUndefined();

    // Dispose detaches from Ui and rejects subsequent registrations.
    manager.dispose();
    expect(manager.disposed).toBe(true);
    expect(t.ui.attachedMultiFocus).toBeUndefined();
    expect(() => manager.register({ playerSlot: 1, scope: scopeB })).toThrow(/disposed/);
  });

  test("routes dynamic autoFocus inside an active channel without hijacking ui.focus or sibling input", () => {
    const showConfirm = signal(false);
    let p0ConfirmPresses = 0;
    let p1Btn2Presses = 0;
    let p0Scope!: UiNode;
    let p1Scope!: UiNode;
    let p0Confirm!: UiNode;
    let p1Btn1!: UiNode;
    let p1Btn2!: UiNode;

    const t = setup(() =>
      Row({ width: 800, height: 600 }, [
        (p0Scope = FocusScope({ width: 400, height: 600 }, () => [
          Box({ focusId: "item", onPress() {} }, "P0 Item"),
          Show(
            showConfirm,
            () =>
              (p0Confirm = Box(
                { autoFocus: true, focusId: "confirm", onPress: () => p0ConfirmPresses++ },
                "Confirm",
              )),
          ),
        ])),
        (p1Scope = FocusScope({ width: 400, height: 600 }, () => [
          (p1Btn1 = Box({ autoFocus: true, focusId: "p1-a", onPress() {} }, "P1 A")),
          (p1Btn2 = Box({ focusId: "p1-b", onPress: () => p1Btn2Presses++ }, "P1 B")),
        ])),
      ]),
    );

    const ch0 = t.ui.multiFocus.register({
      playerSlot: 0,
      scope: p0Scope,
      navigation: WASD_KEYS,
    });
    const ch1 = t.ui.multiFocus.register({
      playerSlot: 1,
      scope: p1Scope,
      navigation: ARROW_KEYS,
    });
    t.frames();
    expect(ch1.focus.focused).toBe(p1Btn1);

    // Dynamically reveal an autoFocus button inside P0's already-registered channel.
    showConfirm.set(true);
    t.frames(2);

    expect(t.ui.focus.focused).toBeUndefined();
    expect(t.ui.focus.active).toBe(false);
    expect(ch0.focus.focused).toBe(p0Confirm);
    // Global ui.focus cannot traverse or find nodes inside channel-owned subtrees.
    expect(t.ui.focus.byId("confirm")).toBeUndefined();
    t.ui.focus.move("down");
    expect(t.ui.focus.focused).toBeUndefined();

    // P1's keyboard and gamepad 1 still drive only P1, never P0's newly focused button.
    t.key("ArrowDown");
    t.key("Enter");
    expect(ch1.focus.focused).toBe(p1Btn2);
    expect(p1Btn2Presses).toBe(1);
    expect(p0ConfirmPresses).toBe(0);

    t.platform.input.setGamepads([pad(1, 0)]);
    t.frames(2);
    t.platform.input.setGamepads([pad(1)]);
    t.frames(2);
    expect(p1Btn2Presses).toBe(2);
    expect(p0ConfirmPresses).toBe(0);
  });

  test("withholds held directional keys and exclusive unbound keys from game across frames", () => {
    const gameEvents: { type: string; code?: string }[] = [];
    let p0Scope!: UiNode;
    let p1Scope!: UiNode;
    let p0Btn1!: UiNode;
    let p0Btn2!: UiNode;
    let p1Btn1!: UiNode;
    let p1Btn2!: UiNode;

    const t = setup(() =>
      Row({ width: 800, height: 600 }, [
        (p0Scope = FocusScope({ width: 400, height: 600 }, () => [
          (p0Btn1 = Box({ autoFocus: true, onPress() {} }, "P0-1")),
          (p0Btn2 = Box({ onPress() {} }, "P0-2")),
        ])),
        (p1Scope = FocusScope({ width: 400, height: 600 }, () => [
          (p1Btn1 = Box({ autoFocus: true, onPress() {} }, "P1-1")),
          (p1Btn2 = Box({ onPress() {} }, "P1-2")),
        ])),
      ]),
    );
    t.input.onEvent((e) => {
      if (e.type === "keydown" || e.type === "keyup") {
        gameEvents.push({ type: e.type, code: e.code });
      }
    });

    t.ui.multiFocus.register({
      playerSlot: 0,
      scope: p0Scope,
      navigation: WASD_KEYS,
    });
    t.ui.multiFocus.register({
      playerSlot: 1,
      scope: p1Scope,
      navigation: ARROW_KEYS,
    });
    t.frames();
    expect(p0Btn1.focused).toBe(true);
    expect(p1Btn1.focused).toBe(true);

    // Hold KeyS (P0) and ArrowDown (P1) across multiple frames: neither leaks to game.
    t.platform.input.emit({ type: "keydown", code: "KeyS", key: "s" });
    t.platform.input.emit({ type: "keydown", code: "ArrowDown", key: "ArrowDown" });
    t.frames(5);
    expect(p0Btn2.focused).toBe(true);
    expect(p1Btn2.focused).toBe(true);
    expect(gameEvents).toEqual([]);

    // Releasing P0's channel while KeyS is still held hands KeyS over, while ArrowDown stays withheld.
    t.ui.multiFocus.release(0);
    t.frames(1);
    expect(gameEvents).toEqual([{ type: "keydown", code: "KeyS" }]);

    t.platform.input.emit({ type: "keyup", code: "KeyS" });
    t.platform.input.emit({ type: "keyup", code: "ArrowDown" });
    t.frames(1);
    expect(gameEvents).toEqual([
      { type: "keydown", code: "KeyS" },
      { type: "keyup", code: "KeyS" },
    ]);

    // Exclusive channel with unbound KeyX held across frames emits zero phantom keydown+keyup.
    gameEvents.length = 0;
    t.ui.multiFocus.release(1);
    t.ui.multiFocus.register({
      playerSlot: 0,
      scope: p0Scope,
      navigation: WASD_KEYS,
      exclusive: true,
    });
    t.platform.input.emit({ type: "keydown", code: "KeyX", key: "x" });
    t.frames(2);
    t.platform.input.emit({ type: "keyup", code: "KeyX" });
    t.frames(1);
    expect(gameEvents).toEqual([]);
  });

  test("does not accumulate owner cleanups across repeated register and release cycles", () => {
    let persistentScope!: UiNode;
    const t = setup(
      () =>
        (persistentScope = FocusScope({ width: 400, height: 600 }, () =>
          Box({ autoFocus: true, onPress() {} }, "Persistent"),
        )),
    );

    const manager = t.ui.multiFocus;
    const initialCleanups = persistentScope.owner?.cleanups?.length ?? 0;
    const initialChildren = persistentScope.owner?.children?.size ?? 0;

    for (let i = 0; i < 10; i++) {
      manager.register({ playerSlot: 0, scope: persistentScope, navigation: WASD_KEYS });
      expect(manager.release(0)).toBe(true);
    }

    expect(persistentScope.owner?.cleanups?.length ?? 0).toBe(initialCleanups);
    expect(persistentScope.owner?.children?.size ?? 0).toBe(initialChildren);
  });

  test("navigation shortcuts switch a seat into focus-visible mode and support takeover/yield coordination", () => {
    let scope!: UiNode;
    let leftBtn!: UiNode;
    let rightBtn!: UiNode;
    const log: string[] = [];
    let takeoverActive = true;

    const t = setup(
      () =>
        (scope = FocusScope({ width: 400, height: 200 }, () =>
          Row({ gap: 12 }, [
            (leftBtn = Box({
              focusId: "left",
              autoFocus: true,
              width: 60,
              height: 30,
              onPress() {},
            })),
            (rightBtn = Box({ focusId: "right", width: 60, height: 30, onPress() {} })),
          ]),
        )),
    );

    const seat = t.ui.multiFocus.register({
      playerSlot: 0,
      scope,
      navigation: ARROW_KEYS,
      shortcuts: {
        lb: {
          gamepadButtons: [4],
          navigation: "takeover",
          onPress: () => {
            if (!takeoverActive) return false;
            log.push("lb-takeover");
            return true;
          },
        },
        rbNav: {
          gamepadButtons: [15], // overlaps pad d-pad right
          navigation: "yield",
          onPress: () => {
            log.push("dpad-right-edge");
          },
        },
      },
    });

    // Pointer click inside seat clears focus-visible ring.
    const lr = t.ui.rectOf(leftBtn);
    t.platform.input.emit({
      type: "pointerdown",
      id: 1,
      pointerType: "mouse",
      x: lr.x + 5,
      y: lr.y + 5,
      buttons: 1,
    });
    t.platform.input.emit({
      type: "pointerup",
      id: 1,
      pointerType: "mouse",
      x: lr.x + 5,
      y: lr.y + 5,
      buttons: 0,
    });
    t.frames();
    expect(seat.focus.visible).toBe(false);

    // Declining a "takeover" shortcut preserves focus-visible === false.
    takeoverActive = false;
    t.platform.input.setGamepads([pad(0, 4)]);
    t.frames();
    expect(log).toEqual([]);
    expect(seat.focus.visible).toBe(false);
    t.platform.input.setGamepads([pad(0)]);
    t.frames();

    // Gamepad shoulder navigation shortcut restores focus-visible mode when accepted.
    takeoverActive = true;
    t.platform.input.setGamepads([pad(0, 4)]);
    t.frames();
    expect(log).toEqual(["lb-takeover"]);
    expect(seat.focus.visible).toBe(true);

    t.platform.input.setGamepads([pad(0)]);
    t.frames();

    // Yielding navigation shortcut lets pad D-pad right navigate from leftBtn to rightBtn first;
    // at right edge, navigation declines and shortcut runs cleanly.
    t.platform.input.setGamepads([pad(0, 15)]);
    t.frames();
    expect(seat.focus.focused).toBe(rightBtn);
    expect(log).toEqual(["lb-takeover"]);

    t.platform.input.setGamepads([pad(0)]);
    t.frames();
    t.platform.input.setGamepads([pad(0, 15)]);
    t.frames();
    expect(log).toEqual(["lb-takeover", "dpad-right-edge"]);
  });
});
