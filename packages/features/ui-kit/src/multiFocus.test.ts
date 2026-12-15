import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { GamepadSnapshot, Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Box,
  Column,
  FocusScope,
  MultiFocusManager,
  Row,
  signal,
  UiApi,
  uiPlugin,
  type UiOptions,
  type UiChild,
  type UiNavigationKeys,
  type UiNode,
} from "@takten/ui";
import { Button, KeyHint, Modal, TextInput } from "./index";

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
  test("a key hint uses its own seat's device", () => {
    const scopes: UiNode[] = [];
    const labels = new Map<string, string>();
    const t = setup(
      () =>
        Column(
          {},
          [0, 1].map((slot) => (scopes[slot] = Box({}, KeyHint({ action: `confirm${slot}` })))),
        ),
      {},
      {
        resolveKey(action, device, channel) {
          const label = `${channel?.playerSlot}:${device}`;
          labels.set(action, label);
          return { label };
        },
      },
    );
    t.ui.multiFocus.register({ playerSlot: 0, scope: scopes[0]!, navigation: WASD_KEYS });
    t.ui.multiFocus.register({
      playerSlot: 1,
      scope: scopes[1]!,
      navigation: ARROW_KEYS,
    });
    t.platform.input.setGamepads([pad(1, 13)]);
    t.frames();
    expect(labels.get("confirm0")).toBe("0:keyboard");
    expect(labels.get("confirm1")).toBe("1:gamepad");
  });

  test("preserves TextInput isolation in multi-focus channels and single-player ui.focus compatibility", () => {
    const open = signal(false);
    const p1Text = signal("");
    let modalPressed = 0;
    let p1Field!: UiNode;
    let p2Btn1!: UiNode;
    let p2Btn2!: UiNode;
    let p1Scope!: UiNode;
    let p2Scope!: UiNode;

    const t = setup(() => [
      Row({}, [
        (p1Scope = FocusScope({}, () => (p1Field = TextInput({ value: p1Text, autoFocus: true })))),
        (p2Scope = FocusScope({}, () => [
          (p2Btn1 = Button({ autoFocus: true, onPress() {} }, "P2-1")),
          (p2Btn2 = Button({ onPress() {} }, "P2-2")),
        ])),
      ]),
      Modal({ open, onClose: () => open.set(false) }, () =>
        Button({ autoFocus: true, onPress: () => modalPressed++ }, "GlobalOK"),
      ),
    ]);

    const manager = new MultiFocusManager(t.ui);
    const ch0 = manager.register({ playerSlot: 0, scope: p1Scope, navigation: WASD_KEYS });
    const ch1 = manager.register({ playerSlot: 1, scope: p2Scope, navigation: ARROW_KEYS });
    t.frames();

    expect(ch0.focus.focused).toBe(p1Field);
    expect(ch1.focus.focused).toBe(p2Btn1);

    // P2 arrow key navigates P2 while P1 keeps TextInput focus; typing opens P1's TextInput only.
    t.key("ArrowDown");
    expect(ch1.focus.focused).toBe(p2Btn2);
    t.key("KeyH", "h");
    expect(t.platform.textInput.current).toBeDefined();
    t.platform.textInput.emit({ type: "value", value: "h" });
    expect(p1Text()).toBe("h");
    t.platform.textInput.emit({ type: "close", value: "h" });
    t.frames(2);
    expect(ch1.focus.focused).toBe(p2Btn2);

    // Opening a global single-player Modal takes keyboard/focus cleanly via ui.focus.
    open.set(true);
    t.frames(2);
    expect(t.ui.focus.active).toBe(true);
    t.key("Enter");
    expect(modalPressed).toBe(1);
    expect(ch1.focus.focused).toBe(p2Btn2);

    // Closing the modal restores multi-focus channel input.
    open.set(false);
    t.frames(2);
    t.key("ArrowUp");
    expect(ch1.focus.focused).toBe(p2Btn1);
  });
});
