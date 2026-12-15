import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  button,
  defineActions,
  fixedJoystick,
  inputPlugin,
  LiveInput,
  vector,
  virtualButton,
} from "@takten/input";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import {
  Box,
  signal,
  Show,
  UiApi,
  uiPlugin,
  type UiNode,
  inspect,
  type InspectedNode,
} from "@takten/ui";
import { TouchControls, TouchEditor } from "./index";

const attack = virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -60, y: -60 } });
const stick = fixedJoystick({ anchor: { x: 0, y: 1 }, offset: { x: 100, y: -100 } });

function setup() {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  // Twice as large, so that canvas pixels and UI units differ.
  const plugin = uiPlugin({ platform, scale: 2 });
  const actions = defineActions({
    attack: button({ touch: attack }),
    move: vector({ joystick: stick }),
  });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(plugin)
      .use(inputPlugin(actions, plugin.input)),
  );
  const ui = app.get(UiApi);
  const live = app.get(LiveInput);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(17);
      app.frame(1 / 60);
    }
  };
  const finger = (type: "down" | "move" | "up", x: number, y: number, id = 7) =>
    platform.input.emit({
      type: `pointer${type}`,
      id,
      pointerType: "touch",
      x,
      y,
      buttons: type === "up" ? 0 : 1,
    });
  return { ui, live, frames, finger };
}

test("the controls are drawn where the input tests touches, and leave those to it", () => {
  const t = setup();
  const faces: Record<string, UiNode> = {};
  t.ui.mount(
    () =>
      TouchControls({
        input: t.live,
        button: (s) => (faces["attack"] = Box({ grow: 1, label: s().action })),
        stick: () => (faces["move"] = Box({ grow: 1 })),
      }),
    { safeArea: false },
  );
  t.frames(30);
  t.live.bindings().setTouchLayout("attack", { scale: 1.5 });
  t.live.bindings().setTouchLayout("move", { scale: 2, opacity: 0.3 });
  t.frames(30);
  for (const [name, s] of [
    ["attack", t.live.virtualButton(attack)],
    ["move", { ...t.live.joystick(stick).base, width: 224, height: 224 }],
  ] as const) {
    const r = t.ui.rectOf(faces[name] as UiNode);
    expect([r.x, r.y, r.width, r.height].map((v) => v * 2)).toEqual([
      s.x - s.width / 2,
      s.y - s.height / 2,
      s.width,
      s.height,
    ]);
  }
  expect(faces["move"]?.parent?.paint.opacity).toBe(0.3);
  t.finger("down", 740, 340);
  expect(t.live.virtualButton(attack).pressed).toBe(true);
});

test("in the editor a player drags a control and changes its size, and the game gets none of it", () => {
  const t = setup();
  const open = signal(true);
  t.ui.mount(
    () => Show(open, () => TouchEditor({ input: t.live, onDone: () => open.set(false) })),
    { safeArea: false },
  );
  t.frames(30);
  const { x, y } = t.live.virtualButton(attack);
  // Not by its middle: it must not jump under the finger.
  t.finger("down", x + 10, y - 5);
  t.finger("move", x - 190, y - 105);
  // A second finger beside it changes nothing.
  t.frames();
  t.finger("down", x - 170, y - 105, 8);
  t.finger("move", x - 160, y - 105, 8);
  t.finger("up", x - 160, y - 105, 8);
  expect(t.live.virtualButton(attack)).toMatchObject({ x: x - 200, y: y - 100, pressed: false });
  t.finger("up", x - 190, y - 105);
  t.frames();

  const find = (n: InspectedNode, role: string): InspectedNode[] => [
    ...(n.role === role ? [n] : []),
    ...n.children.flatMap((c) => find(c, role)),
  ];
  const [size] = find(inspect(t.ui.root), "slider") as [InspectedNode];
  const r = size.rect;
  t.finger("down", (r.x + r.width) * 2 - 2, (r.y + r.height / 2) * 2);
  t.finger("up", (r.x + r.width) * 2 - 2, (r.y + r.height / 2) * 2);
  expect(t.live.virtualButton(attack).width).toBe(144);
  expect(t.live.bindings().save().touch).toEqual({
    attack: { scale: 2, offset: { x: -260, y: -160 } },
  });
});
