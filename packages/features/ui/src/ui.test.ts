import { describe, expect, test } from "bun:test";
import { defineBinaryResource, u32 } from "@takten/ecs";
import { assetsPlugin, type AssetPath } from "@takten/assets";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  button,
  captureBinding,
  defineActions,
  inputPlugin,
  LiveInput,
  readInput,
} from "@takten/input";
import { affine3D } from "@takten/math";
import type { GamepadSnapshot, Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { createCanvasTexture, headlessRender, Render, view3D, viewAt } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Box,
  clampCornerRadii,
  Column,
  contrast,
  createContext,
  createTheme,
  darkTheme,
  DragArea,
  Draggable,
  DropTarget,
  FocusScope,
  Follow,
  For,
  Image,
  inspect,
  nodeAt,
  onCleanup,
  Overlay,
  pollStore,
  lightTheme,
  Provide,
  resolveClipMode,
  Row,
  Scroll,
  setConcealed,
  Show,
  signal,
  Stack,
  Text,
  textLayoutOf,
  UiApi,
  uiKey,
  uiPlugin,
  useUi,
  useContext,
  VirtualList,
  type ScrollNode,
  type Ui,
  type UiChild,
  type UiNode,
  type UiPluginOptions,
} from "./index";
import { attachNodeShortcuts } from "./compose";
import { screenScale, toLocal } from "./geometry";
import { createHotUiRegistry } from "./hmr";

const actions = defineActions({
  jump: button({ keys: ["Space", uiKey("jump")], gamepadButtons: [0] }),
  right: button({ keys: ["KeyD", "ArrowRight", uiKey("right")], gamepadButtons: [15] }),
  fire: button({ pointerButtons: ["primary"] }),
});
const Player = defineBinaryResource("Player", { jumps: u32(0), shots: u32(0), walked: u32(0) });
const player: Plugin = {
  name: "player",
  requires: ["input"],
  build(b) {
    b.resource(Player).system("update", "player", (app) => {
      const input = readInput(app, actions);
      const state = app.world.resource(Player);
      return () => {
        if (input.justPressed("jump")) state.jumps++;
        if (input.justPressed("fire")) state.shots++;
        if (input.pressed("right")) state.walked++;
      };
    });
  },
};

const STEP = 1 / 60;

function setup(
  view?: () => UiChild,
  viewport: Partial<Viewport> = {},
  options: Omit<UiPluginOptions, "platform"> = {},
) {
  const platform = headlessForTests({ viewport: { width: 800, height: 600, ...viewport } });
  const plugin = uiPlugin({ platform, ...options });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(plugin)
      .use(inputPlugin(actions, plugin.input))
      .use(player),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP + 1e-9);
    }
  };
  if (view) ui.mount(view);
  frames();
  const pointer = (type: "down" | "move" | "up", x: number, y: number, id = 1) =>
    platform.input.emit({
      type: `pointer${type}`,
      id,
      pointerType: "mouse",
      x,
      y,
      buttons: type === "up" ? 0 : 1,
    });
  const hover = (x: number, y: number) =>
    platform.input.emit({ type: "pointermove", pointerType: "mouse", id: 1, buttons: 0, x, y });
  const click = (node: UiNode) => {
    const r = ui.rectOf(node);
    pointer("down", r.x + r.width / 2, r.y + r.height / 2);
    pointer("up", r.x + r.width / 2, r.y + r.height / 2);
  };
  const key = (code: string, keyName?: string) => {
    platform.input.emit({
      type: "keydown",
      code,
      ...(keyName !== undefined && { key: keyName }),
    });
    platform.input.emit({ type: "keyup", code });
  };
  return {
    platform,
    app,
    ui,
    input: plugin.input,
    frames,
    pointer,
    hover,
    click,
    key,
    player: app.world.resource(Player),
  };
}

const pad = (...pressed: number[]): GamepadSnapshot => ({
  index: 0,
  axes: [0, 0, 0, 0],
  buttons: Array.from({ length: 17 }, (_, i) => ({
    pressed: pressed.includes(i),
    value: Number(pressed.includes(i)),
  })),
});

test.each(["mouse", "touch"] as const)(
  "%s releases use the final position without a move",
  (pointerType) => {
    const events: string[] = [];
    const { platform } = setup(() =>
      Box({
        width: 100,
        height: 60,
        onPressEnd: () => events.push("end"),
        onPress: () => events.push("activate"),
      }),
    );
    const point = { id: 1, pointerType, y: 20 };
    for (const x of [350, 101]) {
      platform.input.emit({ ...point, x: 20, type: "pointerdown", buttons: 1 });
      platform.input.emit({ ...point, x, type: "pointerup", buttons: 0 });
    }
    expect(events).toEqual(["end", "end", "activate"]);
  },
);

test("a steering touch and a modal press cancel once across hide, rotation and device switches", () => {
  const t = setup();
  const events: string[] = [];
  t.ui.mount(() => [
    Box({
      width: 100,
      height: 60,
      onPressStart: () => t.ui.input.press("right"),
      onPressEnd: () => t.ui.input.release("right"),
    }),
    FocusScope({}, () =>
      Box({
        width: 100,
        height: 60,
        autoFocus: true,
        focusId: "resume",
        onPressStart: () => events.push("down"),
        onPressEnd: () => events.push("end"),
        onPress: () => events.push("activate"),
      }),
    ),
  ]);
  t.frames();
  const touch = (id: number, type: "pointerdown" | "pointerup", y: number) =>
    t.platform.input.emit({
      type,
      id,
      x: 20,
      y,
      pointerType: "touch",
      buttons: type === "pointerup" ? 0 : 1,
    });
  touch(1, "pointerdown", 20);
  touch(2, "pointerdown", 80);
  t.frames();
  expect(t.player.walked).toBe(1);
  expect(events).toEqual(["down"]);
  t.platform.hide();
  t.platform.setViewport({ width: 600, height: 800, devicePixelRatio: 3 });
  t.platform.show();
  touch(2, "pointerup", 80);
  touch(1, "pointerup", 20);
  t.platform.input.setGamepads([pad()]);
  t.frames(2);
  expect(events).toEqual(["down", "end"]);
  expect(t.player.walked).toBe(1);
  expect(t.player.shots).toBe(0);
  t.key("Enter");
  t.frames();
  expect(events.filter((event) => event === "activate")).toHaveLength(1);
  expect(t.player.jumps).toBe(0);
  expect(t.ui.inputDevice.peek()).toBe("keyboard");
});

test.each(["onPointerDown", "onPressStart"] as const)(
  "inspection reports the clipped and obstructed target of a %s control",
  (event) => {
    let drag!: UiNode;
    let presses = 0;
    const t = setup(undefined, { occluded: [{ x: 85, y: 4, width: 30, height: 32 }] });
    t.ui.mount(
      () =>
        Box(
          { width: 80, height: 50, overflow: "hidden" },
          (drag = Box({
            position: "absolute",
            left: 60,
            width: 50,
            height: 40,
            [event]: () => presses++,
          })),
        ),
      { safeArea: false },
    );
    t.frames();
    t.pointer("down", 70, 12);
    t.pointer("up", 70, 12);
    expect(presses).toBe(1);
    expect(inspect(drag).issues).toEqual(["host-overlap", "clipped-target"]);
  },
);

test("inspection locates overflowing text and a clipped action inside a real control", () => {
  const t = setup();
  let action!: UiNode;
  let label!: UiNode;
  t.ui.mount(() =>
    Box(
      { width: 80, height: 50, overflow: "hidden" },
      (action = Box(
        {
          position: "absolute",
          left: 60,
          width: 50,
          height: 40,
          focusId: "equip",
          onPress: () => {},
        },
        (label = Text("装备武器并替换现有装备", {
          width: 30,
          height: 12,
          textWrap: "none",
          sourceId: "equip-label",
        })),
      )),
    ),
  );
  t.frames();
  expect(inspect(action)).toMatchObject({ focusId: "equip", issues: ["clipped-target"] });
  expect(inspect(label)).toMatchObject({ sourceId: "equip-label", issues: ["text-overflow"] });
});

describe("view disposal", () => {
  test.each([
    ["mouse", "unmount"],
    ["touch", "replace"],
  ] as const)("%s long press stops when onPressEnd calls %s", (pointerType, action) => {
    const { ui, frames, platform } = setup();
    const registry = createHotUiRegistry();
    const events: string[] = [];
    const view = () =>
      Box({
        width: 100,
        height: 60,
        onPressStart: () => events.push("start"),
        onPressEnd() {
          if (action === "unmount") dispose();
          else registry.hotSwap("panel", () => Text("Replacement"));
          events.push("retired");
        },
        onLongPress: () => events.push("long"),
        onPress: () => events.push("tap"),
      });
    const dispose =
      action === "unmount" ? ui.mount(view, { exit: false }) : registry.mountHot(ui, "panel", view);
    frames();
    const point = { pointerType, id: 1, x: 20, y: 20 };
    platform.input.emit({ ...point, type: "pointerdown", buttons: 1 });
    frames(35);
    platform.input.emit({ ...point, type: "pointerup", buttons: 0 });
    expect(events).toEqual(["start", "retired"]);
    dispose();
  });

  test("capture stops notifying the press path if onPressEnd unmounts it", () => {
    const { ui, frames, pointer } = setup();
    const events: string[] = [];
    const dispose = ui.mount(
      () =>
        Box(
          { onPointerMove: (event) => event.capture() },
          Box({
            width: 100,
            height: 60,
            onPress: () => events.push("tap"),
            onPressEnd() {
              dispose();
              events.push("retired");
            },
            onPointerCancel: () => events.push("cancel"),
          }),
        ),
      { exit: false },
    );
    frames();
    pointer("down", 20, 20);
    pointer("move", 40, 20);
    pointer("up", 40, 20);
    expect(events).toEqual(["retired"]);
  });

  test.each(["pointer", "keyboard"] as const)(
    "%s press stops when canPress unmounts the button",
    (source) => {
      const { ui, frames, click, key } = setup();
      let button!: UiNode;
      const events: string[] = [];
      const dispose = ui.mount(
        () =>
          (button = Box({
            width: 100,
            height: 60,
            focusable: true,
            canPress() {
              events.push("guard");
              dispose();
              return true;
            },
            onPressStart: () => events.push("start"),
            onPress: () => events.push("tap"),
          })),
        { exit: false },
      );
      frames();
      ui.focus.set(button);
      if (source === "pointer") click(button);
      else key("Enter");
      expect(events).toEqual(["guard"]);
      expect(button.pressed).toBe(false);
      expect(ui.focus.focused).toBeUndefined();
    },
  );

  test("clearing mouse hover on touch can retire the target before the press starts", () => {
    const { ui, frames, platform } = setup();
    const events: string[] = [];
    const dispose = ui.mount(
      () =>
        Box({
          width: 100,
          height: 60,
          onHoverChange(hover) {
            if (!hover) {
              dispose();
              events.push("retired");
            }
          },
          onPressStart: () => events.push("start"),
        }),
      { exit: false },
    );
    frames();
    const mouse = { pointerType: "mouse", id: 1, x: 20, y: 20 } as const;
    const touch = { pointerType: "touch", id: 2, x: 20, y: 20 } as const;
    platform.input.emit({ ...mouse, type: "pointermove", buttons: 0 });
    platform.input.emit({ ...touch, type: "pointerdown", buttons: 1 });
    platform.input.emit({ ...touch, type: "pointerup", buttons: 0 });
    frames();
    expect(events).toEqual(["retired"]);
  });

  test.each(["same", "other"] as const)(
    "ending a keyboard hold during a focus move to the %s view",
    (destination) => {
      const { ui, frames, platform } = setup();
      let first!: UiNode;
      let second!: UiNode;
      const next = () => (second = Box({ focusable: true }));
      const dispose = ui.mount(
        () => [
          (first = Box({ focusable: true, onPressEnd: () => dispose() })),
          destination === "same" ? next() : null,
        ],
        { exit: false },
      );
      if (destination === "other") ui.mount(next);
      frames();
      ui.focus.set(first);
      platform.input.emit({ type: "keydown", code: "Enter" });
      expect(first.pressed).toBe(true);
      ui.focus.set(second);
      expect(second.focused).toBe(destination === "other");
      expect(ui.focus.focused).toBe(destination === "other" ? second : undefined);
      platform.input.emit({ type: "keyup", code: "Enter" });
    },
  );

  test("immediate unmount releases a held press, focus and motion without advancing time", async () => {
    const { ui, frames, pointer } = setup();
    let button!: UiNode;
    let presses = 0;
    const dispose = ui.mount(
      () => (button = Box({ width: 100, height: 60, onPress: () => presses++, exit: { x: 100 } })),
      { exit: false },
    );
    frames();
    ui.focus.set(button);
    pointer("down", 30, 30);
    frames();
    expect(ui.hitTest(30, 30)).toBe(button);
    expect(button.pressed).toBe(true);
    expect(ui.focus.focused).toBe(button);
    const movement = button.animate({ x: 200 }, { duration: 1, ease: "linear" });
    movement.pause();
    ui.timeScale.set(0);
    dispose();
    expect(ui.root.children[0]!.painted).toHaveLength(0);
    expect(ui.hitTest(30, 30)).toBeUndefined();
    expect(button.pressed).toBe(false);
    expect(ui.focus.focused).toBeUndefined();
    expect(ui.motionPool.activeCount).toBe(0);
    expect(await movement.finished).toBe(false);
    let replacement!: UiNode;
    ui.mount(() => (replacement = Box({ width: 100, height: 60, onPress: () => presses++ })));
    frames(2);
    expect(replacement.hovered).toBe(true);
    pointer("up", 30, 30);
    frames();
    expect(presses).toBe(0);
  });

  test("disposing inside pointer-up prevents activation and leaves an independent inner mount live", () => {
    const { ui, frames, click } = setup();
    let inner!: UiNode;
    let outer!: UiNode;
    const presses: string[] = [];
    const dispose = ui.mount(
      () => {
        ui.mount(
          () => (inner = Box({ width: 50, height: 50, onPress: () => presses.push("inner") })),
        );
        return (outer = Box({
          width: 50,
          height: 50,
          onPointerUp: () => dispose(),
          onPress: () => presses.push("outer"),
        }));
      },
      { exit: false },
    );
    frames();
    click(outer);
    frames();
    expect(ui.hitTest(25, 25)).toBe(inner);
    click(inner);
    frames();
    expect(presses).toEqual(["inner"]);
  });

  test("disposal stops nested exits and both closing and open overlays, only for their view", () => {
    const { ui, frames, click } = setup();
    const open = signal(true);
    const showPanel = signal(true);
    const exit = { opacity: 0, transition: { duration: 2 } };
    let host!: UiNode;
    let panel!: UiNode;
    let sibling!: UiNode;
    let presses = 0;
    ui.mount(() =>
      Overlay(true, () => (sibling = Box({ width: 50, height: 50, onPress: () => presses++ }))),
    );
    const fade = ui.mount(() => Box({ exit: false }));
    const panelView = () =>
      (panel = Box(
        { exit },
        Show(open, () => Box({ exit })),
      ));
    const dispose = ui.mount(
      () => [
        (host = Box({}, Show(showPanel, panelView))),
        Overlay(open, () => Box({ exit })),
        Overlay(true, () => Box({ exit })),
      ],
      { exit: false },
    );
    frames(30);
    const content = ui.root.children[0]!;
    const overlays = ui.overlays.parent;
    fade();
    open.set(false);
    frames(2);
    expect(panel.children).toHaveLength(0);
    expect(panel.painted).toHaveLength(1);
    expect(overlays.children).toHaveLength(2);
    expect(overlays.painted).toHaveLength(3);
    expect(content.painted).toHaveLength(3);
    const fading = content.painted[1]!;
    expect(fading.paint.opacity).toBeGreaterThan(0);
    expect(fading.paint.opacity).toBeLessThan(1);
    showPanel.set(false);
    expect(host.children).toHaveLength(0);
    expect(host.painted).toHaveLength(1);

    ui.timeScale.set(0);
    dispose();
    expect(host.painted).toHaveLength(0);
    expect(panel.painted).toHaveLength(0);
    expect(overlays.painted).toEqual([sibling]);
    expect(content.painted).toHaveLength(2);
    expect(content.painted[1]).toBe(fading);
    expect(ui.motionPool.activeCount).toBe(1);
    click(sibling);
    frames();
    expect(presses).toBe(1);
    ui.timeScale.set(1);
    frames(30);
    expect(content.painted).toHaveLength(1);
    expect(ui.motionPool.activeCount).toBe(0);
  });
});

describe("simulation", () => {
  test("a pad shortcut closes its scope without sending the held button to the game", () => {
    const open = signal(true);
    let accepts = 0;
    const t = setup(() =>
      Show(open, () =>
        FocusScope({}, () => {
          useUi().focus.bindShortcuts({
            accept: {
              gamepadButtons: [0],
              onPress: () => {
                accepts++;
                open.set(false);
              },
            },
          });
          return null;
        }),
      ),
    );
    t.platform.input.setGamepads([pad(0)]);
    t.frames(2);
    expect(accepts).toBe(1);
    expect(t.player.jumps).toBe(0);
    t.platform.input.setGamepads([pad()]);
    t.frames();
    t.platform.input.setGamepads([pad(0)]);
    t.frames();
    expect(t.player.jumps).toBe(1);
  });
});

test("an interface given a screen of its own is laid out for that screen, and for the canvas again without it", () => {
  let bar!: UiNode;
  const { ui, frames, platform } = setup(
    () => (bar = Box({ style: { width: "100%", height: "100%" } })),
    { width: 1000, height: 800 },
    { scale: (view) => view.height / 720 },
  );
  const screen = { ...platform.getViewport(), width: 1280, height: 720 };

  ui.setScreen(screen);
  frames();
  expect(ui.viewport.peek().scale).toBe(1);
  expect(ui.rectOf(bar)).toMatchObject({ width: 1280, height: 720 });

  ui.setScreen(undefined);
  frames();
  expect(ui.viewport.peek().scale).toBeCloseTo(800 / 720, 9);
  // In UI units: the 1000px canvas divided by its scale.
  expect(ui.rectOf(bar).width).toBeCloseTo((1000 * 720) / 800, 6);
});

describe("tree", () => {
  test("reusing a mounted node in a reactive factory identifies the node and explains how to fix it", () => {
    const rebuild = signal(false);
    let row!: UiNode;
    setup(() => {
      row = Row({});
      return Box({}, () => (rebuild() ? Stack({}, row) : Column({}, row)));
    });
    expect(() => rebuild.set(true)).toThrow(
      new RegExp(
        `Row ${row.id} is already in Column \\d+ and cannot be attached to Stack \\d+\\. Create nodes inside the reactive factory that places them\\.`,
      ),
    );
  });

  test("reordering a keyed list keeps its nodes, their state and their order on screen", () => {
    const items = signal([1, 2, 3, 4]);
    const nodes = new Map<number, UiNode>();
    const built: number[] = [];
    const row = (item: () => number) => {
      built.push(item());
      const local = signal(0);
      const node = Box(
        { height: 10, onPress: () => local.set(item()) },
        () => `${item()}:${local()}`,
      );
      nodes.set(item(), node);
      return node;
    };
    const t = setup(() => Column({}, For(items, row)));
    const two = nodes.get(2) as UiNode;
    t.click(two);
    items.set([4, 2, 5, 1]);
    t.frames();
    expect(built).toEqual([1, 2, 3, 4, 5]);
    expect(nodes.get(2)).toBe(two);
    expect(two.children[0]?.text?.value).toBe("2:2");
    expect([4, 2, 5, 1].map((i) => nodes.get(i)?.box.y)).toEqual([0, 10, 20, 30]);
  });

  test("a list with a duplicate key is rejected whole: no row is made, moved or left behind", () => {
    type Item = { readonly id: string; readonly v: number };
    const [a, b] = [
      { id: "a", v: 1 },
      { id: "b", v: 1 },
    ];
    const items = signal<readonly Item[]>([a, b]);
    const built: string[] = [];
    const alive = new Set<string>();
    const held: Record<string, () => Item> = {};
    const indices: Record<string, number> = {};
    let list!: UiNode;
    const t = setup(() => {
      list = Column(
        {},
        For(
          items,
          (item, index) => {
            const { id } = item();
            built.push(id);
            alive.add(id);
            held[id] = item;
            onCleanup(() => alive.delete(id));
            return Text(() => {
              indices[id] = index();
              return `${id}${item().v}`;
            });
          },
          { by: (i) => i.id },
        ),
      );
      return list;
    });
    const drawn = () => list.children.map((c) => c.text?.value);

    const rejected = [
      { id: "c", v: 1 },
      { id: "b", v: 2 },
      { id: "a", v: 2 },
      { id: "a", v: 3 },
    ];
    expect(() => items.set(rejected)).toThrow(/key a$/);
    t.frames();
    expect(built).toEqual(["a", "b"]);
    expect([...alive]).toEqual(["a", "b"]);
    expect(held.a?.()).toBe(a);
    expect(held.b?.()).toBe(b);
    expect(indices).toEqual({ a: 0, b: 1 });
    expect(drawn()).toEqual(["a1", "b1"]);

    items.set([]);
    t.frames(60);
    expect([...alive]).toEqual([]);
  });

  test("a duplicate key is named even when another key is NaN", () => {
    const items = signal<readonly { id: number | string }[]>([]);
    setup(() =>
      Column(
        {},
        For(items, () => Box({}), { by: (i) => i.id }),
      ),
    );
    expect(() => items.set([{ id: Number.NaN }, { id: "a" }, { id: "a" }])).toThrow(/key a$/);
  });

  test("a list holding one item twice without a key asks for one", () => {
    const one = { id: 1 };
    const items = signal<readonly { id: number }[]>([one]);
    setup(() =>
      Column(
        {},
        For(items, () => Box({})),
      ),
    );
    expect(() => items.set([one, one])).toThrow(/pass "by"/);
  });

  test("reordering wakes only the rows that changed, once, with their final item and place", () => {
    type Item = { readonly id: string; readonly v: number };
    const b = { id: "b", v: 1 };
    const items = signal<readonly Item[]>([{ id: "a", v: 1 }, b, { id: "c", v: 1 }]);
    const seen: string[] = [];
    const nodes = new Map<string, UiNode>();
    setup(() =>
      Column(
        {},
        For(
          items,
          (item, index) => {
            const node = Text(() => {
              seen.push(`${item().id}${item().v}@${index()}`);
              return item().id;
            });
            nodes.set(item().id, node);
            return node;
          },
          { by: (i) => i.id },
        ),
      ),
    );
    const before = new Map(nodes);
    seen.length = 0;
    items.set([{ id: "c", v: 2 }, b, { id: "a", v: 2 }]);
    expect(seen.sort()).toEqual(["a2@2", "c2@0"]);
    expect([...nodes]).toEqual([...before]);
  });

  test("a polled inventory wakes only the changed count and moves swapped rows without making them again", () => {
    const world = {
      slots: [
        { id: "sword", count: 1 },
        { id: "potion", count: 3 },
        { id: "arrow", count: 20 },
      ],
    };
    const built: string[] = [];
    const counted: string[] = [];
    const nodes = new Map<string, UiNode>();
    let list!: UiNode;
    const t = setup(() => {
      const bag = pollStore(() => world, { key: "id" });
      list = Column(
        {},
        For(
          () => bag.slots,
          (slot) => {
            const { id } = slot();
            built.push(id);
            const node = Text(() => {
              counted.push(id);
              return `${id} ${slot().count}`;
            });
            nodes.set(id, node);
            return node;
          },
          { by: (s) => s.id },
        ),
      );
      return list;
    });
    built.length = 0;
    counted.length = 0;
    const before = new Map(nodes);

    world.slots = [
      { id: "sword", count: 1 },
      { id: "arrow", count: 19 },
      { id: "potion", count: 3 },
    ];
    t.frames();
    expect(built).toEqual([]);
    expect(counted).toEqual(["arrow"]);
    expect(list.children.map((c) => c.text?.value)).toEqual(["sword 1", "arrow 19", "potion 3"]);
    expect(list.children).toEqual(["sword", "arrow", "potion"].map((id) => before.get(id)!));
    expect(list.children.every((c, i) => c === before.get(["sword", "arrow", "potion"][i]!))).toBe(
      true,
    );

    counted.length = 0;
    t.frames(3);
    expect(counted).toEqual([]);
  });

  test("what disappears animates out, takes no input meanwhile, and is then gone", () => {
    const open = signal(false);
    let presses = 0;
    let node!: UiNode;
    let holder!: UiNode;
    const t = setup(() => {
      const content = () => (node = Box({ height: 50, onPress: () => presses++ }));
      holder = Column({ width: 100, height: 100 }, Show(open, content));
      return holder;
    });
    open.set(true);
    t.frames(3);
    const { paint } = node;
    expect(paint.opacity).toBeGreaterThan(0);
    expect(paint.opacity).toBeLessThan(1);
    t.frames(30);
    expect(paint.opacity).toBe(1);
    t.click(node);
    open.set(false);
    t.frames(3);
    expect(holder.painted).toEqual([node]);
    expect(paint.opacity).toBeLessThan(1);
    t.pointer("down", 50, 25);
    t.pointer("up", 50, 25);
    expect(presses).toBe(1);
    t.frames(30);
    expect(holder.painted).toEqual([]);
  });

  test("disabling a button cancels a long press already in progress", () => {
    const disabled = signal(false);
    let holds = 0;
    const t = setup(() => Box({ width: 100, height: 100, disabled, onLongPress: () => holds++ }));
    t.pointer("down", 50, 50);
    disabled.set(true);
    disabled.set(false);
    t.frames(35);
    t.pointer("up", 50, 50);
    expect(holds).toBe(0);

    t.pointer("down", 50, 50);
    t.frames(35);
    expect(holds).toBe(1);
  });

  test("content that is not shown does not exist, and a provided value stays inside its content", () => {
    const Size = createContext<string>("Size", "outside");
    const open = signal(false);
    const made: string[] = [];
    const part = (name: string) => {
      made.push(`${name} ${useContext(Size)}`);
      return Box({});
    };
    setup(() => [
      Provide(Size, "inside", () => [part("a"), Show(open, () => part("b"))]),
      part("c"),
    ]);
    expect(made).toEqual(["a inside", "c outside"]);
    open.set(true);
    expect(made).toEqual(["a inside", "c outside", "b inside"]);
  });

  test("a node made beforehand can be taken out and put back while it disappears", () => {
    const open = signal(true);
    let panel!: UiNode;
    let holder!: UiNode;
    let presses = 0;
    const t = setup(() => {
      panel = Box({ height: 50, onPress: () => presses++ }, "Panel");
      holder = Column({ width: 100, height: 100, color: "danger" }, () => open() && panel);
      return holder;
    });
    open.set(false);
    t.frames(4);
    const { opacity } = panel.paint;
    expect(opacity).toBeLessThan(1);
    t.click(panel);
    expect(presses).toBe(0);
    open.set(true);
    t.frames(1);
    expect(holder.painted).toEqual([panel]);
    expect(panel.paint.opacity).toBeGreaterThan(opacity);
    open.set(false);
    t.frames(60);
    expect(holder.painted).toEqual([]);
    open.set(true);
    t.frames(60);
    expect(holder.painted).toEqual([panel]);
    expect(panel.paint.opacity).toBe(1);
  });

  test("a long virtual list only builds the rows in view", () => {
    const items = Array.from({ length: 10_000 }, (_, i) => i);
    let built = 0;
    let list!: UiNode;
    const t = setup(() => {
      list = VirtualList({ height: 200, each: items, itemHeight: 20 }, (item) => {
        built++;
        return Text(() => `Row ${item()}`);
      });
      return list;
    });
    t.frames(2);
    expect(built).toBeLessThan(40);
    expect(t.ui.scrollAt(10, 100, 0, 100_000)).toBe(true);
    t.frames(60);
    const texts = JSON.stringify(inspect(list));
    expect(texts).toContain("Row 5000");
    expect(texts).not.toContain('"Row 0"');
  });

  test("a change only lays out what it affects", () => {
    const label = signal("a");
    const t = setup(() =>
      Row({ align: "start" }, [
        Box({ width: 100, height: 40 }, Text(label)),
        Column(
          { grow: 1 },
          Array.from({ length: 200 }, () => Row({}, "Row")),
        ),
      ]),
    );
    t.frames(2);
    expect(t.ui.lastPlacements).toBe(0);
    label.set("b");
    t.frames();
    expect(t.ui.lastPlacements).toBeGreaterThan(0);
    expect(t.ui.lastPlacements).toBeLessThan(15);
  });
});

describe("focus", () => {
  test.each(["blur", "empty snapshot"] as const)("%s cancels a queued focus request", (action) => {
    const t = setup();
    const unfocused = t.ui.snapshot();
    let presses = 0;
    t.ui.mount(() =>
      Follow(
        { space: "screen", at: { x: 250, y: 120 } },
        Box({ ref: (node) => t.ui.focus.set(node), onPress: () => presses++ }),
      ),
    );
    if (action === "blur") t.ui.focus.blur();
    else t.ui.restore(unfocused);
    t.frames();
    t.key("Enter");
    expect(presses).toBe(0);
    expect(t.ui.focus.focused?.id).toBeUndefined();
  });

  test.each(["before", "after"] as const)(
    "a removed row cannot reclaim focus when reused %s dismissal",
    (when) => {
      const shown = signal(true);
      const open = signal(false);
      const presses: string[] = [];
      const t = setup(() =>
        FocusScope({}, () => {
          const row = Follow(
            { space: "screen", at: { x: 250, y: 120 }, exit: false },
            Box({
              focusId: "row",
              onPress: () => {
                presses.push("row");
                open.set(true);
              },
            }),
          );
          return [
            Box({ focusId: "keep", onPress: () => presses.push("keep") }),
            () => (shown() ? row : null),
            Show(open, () =>
              FocusScope({}, () => Box({ autoFocus: true, onPress: () => open.set(false) })),
            ),
          ];
        }),
      );
      t.ui.focusById("row");
      t.key("Enter");
      t.frames();
      shown.set(false);
      t.frames();
      if (when === "before") {
        shown.set(true);
        t.frames();
      }
      t.key("Enter");
      t.frames();
      expect(open()).toBe(false);
      if (when === "after") {
        t.ui.focusById("keep");
        shown.set(true);
        t.frames();
      }
      t.key("Enter");
      expect(presses).toEqual(["row", "keep"]);
    },
  );

  test("arrow keys go to the neighbour in that direction, `nav` overrides it", () => {
    const at: string[] = [];
    const cell = (id: string, nav?: { right: string }) =>
      Box({
        focusable: true,
        width: 100,
        height: 40,
        focusId: id,
        ...(nav && { nav }),
        onFocusChange: (on) => on && at.push(id),
      });
    const t = setup(() =>
      Column({ gap: "md", padding: "md" }, [
        Row({ gap: "md" }, [cell("a"), cell("b"), cell("c", { right: "d" })]),
        Row({ gap: "md" }, [cell("d"), cell("e")]),
      ]),
    );
    t.ui.focusById("a");
    t.frames();
    for (const code of ["ArrowRight", "ArrowDown", "ArrowUp", "ArrowRight", "ArrowRight"]) {
      t.key(code);
    }
    expect(at).toEqual(["a", "b", "e", "b", "c", "d"]);
  });
});

test("a button that fades out of a menu cannot be pressed any more", () => {
  const there = signal(true);
  let presses = 0;
  let button!: UiNode;
  const t = setup(() =>
    FocusScope({}, () => {
      button = Box(
        {
          autoFocus: true,
          transition: "normal",
          exit: { opacity: 0 },
          onPress: () => presses++,
        },
        "Once",
      );
      return () => there() && button;
    }),
  );
  t.frames(2);
  t.key("Enter");
  there.set(false);
  t.frames(4);
  expect(button.paint.opacity).toBeGreaterThan(0);
  expect(button.paint.opacity).toBeLessThan(1);
  t.key("Enter");
  t.frames(60);
  t.key("Enter");
  expect(presses).toBe(1);
});

test("a key or gamepad button that is being bound presses nothing in the menu", () => {
  const bound: unknown[] = [];
  let asked = 0;
  let poll = () => {};
  const ask = () => {
    asked++;
    const release = t.ui.holdKeys();
    const capture = captureBinding(t.platform.input, (binding) => {
      bound.push(binding);
      release();
    });
    poll = () => capture.poll();
  };
  const t = setup(() => FocusScope({}, () => Box({ autoFocus: true, onPress: ask })));
  t.ui.onFrame(() => poll());
  t.frames(2);
  t.key("Enter");
  t.frames(2);
  t.key("Enter");
  t.frames(2);
  expect(bound).toEqual(["key:Enter"]);
  expect(asked).toBe(1);
  t.key("Enter");
  t.frames(2);
  t.platform.input.setGamepads([pad(0)]);
  t.frames(3);
  expect(bound).toEqual(["key:Enter", "pad:0"]);
  expect(asked).toBe(2);
});

describe("widgets", () => {
  test("things are dragged with a finger and carried with the gamepad, only onto targets that take them", () => {
    const dropped: string[] = [];
    const nodes: Record<string, UiNode> = {};
    const target = (id: string, accepts: boolean) =>
      (nodes[id] = DropTarget({
        width: 60,
        height: 60,
        focusId: id,
        accepts: () => accepts,
        onDrop: (data) => dropped.push(`${String(data)} on ${id}`),
      }));
    const egg = () =>
      (nodes["egg"] = Draggable({ data: "egg", width: 60, height: 60, focusId: "egg" }));
    const t = setup(() =>
      DragArea(() =>
        FocusScope({}, () =>
          Row({ gap: "md", padding: "md" }, [egg(), target("full", false), target("free", true)]),
        ),
      ),
    );
    const drag = (to: string) => {
      const from = t.ui.rectOf(nodes["egg"] as UiNode);
      const r = t.ui.rectOf(nodes[to] as UiNode);
      t.pointer("down", from.x + 30, from.y + 30);
      t.pointer("move", from.x + 60, from.y + 30);
      t.pointer("move", r.x + 30, r.y + 30);
      t.frames();
      t.pointer("up", r.x + 30, r.y + 30);
      t.frames();
    };
    drag("full");
    expect(dropped).toEqual([]);
    drag("free");
    expect(dropped).toEqual(["egg on free"]);
    t.ui.focusById("egg");
    const press = (button: number) => {
      t.platform.input.setGamepads([pad(button)]);
      t.frames(2);
      t.platform.input.setGamepads([pad()]);
      t.frames(2);
    };
    press(15);
    press(14);
    press(0);
    press(15);
    press(0);
    expect(dropped).toEqual(["egg on free", "egg on free"]);
  });

  test("dragging a scroll view does not press the button under the finger", () => {
    let presses = 0;
    let view!: UiNode;
    const buttons = () =>
      Array.from({ length: 10 }, () => Box({ height: 50, onPress: () => presses++ }));
    const t = setup(() => (view = Scroll({ height: 100, width: 200 }, buttons())));
    const content = () => view.children[0]?.children[0] as UiNode;
    const top = () => t.ui.rectOf(content()).y;
    expect(top()).toBe(0);
    content().paintDirty = false;
    t.pointer("down", 50, 80);
    t.pointer("move", 50, 60);
    t.pointer("move", 50, 20);
    t.frames();
    t.pointer("up", 50, 20);
    t.frames();
    expect(presses).toBe(0);
    expect(top()).toBeLessThan(-30);
    // Or the renderer would leave it where it was.
    expect(content().paintDirty).toBe(true);
    // The first press only stops the list; wait until it stands still.
    t.frames(240);
    t.pointer("down", 50, 50);
    t.pointer("up", 50, 50);
    expect(presses).toBe(1);
  });
});

test("text in both default themes has enough contrast on everything it is put on", () => {
  for (const { colors } of [darkTheme, lightTheme]) {
    for (const back of ["background", "surface", "sunken"] as const) {
      expect(contrast(colors.text, colors[back])).toBeGreaterThan(7);
      expect(contrast(colors.textMuted, colors[back])).toBeGreaterThan(4.5);
      expect(contrast(colors.borderStrong, colors[back])).toBeGreaterThan(3);
      expect(contrast(colors.focus, colors[back])).toBeGreaterThan(3);
    }
    for (const state of ["neutral", "neutralHover", "neutralPressed"] as const) {
      expect(contrast(colors.text, colors[state])).toBeGreaterThan(4.5);
    }
    for (const state of ["accent", "accentHover", "accentPressed"] as const) {
      expect(contrast(colors.onAccent, colors[state])).toBeGreaterThan(4.5);
    }
    for (const state of ["danger", "dangerHover", "dangerPressed"] as const) {
      expect(contrast(colors.onDanger, colors[state])).toBeGreaterThan(4.5);
    }
    expect(contrast(colors.onSuccess, colors.success)).toBeGreaterThan(4.5);
    expect(contrast(colors.onWarning, colors.warning)).toBeGreaterThan(4.5);
  }
});

test("the wheel over a list is the interface's, also at its end, and over the game it is the game's", () => {
  let list!: ScrollNode;
  const t = setup(() => [
    (list = Scroll({ width: 100, height: 100 }, Box({ height: 150, shrink: 0 }))),
    Box({ position: "absolute", left: 200, width: 100, height: 100, hit: "block" }),
  ]);
  const game: string[] = [];
  t.input.onEvent((event) => game.push(event.type));
  const wheel = (x: number, dy: number) =>
    t.platform.input.emit({ type: "wheel", x, y: 50, dx: 0, dy });
  t.frames();
  for (let i = 0; i < 40; i++) wheel(50, 0.75);
  t.frames(60);
  expect(list.scroll.y()).toBe(30);
  wheel(50, 500);
  wheel(50, 500);
  wheel(250, 500);
  expect(game).toEqual([]);
  wheel(500, 10);
  expect(game).toEqual(["wheel"]);
});

describe("menu button of a mini game", () => {
  const menu = { x: 690, y: 8, width: 87, height: 32 };
  const phone = {
    width: 800,
    height: 375,
    safeArea: { top: 0, right: 12, bottom: 0, left: 44 },
    occluded: [menu],
  };
  const covered = (ui: Ui, node: UiNode) => {
    const r = ui.rectOf(node);
    const beside = r.x >= menu.x + menu.width || r.x + r.width <= menu.x;
    return !beside && r.y < menu.y + menu.height && r.y + r.height > menu.y;
  };

  test("a corner button moves aside, and only as long as the menu button is there", () => {
    let corner!: UiNode;
    const other: UiNode[] = [];
    const t = setup(
      () => [
        (corner = Box({ position: "absolute", top: 8, right: 8, onPress() {} }, "Pause")),
        (other[0] = Box({ position: "absolute", top: 8, left: 8, onPress() {} }, "Map")),
      ],
      phone,
    );
    expect(covered(t.ui, corner)).toBe(false);
    const r = t.ui.rectOf(corner);
    expect(r.x + r.width).toBe(800 - 12 - 8);
    expect(t.ui.rectOf(other[0] as UiNode)).toMatchObject({ x: 44 + 8, y: 8 });
    t.platform.setViewport({ occluded: [] });
    t.frames();
    expect(t.ui.rectOf(corner).y).toBe(8);
  });

  test("what belongs together moves together and its neighbours make room", () => {
    let first!: UiNode;
    let last!: UiNode;
    let list!: UiNode;
    const t = setup(
      () =>
        Column({ grow: 1 }, [
          Row({ padding: "sm", gap: "sm", justify: "end" }, [
            (first = Box({ onPress() {} }, "A")),
            (last = Box({ onPress() {} }, "B")),
          ]),
          (list = Box({ grow: 1 })),
        ]),
      phone,
    );
    const a = t.ui.rectOf(first);
    const b = t.ui.rectOf(last);
    expect(covered(t.ui, first) || covered(t.ui, last)).toBe(false);
    expect(a.y).toBe(b.y);
    expect(t.ui.rectOf(list).y).toBeGreaterThanOrEqual(b.y + b.height);
    expect(t.ui.rectOf(list).y + t.ui.rectOf(list).height).toBe(375);
  });

  test("something centred or too tall to go down gets clear as well", () => {
    let panel!: UiNode;
    let side!: UiNode;
    const t = setup(
      () => [
        Stack({ grow: 1, justify: "center", align: "center" }, [
          (panel = Box({ width: 700, height: 310, hit: "block" })),
        ]),
        (side = Box({
          position: "absolute",
          top: 0,
          bottom: 0,
          right: 0,
          width: 60,
          hit: "block",
        })),
      ],
      phone,
    );
    expect(covered(t.ui, panel)).toBe(false);
    expect(covered(t.ui, side)).toBe(false);
    expect(t.ui.rectOf(side).height).toBe(375);
  });

  test("a button that slides in is on its way to the free place from its first frame", () => {
    const shown = signal(false);
    let button!: UiNode;
    const t = setup(
      () =>
        Show(
          shown,
          () =>
            (button = Box(
              {
                position: "absolute",
                top: 8,
                right: 8,
                onPress() {},
                enter: { x: 200 },
                transition: { duration: 0.3, layout: true },
              },
              "Pause",
            )),
        ),
      phone,
    );
    shown.set(true);
    t.frames();
    const start = t.ui.rectOf(button);
    expect(start.x).toBeGreaterThan(800 - 60);
    t.frames(60);
    const rest = t.ui.rectOf(button);
    expect(covered(t.ui, button)).toBe(false);
    expect(start.y).toBe(rest.y);
    // It also stays there when something else changes.
    const label = signal("x");
    t.ui.mount(() => Text(() => label()));
    t.frames();
    label.set("longer");
    t.frames(2);
    expect(t.ui.rectOf(button)).toEqual(rest);
  });
});

describe("concealed subtrees", () => {
  test("a focus request from a ref waits for its enclosing follower", () => {
    const t = setup();
    const events: string[] = [];
    t.ui.mount(() =>
      FocusScope({}, () =>
        Follow(
          { space: "screen", at: undefined },
          Box({
            ref: (node) => t.ui.focus.set(node),
            onFocusChange: (on) => events.push(on ? "focus" : "blur"),
            onPress: () => events.push("press"),
            onLongPress: () => events.push("hold"),
            onNavigate: () => {
              events.push("move");
              return true;
            },
            onBack: () => {
              events.push("back");
              return true;
            },
          }),
        ),
      ),
    );
    t.frames();
    t.key("ArrowRight");
    t.key("Escape");
    t.platform.input.setGamepads([pad(2)]);
    t.frames();
    expect(t.ui.focus.focused?.id).toBeUndefined();
    expect(events).toEqual([]);
  });

  test("an unplaced follower cannot receive focus or confirmation", () => {
    const t = setup();
    const events: string[] = [];
    let available = false;
    t.ui.mount(() =>
      FocusScope({}, () =>
        Follow({ space: "screen", at: () => (available ? { x: 150, y: 80 } : undefined) }, [
          Box({ width: 60, height: 40, onPress: () => events.push("other") }),
          Box({
            autoFocus: true,
            width: 60,
            height: 40,
            onFocusChange: (on) => events.push(on ? "focus" : "blur"),
            onPress: () => events.push("press"),
          }),
        ]),
      ),
    );
    t.key("Enter");
    t.platform.input.setGamepads([pad(0)]);
    t.frames();
    expect(events).toEqual([]);
    available = true;
    t.platform.input.setGamepads([pad(0, 12)]);
    t.frames();
    expect(events).toEqual(["focus"]);
    t.key("Enter");
    expect(events).toEqual(["focus", "press"]);
  });

  test("a valid follower keeps its initial focus and restores it with the world", () => {
    const t = setup();
    const events: string[] = [];
    const action = (focusId: string, autoFocus = false) =>
      Box({
        width: 50,
        height: 30,
        focusId,
        autoFocus,
        onPress: () => events.push(focusId),
      });
    t.ui.mount(() =>
      FocusScope({}, () => [
        action("fallback"),
        Follow(
          { space: "screen", at: () => (t.player.walked === 0 ? { x: 200, y: 100 } : undefined) },
          action("target", true),
        ),
      ]),
    );
    t.key("ArrowRight");
    t.key("Tab");
    expect(t.ui.focus.focused?.id).toBeUndefined();
    t.key("Enter");
    t.frames();
    expect(t.ui.focus.focused?.focusId).toBe("target");
    expect(events).toEqual([]);
    const world = t.app.world.snapshot();
    const snapshot = t.ui.snapshot();
    t.player.walked = 1;
    t.frames();
    t.ui.focusById("fallback");
    t.app.world.restore(world);
    t.ui.restore(snapshot);
    t.key("Enter");
    expect(events).toEqual([]);
    t.frames();
    t.key("Enter");
    expect(events).toEqual(["target"]);
  });

  test("the direction held with a pad press stays in the scope it opened from", () => {
    const open = signal(false);
    const chosen: string[] = [];
    const t = setup(() =>
      FocusScope({}, () => [
        Box({ autoFocus: true, onPress: () => open.set(true) }),
        Show(open, () =>
          FocusScope({}, () => [
            Box({ onPress: () => chosen.push("remove") }),
            Follow(
              { space: "screen", at: { x: 200, y: 100 } },
              Box({ autoFocus: true, onPress: () => chosen.push("keep") }),
            ),
          ]),
        ),
      ]),
    );
    t.platform.input.setGamepads([pad(0, 15)]);
    t.frames();
    t.platform.input.setGamepads([pad()]);
    t.frames();
    t.key("Enter");
    expect(chosen).toEqual(["keep"]);
  });

  test("a follower opened by resting hover is placed before its first click", () => {
    const left = signal(320);
    const inside = signal(false);
    let taps = 0;
    const badge = (x?: number) =>
      Follow({
        space: "screen",
        at: x === undefined ? undefined : { x, y: 240 },
        width: 40,
        height: 20,
        enter: false,
        onPress: () => taps++,
      });
    const t = setup(() => [
      Box({
        position: "absolute",
        top: 60,
        left,
        width: 80,
        height: 40,
        onHoverChange: (over) => {
          if (over) inside.set(true);
        },
      }),
      Show(inside, () => [badge(380), badge()]),
    ]);
    t.hover(120, 80);
    left.set(100);
    t.frames();
    t.pointer("down", 10, 10);
    t.pointer("up", 10, 10);
    expect(taps).toBe(0);
    t.pointer("down", 380, 240);
    t.pointer("up", 380, 240);
    expect(taps).toBe(1);
  });

  test("cancelling a press can close its shared successor during handoff", () => {
    const open = signal(false);
    const card = { sharedId: "item", width: 60, height: 40, exit: false } as const;
    let source!: UiNode;
    let taps = 0;
    const t = setup(() => [
      (source = Box({
        ...card,
        onPressStart: () => open.set(true),
        onPressEnd: () => open.set(false),
        onPress: () => taps++,
      })),
      Show(open, () => Box({ ...card, marginLeft: 300 })),
    ]);
    t.pointer("down", 20, 20);
    t.frames();
    expect(open()).toBe(false);
    expect(t.ui.hitTest(20, 20)?.id).toBe(source.id);
    t.pointer("up", 20, 20);
    expect(taps).toBe(0);
  });

  test("a shared handoff forgets a view disposed during focus loss", () => {
    const { ui, frames } = setup();
    const item = { sharedId: "item", width: 40, height: 32, enter: false, hit: "block" } as const;
    const dispose = ui.mount(
      () =>
        Box({
          ...item,
          focusable: true,
          focusId: "source",
          onFocusChange: (focused) => {
            if (!focused) dispose();
          },
        }),
      { exit: false },
    );
    frames();
    ui.focusById("source");
    let current!: UiNode;
    const place = (x: number) =>
      ui.mount(() =>
        Follow({ space: "screen", at: { x, y: 180 }, enter: false }, (current = Box(item))),
      );
    place(300);
    frames();
    expect(ui.hitTest(300, 180)?.id).toBe(current.id);
    const from = ui.rectOf(current);
    place(500);
    frames();
    expect(ui.rectOf(current)).toEqual(from);
    expect(ui.hitTest(300, 180)?.id).toBe(current.id);
    frames(90);
    expect(ui.hitTest(500, 180)?.id).toBe(current.id);
  });

  test("a child hiding on hover leaves its parent hovered exactly once", () => {
    const events: string[] = [];
    let child!: UiNode;
    const t = setup(() =>
      Box(
        { width: 80, height: 50, onHoverChange: (over) => events.push("parent " + over) },
        (child = Box({
          width: 40,
          height: 30,
          onHoverChange(over) {
            events.push("child " + over);
            if (over) setConcealed(child, true);
          },
        })),
      ),
    );
    t.hover(20, 20);
    t.frames();
    expect(t.ui.pointer.hoveredNode?.id).toBe(child.parent!.id);
    expect(child.parent!.hovered).toBe(true);
    expect(events).toEqual(["child true", "child false", "parent true"]);
  });

  test.each([1, 35])(
    "a lost screen point cancels a press before release after %i frames",
    (frames) => {
      const events: string[] = [];
      let visible = true;
      let button!: UiNode;
      const t = setup(
        () =>
          Follow(
            { space: "screen", at: () => (visible ? { x: 60, y: 80 } : undefined) },
            (button = Box({
              width: 32,
              height: 20,
              onPressStart: () => events.push("start"),
              onPressEnd: () => events.push("end"),
              onPointerUp: () => events.push("up"),
              onPointerCancel: () => events.push("cancel"),
              onLongPress: () => events.push("long"),
              onPress: () => events.push("tap"),
            })),
          ),
        { height: 400 },
        { scale: 2 },
      );
      t.input.onEvent((e) => {
        if (e.type === "pointerup") events.push("game up");
      });
      t.pointer("down", 120, 160);
      expect(button.pressed).toBe(true);
      // The long press becomes due in the very frame that loses the target.
      if (frames === 35) {
        t.frames(29);
        t.ui.after(0, () => (visible = false));
      } else visible = false;
      t.frames(frames);
      expect(button.pressed).toBe(false);
      expect(button.hovered).toBe(false);
      expect(t.ui.hitTest(120, 160)).toBeUndefined();
      t.pointer("up", 120, 160);
      expect(events).toEqual(["start", "cancel", "end"]);
      visible = true;
      t.frames();
      t.pointer("down", 120, 160);
      t.pointer("up", 120, 160);
      expect(events).toEqual(["start", "cancel", "end", "start", "up", "end", "tap"]);
    },
  );

  test("a cancelled press never hovers a sibling at its previous position", () => {
    let visible = true;
    const events: string[] = [];
    const t = setup(() => [
      Follow({
        space: "screen",
        at: () => (visible ? { x: 80, y: 80 } : undefined),
        width: 60,
        height: 40,
        zIndex: 2,
        onPressStart: () => events.push("start"),
        onPressEnd: () => events.push("end"),
      }),
      Follow({
        space: "screen",
        at: () => ({ x: visible ? 80 : 350, y: 80 }),
        width: 60,
        height: 40,
        onHoverChange: (active) => events.push(active ? "enter" : "leave"),
      }),
    ]);
    t.pointer("down", 80, 80);
    visible = false;
    t.frames();
    expect(events).toEqual(["start", "end"]);
    t.pointer("up", 80, 80);
    expect(events).toEqual(["start", "end"]);
  });

  test("a lost screen point ends confirmation and stays out of keyboard focus until recovery", () => {
    let visible = true;
    let button!: UiNode;
    const events: string[] = [];
    const t = setup(() =>
      FocusScope({}, () =>
        Follow(
          { space: "screen", at: () => (visible ? { x: 60, y: 80 } : undefined) },
          (button = Box({
            focusId: "go",
            width: 32,
            height: 20,
            autoFocus: true,
            onPressStart: () => t.ui.input.press("right"),
            onPress: () => events.push("press"),
            onPressEnd: () => t.ui.input.release("right"),
          })),
        ),
      ),
    );
    t.input.onEvent((e) => {
      if (e.type === "keydown" || e.type === "keyup") events.push(`${e.type} ${e.code}`);
    });
    const activation = [`keydown ${uiKey("right")}`, "press", `keyup ${uiKey("right")}`];
    t.platform.input.emit({ type: "keydown", code: "Enter" });
    expect(button.pressed).toBe(true);
    visible = false;
    t.frames();
    expect(button.pressed).toBe(false);
    expect(t.ui.focus.focused).toBeUndefined();
    expect(events).toEqual(activation);
    t.platform.input.emit({ type: "keyup", code: "Enter" });
    t.frames(5);
    expect(t.ui.focus.byId("go")).toBeUndefined();
    t.ui.focus.set(button);
    t.key("Enter");
    expect(t.ui.focus.focused).toBeUndefined();
    expect(events).toEqual(activation);
    visible = true;
    t.frames();
    t.key("Enter");
    expect(events).toEqual([...activation, ...activation]);
  });

  test("explicit navigation waits for a concealed target and still reports missing IDs", () => {
    let start!: UiNode;
    let item!: UiNode;
    const t = setup(() =>
      FocusScope({}, () => [
        (start = Box({
          autoFocus: true,
          focusable: true,
          nav: { right: "item", left: "missing" },
        })),
        (item = Box({ focusId: "item", focusable: true })),
      ]),
    );
    setConcealed(item, true);
    t.key("ArrowRight");
    expect(start.focused).toBe(true);
    expect(() => t.ui.focus.move("left")).toThrow(/missing/);
    setConcealed(item, false);
    t.key("ArrowRight");
    expect(item.focused).toBe(true);
  });

  test.each(["onPressStart", "onPointerMove", "onPointerUp"] as const)(
    "hiding and revealing during %s retires the press",
    (handler) => {
      const events: string[] = [];
      let button!: UiNode;
      const t = setup(
        () =>
          (button = Box({
            width: 60,
            height: 40,
            onPress: () => events.push("press"),
            onPressEnd: () => events.push("end"),
            [handler]() {
              setConcealed(button, true);
              setConcealed(button, false);
            },
          })),
      );
      t.pointer("down", 20, 20);
      t.pointer("move", 21, 20);
      t.pointer("up", 21, 20);
      expect(button.pressed).toBe(false);
      expect(events).toEqual(["end"]);
    },
  );

  test("a capture survives a hidden target but ends when its owner is hidden", () => {
    let owner!: UiNode;
    let target!: UiNode;
    const events: string[] = [];
    const t = setup(
      () =>
        (owner = Box(
          {
            width: 80,
            height: 50,
            onPointerDown: (e) => e.capture(),
            onPointerMove: () => events.push("move"),
            onPointerUp: () => events.push("up"),
            onPointerCancel: () => events.push("cancel"),
          },
          (target = Box({ width: 60, height: 40, hit: "block" })),
        )),
    );
    t.input.onEvent((e) => events.push(e.type));
    t.pointer("down", 20, 20);
    setConcealed(target, true);
    t.pointer("move", 300, 200);
    expect(events).toEqual(["move"]);
    setConcealed(owner, true);
    setConcealed(owner, false);
    setConcealed(target, false);
    t.pointer("move", 30, 20);
    t.pointer("up", 30, 20);
    expect(events).toEqual(["move", "cancel"]);
    t.click(target);
    expect(events).toEqual(["move", "cancel", "up"]);
  });

  test("hiding a subtree only cancels listeners still tracking the press", () => {
    const hit = signal<"auto" | "ignoreSelf">("auto");
    const events: string[] = [];
    let root!: UiNode;
    const t = setup(
      () =>
        (root = Box(
          { hit, onPointerCancel: () => events.push("parent") },
          Box({ width: 60, height: 40, hit: "block", onPointerCancel: () => events.push("child") }),
        )),
    );
    t.pointer("down", 20, 20);
    hit.set("ignoreSelf");
    expect(events).toEqual(["parent"]);
    hit.set("auto");
    setConcealed(root, true);
    t.pointer("up", 20, 20);
    expect(events).toEqual(["parent", "child"]);
  });
});

describe("hit", () => {
  const layer = (hit: "ignoreSelf" | "ignoreAll") => {
    let child!: UiNode;
    const presses = { layer: 0, child: 0 };
    const t = setup(() =>
      Box(
        { position: "absolute", inset: 0, hit, onPress: () => presses.layer++ },
        (child = Box({ width: 100, height: 50, onPress: () => presses.child++ })),
      ),
    );
    return { ...t, child, presses };
  };

  test("ignoreSelf lets go of the box, and what is in it still reacts", () => {
    const t = layer("ignoreSelf");
    t.ui.focus.move("down");
    expect(t.child.focused).toBe(true);
    t.click(t.child);
    t.frames();
    expect([t.presses, t.player.shots]).toEqual([{ layer: 0, child: 1 }, 0]);
    // Next to the child it is the game's.
    t.pointer("down", 400, 400);
    t.pointer("up", 400, 400);
    t.frames(2);
    expect([t.presses, t.player.shots]).toEqual([{ layer: 0, child: 1 }, 1]);
  });

  test("UI consumes a button press before the game routes a pointer to a spatial view", () => {
    const t = layer("ignoreSelf");
    const render = t.app.get(Render);
    const spatial = view3D({
      pose: affine3D.identity(),
      projection: { kind: "perspective", fovY: Math.PI / 3, near: 1, far: 10 },
      viewport: { x: 0, y: 0, width: 800, height: 600 },
      clearColor: 0,
    });
    render.setViews([render.views[0]!, spatial]);
    const routed: string[] = [];
    const stop = t.input.onEvent((event) => {
      if (event.type === "pointerdown") {
        const view = viewAt(render.views, event.x, event.y, 0);
        if (view) routed.push(view.kind);
      }
    });
    t.click(t.child);
    t.frames();
    expect(t.presses.child).toBe(1);
    expect(routed).toEqual([]);
    t.pointer("down", 400, 400);
    t.pointer("up", 400, 400);
    t.frames();
    expect(routed).toEqual(["3d"]);
    stop();
  });

  test("a press that a child does not want does not reach a parent with ignoreSelf", () => {
    let pressed = 0;
    let child!: UiNode;
    const t = setup(() =>
      Box(
        { hit: "ignoreSelf", onPress: () => pressed++, onLongPress: () => pressed++ },
        (child = Box({ width: 100, height: 50, hit: "block", focusable: true })),
      ),
    );
    t.click(child);
    t.ui.focus.move("down");
    expect(child.focused).toBe(true);
    t.platform.input.setGamepads([pad(2)]);
    t.frames(2);
    expect([pressed, t.player.shots]).toEqual([0, 0]);
  });

  test.each(["ignoreAll", "ignoreSelf"] as const)("%s while it is in use lets go of it", (mode) => {
    const hit = signal<"auto" | "ignoreAll" | "ignoreSelf">("auto");
    let pressed = 0;
    let buy!: UiNode;
    const button = (props: { hit?: typeof hit }) =>
      (buy = Box({ ...props, onPress: () => pressed++ }, "Buy"));
    const t = setup(() =>
      FocusScope({}, () => [
        mode === "ignoreAll" ? Box({ hit }, button({})) : button({ hit }),
        Box({ focusable: true }, "Leave"),
      ]),
    );
    expect(buy.focused).toBe(true);
    hit.set(mode);
    expect(buy.focused).toBe(false);
    t.key("Enter");
    const r = t.ui.rectOf(buy);
    hit.set("auto");
    t.pointer("down", r.x + 5, r.y + 5);
    hit.set(mode);
    t.pointer("up", r.x + 5, r.y + 5);
    t.frames(2);
    expect(pressed).toBe(0);
  });

  test("a menu inside a box with ignoreAll is out of reach for the keyboard", () => {
    let pressed = 0;
    const t = setup(() =>
      Box(
        { hit: "ignoreAll" },
        FocusScope({}, () => Box({ onPress: () => pressed++ }, "Buy")),
      ),
    );
    t.key("Enter");
    t.key("Enter");
    t.frames(2);
    expect(pressed).toBe(0);
  });

  test("the stick and the wheel scroll the list that is not ignored", () => {
    const list = () => Scroll({ width: 100, height: 100 }, Box({ height: 900 }));
    let ignored!: ScrollNode;
    let open!: ScrollNode;
    const t = setup(() => [Box({ hit: "ignoreAll" }, (ignored = list())), (open = list())]);
    const scope = setup(() =>
      FocusScope({}, () => [Box({ hit: "ignoreAll" }, (ignored = list())), (open = list())]),
    );
    scope.platform.input.setGamepads([{ ...pad(), axes: [0, 0, 0, 1] }]);
    scope.frames(20);
    expect(ignored.scroll.y()).toBe(0);
    expect(open.scroll.y()).toBeGreaterThan(0);
    expect(t.ui.scrollAt(50, 50, 0, 40)).toBe(false);
    expect(t.ui.scrollAt(50, 150, 0, 40)).toBe(true);
  });

  test("ignoreAll leaves everything to the game, and nothing in it gets the focus", () => {
    const t = layer("ignoreAll");
    t.click(t.child);
    t.frames(2);
    expect([t.presses, t.player.shots]).toEqual([{ layer: 0, child: 0 }, 1]);
    t.ui.focus.move("down");
    expect(t.ui.focus.focused).toBeUndefined();
  });
});

test("refreshImages relayouts resized live textures without re-running frame callbacks, placers or input handling", () => {
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
  const plugin = uiPlugin({ platform });
  const app = buildTestApp(
    createApp().use(assetsPlugin).use(headlessRender()).use(textPlugin()).use(plugin),
  );
  const render = app.get(Render);
  const ui = app.get(UiApi);
  const backing = { width: 80, height: 40 };
  const live = createCanvasTexture(render, backing);

  let imgNode!: UiNode;
  let btnNode!: UiNode;
  let presses = 0;
  let frameCallbacks = 0;
  let placeCallbacks = 0;
  ui.onFrame(() => {
    frameCallbacks++;
  });
  ui.onPlace(() => {
    placeCallbacks++;
  });
  ui.mount(
    () =>
      Column({ align: "start" }, [
        (imgNode = Image({ src: live.handle })),
        (btnNode = Box({ label: "Act", width: 60, height: 30, onPress: () => presses++ })),
      ]),
    { safeArea: false },
  );

  platform.clock.advance(STEP * 1000);
  app.frame(STEP);
  expect(ui.rectOf(imgNode)).toEqual({ x: 0, y: 0, width: 80, height: 40 });
  expect(frameCallbacks).toBe(1);
  expect(placeCallbacks).toBe(1);

  const baseGetGamepads = platform.input.getGamepads.bind(platform.input);
  let inputPolls = 0;
  platform.input.getGamepads = () => {
    inputPolls++;
    return baseGetGamepads();
  };

  // Emit one button click AND resize the live canvas in the same frame, then run refreshImages mid-frame.
  const btnRect = ui.rectOf(btnNode);
  platform.input.emit({
    type: "pointerdown",
    id: 1,
    pointerType: "mouse",
    x: btnRect.x + btnRect.width / 2,
    y: btnRect.y + btnRect.height / 2,
    buttons: 1,
  });
  platform.input.emit({
    type: "pointerup",
    id: 1,
    pointerType: "mouse",
    x: btnRect.x + btnRect.width / 2,
    y: btnRect.y + btnRect.height / 2,
    buttons: 0,
  });

  frameCallbacks = 0;
  placeCallbacks = 0;
  inputPolls = 0;
  platform.clock.advance(STEP * 1000);
  app.frame(STEP);
  backing.width = 180;
  backing.height = 90;
  expect(ui.refreshImages([imgNode])).toBe(true);

  expect(ui.rectOf(imgNode)).toEqual({ x: 0, y: 0, width: 180, height: 90 });
  expect(frameCallbacks).toBe(1);
  expect(placeCallbacks).toBe(1);
  expect(inputPolls).toBe(1);
  expect(presses).toBe(1);
});

describe("anisotropic scaleX / scaleY and ui.hitTest", () => {
  test("transforms toParent/fromParent with rotation, hit-testing, and 0-scale guard", () => {
    let box!: UiNode;
    const scaleX = signal(2);
    const scaleY = signal(0.5);
    const t = setup(
      () =>
        (box = Box({
          position: "absolute",
          left: 100,
          top: 50,
          width: 40,
          height: 20,
          scaleX,
          scaleY,
          rotate: Math.PI / 2,
          hit: "block",
        })),
      { width: 800, height: 600 },
    );
    // Box center in UI units is (120, 60).
    // Width 40 scaled by scaleX=2 -> 80 along local X, rotated +90deg -> 80 tall in Y ([20, 100]).
    // Height 20 scaled by scaleY=0.5 -> 10 along local Y, rotated +90deg -> 10 wide in X ([115, 125]).
    const rect = t.ui.rectOf(box);
    expect(rect.x).toBeCloseTo(115, 5);
    expect(rect.y).toBeCloseTo(20, 5);
    expect(rect.width).toBeCloseTo(10, 5);
    expect(rect.height).toBeCloseTo(80, 5);

    const local = toLocal(box, 120, 100);
    expect(local.x).toBeCloseTo(40, 5);
    expect(local.y).toBeCloseTo(10, 5);

    expect(t.ui.hitTest(120, 95)).toBe(box);
    expect(t.ui.hitTest(130, 60)).toBeUndefined();

    // Zero scale on either axis blocks hit-testing and yields NaN from toLocal.
    scaleX.set(0);
    t.frames();
    expect(t.ui.hitTest(120, 60)).toBeUndefined();
    expect(Number.isNaN(toLocal(box, 120, 60).x)).toBe(true);

    scaleX.set(2);
    scaleY.set(0);
    t.frames();
    expect(t.ui.hitTest(120, 60)).toBeUndefined();
  });

  test("ui.hitTest matches pointer reacts rules on overlapping boxes and scales by viewport.scale", () => {
    let target!: UiNode;
    let button!: UiNode;
    let presses = 0;
    const t = setup(
      () => [
        (target = Box({
          position: "absolute",
          left: 100,
          top: 50,
          width: 80,
          height: 40,
          hit: "block",
        })),
        (button = Box({
          position: "absolute",
          left: 10,
          top: 10,
          width: 60,
          height: 30,
          onPress: () => presses++,
        })),
        // Non-interactive decorative overlay in front of `button` must be skipped by both hitTest and pointer clicks.
        Box({ position: "absolute", left: 10, top: 10, width: 60, height: 30 }),
      ],
      { width: 800, height: 600 },
      { scale: 2 },
    );
    // UI rect [100..180, 50..90] corresponds to screen CSS px [200..360, 100..180] at scale 2.
    expect(t.ui.hitTest(250, 120)).toBe(target);
    expect(t.ui.hitTest(160, 120)).toBeUndefined();
    expect(t.ui.hitTest(380, 150)).toBeUndefined();
    expect(t.ui.hitTest(Number.NaN, 120)).toBeUndefined();

    // Button at UI [10..70, 10..40] -> screen CSS px [20..140, 20..80]; decorative front box is ignored.
    expect(t.ui.hitTest(40, 40)).toBe(button);
    t.pointer("down", 40, 40);
    t.pointer("up", 40, 40);
    expect(presses).toBe(1);
  });

  test("screenScale measures positive transform magnitude without multiplying orthogonal axes", () => {
    let child!: UiNode;
    let mirrored!: UiNode;
    setup(() => [
      Box({ scaleX: 8, scaleY: 1 }, (child = Box({ scaleX: 1, scaleY: 8, width: 10, height: 10 }))),
      (mirrored = Box({ scaleX: -2, scaleY: -2, width: 10, height: 10 })),
    ]);
    expect(screenScale(child)).toBeCloseTo(8, 6);
    expect(screenScale(mirrored)).toBeCloseTo(2, 6);
  });

  test("focus reveal scrolls scaled scroller so offscreen focused child lands inside clip", () => {
    let scroller!: ScrollNode;
    let target!: UiNode;
    const t = setup(() =>
      FocusScope({}, () =>
        Box(
          { position: "absolute", left: 0, top: 0, width: 100, height: 100, scaleY: 0.5 },
          (scroller = Scroll({ width: 100, height: 100 }, [
            Box({ height: 50, shrink: 0, autoFocus: true, focusable: true }, "First"),
            Box({ height: 150, shrink: 0 }),
            (target = Box({ height: 44, shrink: 0, focusable: true }, "Target")),
          ])),
        ),
      ),
    );
    t.frames();
    t.key("ArrowDown");
    expect(t.ui.focus.focused).toBe(target);
    t.frames(60);
    const viewRect = t.ui.rectOf(scroller);
    const targetRect = t.ui.rectOf(target);
    expect(targetRect.y).toBeGreaterThanOrEqual(viewRect.y - 0.1);
    expect(targetRect.y + targetRect.height).toBeLessThanOrEqual(
      viewRect.y + viewRect.height + 0.1,
    );
  });
});

describe("ScrollHandle ergonomics and scrollbar options", () => {
  test("exposes maxX, maxY, dragging, scrollBy, reveal, and cancel", () => {
    let scroller!: ScrollNode;
    const t = setup(
      () =>
        (scroller = Scroll(
          { width: 100, height: 100 },
          Box({ width: 100, height: 300, shrink: 0 }),
        )),
    );
    const { scroll } = scroller;
    expect(scroll.maxX()).toBe(0);
    expect(scroll.maxY()).toBe(200);
    expect(scroll.dragging()).toBe(false);

    // scrollBy moves immediately when animated=false and reports whether scroll position changed.
    expect(scroll.scrollBy(0, 60, false)).toBe(true);
    expect(scroll.y()).toBe(60);
    expect(scroll.scrollBy(0, 500, false)).toBe(true);
    expect(scroll.y()).toBe(200);
    expect(scroll.scrollBy(0, 10, false)).toBe(false);

    // reveal scrolls just enough to show the target rectangle.
    scroll.reveal(0, 20, 50, 40, false);
    expect(scroll.y()).toBe(20);
    scroll.reveal(0, 240, 50, 40, false);
    expect(scroll.y()).toBe(180);

    // cancel stops an animated scroll and an active drag without applying fling velocity.
    scroll.scrollTo({ y: 0 }, true);
    t.frames(2);
    const mid = scroll.y();
    expect(mid).toBeLessThan(180);
    scroll.cancel();
    t.frames(10);
    expect(scroll.y()).toBeCloseTo(mid, 5);

    t.pointer("down", 50, 80);
    t.pointer("move", 50, 50);
    expect(scroll.dragging()).toBe(true);
    const draggedAt = scroll.y();
    scroll.cancel();
    expect(scroll.dragging()).toBe(false);
    t.pointer("move", 50, 10);
    t.pointer("up", 50, 10);
    t.frames(10);
    expect(scroll.y()).toBeCloseTo(draggedAt, 5);
  });

  test("supports always-visible and custom ScrollbarOptions", () => {
    const contentHeight = signal(300);
    let alwaysScroll!: ScrollNode;
    let customScroll!: ScrollNode;
    const t = setup(() =>
      Row({ gap: "md" }, [
        (alwaysScroll = Scroll(
          { width: 100, height: 100, scrollbar: "always" },
          Box({ height: contentHeight, shrink: 0 }),
        )),
        (customScroll = Scroll(
          {
            width: 100,
            height: 100,
            scrollbar: {
              visibility: "always",
              color: "#ff0000",
              track: "#112233",
              width: 8,
              radius: 2,
              inset: 4,
              opacity: 0.9,
              minLength: 40,
            },
          },
          Box({ height: 300, shrink: 0 }),
        )),
      ]),
    );
    t.frames(30);
    const alwaysBar = alwaysScroll.children[1] as UiNode;
    expect(alwaysBar.paint.opacity).toBeCloseTo(0.8, 3);

    // Stays visible past auto-hide timeout.
    t.frames(90);
    expect(alwaysBar.paint.opacity).toBeCloseTo(0.8, 3);

    // Hides when content fits without scrolling.
    contentHeight.set(80);
    t.frames(30);
    expect(alwaysBar.paint.opacity).toBe(0);

    // Custom track + thumb styling.
    const track = customScroll.children[1] as UiNode;
    const thumb = track.children[0] as UiNode;
    expect(track.paint.opacity).toBe(1);
    expect(track.box.width).toBe(8);
    expect(track.paint.background).toEqual([0x11, 0x22, 0x33, 1]);
    expect(thumb.paint.opacity).toBeCloseTo(0.9, 3);
    expect(thumb.paint.background).toEqual([0xff, 0x00, 0x00, 1]);
    expect(thumb.box.height).toBeGreaterThanOrEqual(40);
  });

  test("cancel prevents stale snap replay on relayout", () => {
    let scroller!: ScrollNode;
    const page0Height = signal(100);
    const t = setup(
      () =>
        (scroller = Scroll({ width: 100, height: 100, snap: true }, [
          Box({ height: page0Height, shrink: 0 }),
          Box({ height: 100, shrink: 0 }),
          Box({ height: 100, shrink: 0 }),
        ])),
    );
    t.frames();
    scroller.scroll.toIndex(2, true);
    t.frames(2);
    const stoppedAt = scroller.scroll.y();
    expect(stoppedAt).toBeGreaterThan(20);
    expect(stoppedAt).toBeLessThan(180);

    scroller.scroll.cancel();
    expect(scroller.scroll.index()).toBe(1);
    t.frames(2);
    expect(scroller.scroll.y()).toBeCloseTo(stoppedAt, 5);
    expect(scroller.scroll.index()).toBe(1);

    // Relayout changing stop offsets must not jump back to canceled page 2.
    page0Height.set(120);
    t.frames(30);
    expect(scroller.scroll.y()).toBeCloseTo(stoppedAt, 5);
  });

  test("cancels active fling velocity and reconciles bounds shrink mid-animation", () => {
    const contentHeight = signal(500);
    let scroller!: ScrollNode;
    const t = setup(
      () =>
        (scroller = Scroll(
          { width: 100, height: 100 },
          Box({ width: 100, height: contentHeight, shrink: 0 }),
        )),
    );
    const { scroll } = scroller;

    // Active fling stops immediately on cancel.
    t.pointer("down", 50, 90);
    t.pointer("move", 50, 60);
    t.frames();
    t.pointer("move", 50, 20);
    t.frames();
    t.pointer("up", 50, 20);
    t.frames(2);
    const flingAt = scroll.y();
    expect(flingAt).toBeGreaterThan(70);
    scroll.cancel();
    t.frames(20);
    expect(scroll.y()).toBeCloseTo(flingAt, 5);

    // Shrinking content mid-animation reconciles target and position to new maxY immediately.
    scroll.scrollTo({ y: 0 }, false);
    scroll.scrollTo({ y: 400 }, true);
    t.frames(2);
    contentHeight.set(150);
    t.frames();
    expect(scroll.maxY()).toBe(50);
    expect(scroll.y()).toBeLessThanOrEqual(50);
    for (let i = 0; i < 15; i++) {
      t.frames();
      expect(scroll.y()).toBeLessThanOrEqual(50);
    }
    expect(scroll.y()).toBe(50);

    // Immediate reveal compares against live position rather than queued animated destination.
    scroll.scrollTo({ y: 0 }, false);
    scroll.scrollTo({ y: 50 }, true);
    scroll.reveal(0, 105, 30, 20, false);
    expect(scroll.y()).toBeGreaterThanOrEqual(25);
    t.frames(10);
    expect(scroll.y()).toBe(25);
  });

  test("joint viewport and content resize preserves valid scroll offset", () => {
    let scroller!: ScrollNode;
    const viewHeight = signal(100);
    const contentHeight = signal(300);
    const t = setup(
      () =>
        (scroller = Scroll(
          { width: 100, height: viewHeight },
          Box({ width: 100, height: contentHeight, shrink: 0 }),
        )),
    );
    t.frames();
    scroller.scroll.scrollTo({ y: 200 }, false);
    expect(scroller.scroll.maxY()).toBe(200);
    expect(scroller.scroll.y()).toBe(200);

    viewHeight.set(200);
    contentHeight.set(400);
    t.frames(1);
    expect(scroller.scroll.maxY()).toBe(200);
    expect(scroller.scroll.y()).toBe(200);

    t.frames(10);
    expect(scroller.scroll.maxY()).toBe(200);
    expect(scroller.scroll.y()).toBe(200);
  });
});

describe("Phase U1 style and paint contracts", () => {
  test("resolves per-corner radii and per-side border widths in layout and paint", () => {
    let tupleBox!: UiNode;
    let sideBox!: UiNode;
    let inner!: UiNode;
    const t = setup(() =>
      Column({ width: 200 }, [
        (tupleBox = Box(
          {
            width: 100,
            height: 60,
            radius: [12, 8, 4, 0],
            borderWidth: [2, 4, 6, 8],
          },
          (inner = Box({ grow: 1 })),
        )),
        (sideBox = Box({
          width: 100,
          height: 60,
          radius: 10,
          radiusTopLeft: "lg",
          radiusBottomRight: 2,
          borderWidth: 1,
          borderBottomWidth: 5,
        })),
      ]),
    );
    t.frames();

    expect(tupleBox.paint.radiusTopLeft).toBe(12);
    expect(tupleBox.paint.radiusTopRight).toBe(8);
    expect(tupleBox.paint.radiusBottomRight).toBe(4);
    expect(tupleBox.paint.radiusBottomLeft).toBe(0);
    expect(tupleBox.layout.border).toEqual({ top: 2, right: 4, bottom: 6, left: 8 });
    expect(inner.box).toEqual({ x: 8, y: 2, width: 88, height: 52 });

    expect(sideBox.paint.radiusTopLeft).toBe(16);
    expect(sideBox.paint.radiusTopRight).toBe(10);
    expect(sideBox.paint.radiusBottomRight).toBe(2);
    expect(sideBox.paint.radiusBottomLeft).toBe(10);
    expect(sideBox.layout.border).toEqual({ top: 1, right: 1, bottom: 5, left: 1 });
  });

  test("resolves gradients, multi-shadows, backdropBlur, opacityMode, and material on UiNode", () => {
    let card!: UiNode;
    const gain = signal(0.25);
    const customShader = {
      name: "uiGlow",
      uniforms: { uGain: "float" as const },
      fragment: "vec4 effect(vec2 uv) { return vec4(uv, uGain, 1.0); }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(uv, uGain, 1.0); }",
    };
    const t = setup(() => {
      card = Box({
        width: 160,
        height: 80,
        background: {
          kind: "linear",
          angle: 90,
          stops: [
            { at: 0, color: "#ff0000" },
            { at: 1, color: "accent/50" },
          ],
        },
        shadow: [
          { color: "scrim", y: 4, blur: 12, spread: 2 },
          { color: "#ffffff40", x: 0, y: -1, blur: 6, inset: true },
        ],
        backdropBlur: 12,
        backdropFallback: "surface/90",
        opacityMode: "cascade",
        material: () => ({
          shader: customShader,
          params: { uGain: gain() },
        }),
      });
      return card;
    });
    t.frames();

    expect(card.gradient?.kind).toBe("linear");
    expect(card.gradient?.space).toBe("oklab");
    expect(card.gradient?.stops).toHaveLength(2);
    expect(card.gradient?.stops[0]!.color).toEqual([255, 0, 0, 1]);
    expect(card.shadows).toHaveLength(2);
    expect(card.shadows?.[0]).toMatchObject({ y: 4, blur: 12, spread: 2, inset: false });
    expect(card.shadows?.[1]).toMatchObject({ y: -1, blur: 6, spread: 0, inset: true });
    expect(card.backdropBlur).toBe(12);
    expect(card.backdropFallback?.[3]).toBeCloseTo(0.9, 3);
    expect(card.opacityMode).toBe("cascade");
    expect(card.material?.params?.uGain).toBe(0.25);

    gain.set(0.75);
    t.frames();
    expect(card.material?.params?.uGain).toBe(0.75);
    expect(card.paintDirty).toBe(true);
  });

  test("rejects gradients exceeding 16 stops instead of truncating", () => {
    const stops = Array.from({ length: 17 }, (_, i) => ({
      at: i / 16,
      color: (i === 16 ? "#0000ff" : "#ff0000") as `#${string}`,
    }));
    expect(() =>
      setup(() =>
        Box({
          width: 40,
          height: 40,
          background: { kind: "linear", stops },
        }),
      ),
    ).toThrow(/16 stops/);
  });

  test("Ui.settle() clean-frame fast path skips layout and allocates 0 Sets/Maps/Promises", () => {
    const t = setup(() =>
      Row({ width: 400, height: 200, gap: 8 }, [
        Box({ width: 80, height: 40, background: "surface" }),
        Text("Steady"),
      ]),
    );
    t.frames(2);

    const OrigPromise = globalThis.Promise;
    const OrigSet = globalThis.Set;
    const OrigMap = globalThis.Map;
    let promiseCount = 0;
    let setCount = 0;
    let mapCount = 0;

    function TrackedPromise<T>(
      executor: (resolve: (v: T | PromiseLike<T>) => void, reject: (r?: unknown) => void) => void,
    ) {
      promiseCount++;
      return new OrigPromise(executor);
    }
    TrackedPromise.resolve = <T>(v?: T | PromiseLike<T>) => {
      promiseCount++;
      return OrigPromise.resolve(v as T);
    };
    TrackedPromise.reject = (r?: unknown) => {
      promiseCount++;
      return OrigPromise.reject(r);
    };
    TrackedPromise.all = OrigPromise.all.bind(OrigPromise);
    TrackedPromise.race = OrigPromise.race.bind(OrigPromise);
    TrackedPromise.allSettled = OrigPromise.allSettled.bind(OrigPromise);
    TrackedPromise.any = OrigPromise.any.bind(OrigPromise);

    function TrackedSet<T>(values?: Iterable<T> | null) {
      setCount++;
      return new OrigSet(values);
    }
    function TrackedMap<K, V>(entries?: Iterable<readonly [K, V]> | null) {
      mapCount++;
      return new OrigMap(entries);
    }

    globalThis.Promise = TrackedPromise as unknown as PromiseConstructor;
    globalThis.Set = TrackedSet as unknown as SetConstructor;
    globalThis.Map = TrackedMap as unknown as MapConstructor;
    let placements = 0;
    try {
      for (let i = 0; i < 20; i++) {
        t.frames(1);
        placements += t.ui.lastPlacements;
      }
    } finally {
      globalThis.Promise = OrigPromise;
      globalThis.Set = OrigSet;
      globalThis.Map = OrigMap;
    }

    expect(placements).toBe(0);
    expect(promiseCount).toBe(0);
    expect(setCount).toBe(0);
    expect(mapCount).toBe(0);
  });

  test("SF-3: idle connected gamepad and stationary hovered box allocate 0 entries/path arrays", () => {
    const t = setup(() =>
      Box({ position: "absolute", left: 10, top: 10, width: 80, height: 80, onPress() {} }),
    );
    t.platform.input.setGamepads([
      {
        index: 0,
        id: "pad",
        axes: [0, 0, 0, 0],
        buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
      },
    ]);
    t.platform.input.emit({
      type: "pointermove",
      id: 1,
      pointerType: "mouse",
      x: 20,
      y: 20,
      buttons: 0,
    });
    t.frames(2);

    const origEntries = Object.entries;
    const origPush = Array.prototype.push;
    let entryCalls = 0;
    let pushCalls = 0;

    Object.entries = ((obj: object) => {
      entryCalls++;
      return origEntries(obj);
    }) as typeof Object.entries;
    Array.prototype.push = function (...items: unknown[]) {
      pushCalls++;
      return Reflect.apply(origPush, this, items);
    };
    try {
      for (let i = 0; i < 60; i++) {
        t.frames(1);
        expect(t.ui.lastPlacements).toBe(0);
      }
    } finally {
      Object.entries = origEntries;
      Array.prototype.push = origPush;
    }

    expect(entryCalls).toBe(0);
    expect(pushCalls).toBe(0);
  });

  test("R2-MF-3: lifted shared element hit-tests outside clipped logical parent while honoring own clip", () => {
    const open = signal(false);
    let card!: UiNode;
    let overflowChild!: UiNode;
    const base = {
      position: "absolute",
      sharedId: "lifted-hit",
      transition: { duration: 1, ease: "linear" },
      exit: false,
      onPress() {},
    } as const;
    const t = setup(() => [
      Box(
        {
          position: "absolute",
          width: 360,
          height: 350,
          rotate: Math.PI / 18,
          scaleX: 1.5,
          scaleY: 0.7,
        },
        Box({
          ...base,
          left: 35,
          top: 70,
          width: 113,
          height: 79,
          rotate: Math.PI / 4,
          background: "#ffffff",
        }),
      ),
      Box(
        {
          position: "absolute",
          left: 200,
          width: 360,
          height: 350,
          rotate: -Math.PI / 6,
          scaleX: 0.8,
          scaleY: 1.4,
          overflow: "hidden",
          radius: 8,
        },
        Show(
          open,
          () =>
            (card = Box(
              {
                ...base,
                left: 245,
                top: 135,
                width: 87,
                height: 95,
                enter: false,
                overflow: "hidden",
                background: "#ffffff",
              },
              (overflowChild = Box({
                position: "absolute",
                left: 70,
                top: 10,
                width: 60,
                height: 40,
                onPress() {},
              })),
            )),
        ),
      ),
    ]);
    open.set(true);
    t.frames(1);
    expect(t.ui.shared.flying.has(card)).toBe(true);

    // Source top-left region is rendered outside destination parent clip on frame 1.
    const rect = t.ui.rectOf(card);
    let hitsOutsideParent = 0;
    for (let u = 0.2; u <= 0.8; u += 0.2) {
      for (let v = 0.2; v <= 0.8; v += 0.2) {
        const hit = t.ui.hitTest(rect.x + rect.width * u, rect.y + rect.height * v);
        if (hit === card || hit === overflowChild) hitsOutsideParent++;
      }
    }
    expect(hitsOutsideParent).toBeGreaterThan(0);

    // Overflowing child region extending outside lifted card's own clip remains un-hittable.
    const childRect = t.ui.rectOf(overflowChild);
    const clippedHit = t.ui.hitTest(childRect.x + childRect.width - 2, childRect.y + 10);
    expect(clippedHit).not.toBe(overflowChild);

    // Q1: canonical adjacent-edge clamp helper exported cleanly from @takten/ui.
    expect(clampCornerRadii(100, 40, 30, 30, 30, 30)).toEqual([20, 20, 20, 20]);
    expect(clampCornerRadii(113, 79, 65, 0, 0, 0)).toEqual([65, 0, 0, 0]);
  });
});

describe("a game that is held", () => {
  test("presses are still seen frame by frame, where no step sees them", () => {
    const t = setup();
    const live = t.app.get(LiveInput);
    t.app.time.hold(0);
    const stepsBefore = t.app.stepIndex;
    const seen = () => [live.isDown("jump"), live.justPressed("jump"), live.justReleased("jump")];
    t.frames();
    expect(seen()).toEqual([false, false, false]);
    t.platform.input.setGamepads([pad(0)]);
    t.frames();
    expect(seen()).toEqual([true, true, false]);
    t.frames();
    expect(seen()).toEqual([true, false, false]);
    t.platform.input.setGamepads([pad()]);
    t.frames();
    expect(seen()).toEqual([false, false, true]);
    // Down and up between two frames is both in the next one.
    t.key("Space");
    t.frames();
    expect(seen()).toEqual([false, true, true]);
    t.frames();
    expect(seen()).toEqual([false, false, false]);
    expect(t.app.stepIndex).toBe(stepsBefore);
    expect(() => live.justPressed("fly")).toThrow(/no button action "fly"/);
  });

  test("the buttons of a gamepad that go back in menus can be chosen, such as Start beside B", () => {
    let backs = 0;
    const menu = () =>
      FocusScope({ onBack: () => (backs++, true) }, () =>
        Box({ autoFocus: true, focusable: true, width: 40, height: 40 }),
      );
    const t = setup(menu, {}, { navigation: { pad: { back: [1, 9] } } });
    t.frames(2);
    for (const button of [9, 1]) {
      t.platform.input.setGamepads([pad(button)]);
      t.frames(2);
      t.platform.input.setGamepads([pad()]);
      t.frames(2);
    }
    expect(backs).toBe(2);
  });
});

describe("wrapFocus and focusOnHover", () => {
  const items = (n: number, out: UiNode[]) =>
    Column(
      { gap: 10 },
      Array.from(
        { length: n },
        (_, i) => (out[i] = Box({ width: 100, height: 40, focusable: true, autoFocus: i === 0 })),
      ),
    );

  test("wrapFocus wraps the screen with no scope open and scopes that do not say; a scope can turn it off", () => {
    const root: UiNode[] = [];
    const scoped: UiNode[] = [];
    const open = signal<"none" | "default" | "off">("none");
    const t = setup(
      () => [
        items(3, root),
        Show(
          () => open() !== "none",
          () =>
            FocusScope(open.peek() === "off" ? { wrapFocus: false } : {}, () => items(2, scoped)),
        ),
      ],
      {},
      { wrapFocus: true },
    );
    t.ui.focus.set(root[0]);
    t.key("ArrowUp");
    expect(t.ui.focus.focused).toBe(root[2]);
    t.key("ArrowDown");
    expect(t.ui.focus.focused).toBe(root[0]);

    open.set("default");
    t.frames(2);
    t.ui.focus.set(scoped[1]);
    t.key("ArrowDown");
    expect(t.ui.focus.focused).toBe(scoped[0]);

    open.set("none");
    t.frames(2);
    open.set("off");
    t.frames(2);
    t.ui.focus.set(scoped[1]);
    t.key("ArrowDown");
    expect(t.ui.focus.focused).toBe(scoped[1]);
  });

  test("without wrapFocus the edge stops the focus", () => {
    const root: UiNode[] = [];
    const t = setup(() => items(3, root));
    t.ui.focus.set(root[0]);
    t.key("ArrowUp");
    expect(t.ui.focus.focused).toBe(root[0]);
  });

  test("focusOnHover: the mouse moving onto a control focuses it and the keys go on from there", () => {
    const nodes: UiNode[] = [];
    const t = setup(() => items(3, nodes), {}, { focusOnHover: true });
    const hover = (node: UiNode) => {
      const r = t.ui.rectOf(node);
      t.platform.input.emit({
        type: "pointermove",
        id: 1,
        pointerType: "mouse",
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        buttons: 0,
      });
    };
    t.ui.focus.set(nodes[0]);
    hover(nodes[1]!);
    expect(t.ui.focus.focused).toBe(nodes[1]);
    t.key("ArrowDown");
    expect(t.ui.focus.focused).toBe(nodes[2]);
    // The mouse rests on the second control while the keys move away: no movement, no change.
    t.frames(2);
    expect(t.ui.focus.focused).toBe(nodes[2]);
  });

  test("focusOnHover: a pen moving over the interface does not move the focus to where the mouse was", () => {
    const nodes: UiNode[] = [];
    const t = setup(() => items(3, nodes), {}, { focusOnHover: true });
    const r = t.ui.rectOf(nodes[1]!);
    const move = (pointerType: "mouse" | "pen", x: number) =>
      t.platform.input.emit({ type: "pointermove", id: 1, pointerType, x, y: r.y + 5, buttons: 0 });
    move("mouse", r.x + 5);
    t.ui.focus.set(nodes[0]);
    move("pen", r.x + 6);
    expect(t.ui.focus.focused).toBe(nodes[0]);
  });

  test("in a menu, the arrow keys go on from what the mouse pressed", () => {
    const nodes: UiNode[] = [];
    const presses = [0, 0, 0];
    const t = setup(() =>
      FocusScope({}, () =>
        Column(
          { gap: 10 },
          [0, 1, 2].map(
            (i) =>
              (nodes[i] = Box({
                width: 100,
                height: 40,
                autoFocus: i === 0,
                onPress: () => presses[i]!++,
              })),
          ),
        ),
      ),
    );
    t.frames(2);
    t.click(nodes[1]!);
    expect(presses).toEqual([0, 1, 0]);
    t.key("ArrowDown");
    expect(t.ui.focus.focused).toBe(nodes[2]);
  });

  test("keys hide the hover of a resting mouse until it moves again, so only one control looks chosen", () => {
    const nodes: UiNode[] = [];
    const t = setup(() => items(3, nodes), {}, { focusOnHover: true });
    const r = t.ui.rectOf(nodes[0]!);
    const move = (x: number) =>
      t.platform.input.emit({
        type: "pointermove",
        id: 1,
        pointerType: "mouse",
        x,
        y: r.y + 5,
        buttons: 0,
      });
    move(r.x + 5);
    t.frames();
    expect(nodes[0]!.hovered).toBe(true);
    t.key("ArrowDown");
    t.frames(2);
    expect(t.ui.focus.focused).toBe(nodes[1]);
    expect(nodes[0]!.hovered).toBe(false);
    move(r.x + 6);
    t.frames();
    expect(nodes[0]!.hovered).toBe(true);
  });

  test("a click does not make the control under the mouse say its focus sound again", () => {
    const nodes: UiNode[] = [];
    const theme = createTheme(darkTheme, { sounds: { focus: "focus.mp3" as AssetPath<"sound"> } });
    const t = setup(
      () =>
        Column(
          { gap: 10 },
          [0, 1].map((i) => (nodes[i] = Box({ width: 100, height: 40, onPress: () => {} }))),
        ),
      {},
      { focusOnHover: true, theme },
    );
    const played: string[] = [];
    (t.ui.services as { playSound: (path: string) => void }).playSound = (path) =>
      played.push(path);
    const move = (node: UiNode, dx = 0) => {
      const r = t.ui.rectOf(node);
      t.platform.input.emit({
        type: "pointermove",
        id: 1,
        pointerType: "mouse",
        x: r.x + 5 + dx,
        y: r.y + 5,
        buttons: 0,
      });
    };
    move(nodes[0]!);
    t.key("ArrowDown");
    expect(played).toHaveLength(2);
    // The keys showed the focus, so the click hides it; the mouse then moves a little on the same control
    t.click(nodes[0]!);
    move(nodes[0]!, 1);
    expect(t.ui.focus.focused).toBe(nodes[0]);
    expect(played).toHaveLength(2);
    move(nodes[1]!);
    expect(played).toHaveLength(3);
    // Focused by the keys, then a click on the background: the mouse coming onto it is news again
    t.key("ArrowUp");
    expect(t.ui.focus.focused).toBe(nodes[0]);
    t.pointer("down", 700, 500);
    t.pointer("up", 700, 500);
    move(nodes[0]!);
    expect(played).toHaveLength(5);
  });

  test("without focusOnHover the mouse leaves the focus where it is", () => {
    const nodes: UiNode[] = [];
    const t = setup(() => items(3, nodes));
    t.ui.focus.set(nodes[0]);
    const r = t.ui.rectOf(nodes[2]!);
    t.platform.input.emit({
      type: "pointermove",
      id: 1,
      pointerType: "mouse",
      x: r.x + 5,
      y: r.y + 5,
      buttons: 0,
    });
    expect(t.ui.focus.focused).toBe(nodes[0]);
  });

  test("laying out text before its first restyle throws an explicit contextual error", () => {
    let unstyled!: UiNode;
    setup(() => {
      unstyled = Text("hello");
      return Box({});
    });
    expect(unstyled.styled).toBe(false);
    expect(unstyled.inherited).toBeUndefined();
    expect(() => textLayoutOf(unstyled)).toThrow(
      /cannot lay out Text \d+ \("hello"\) before its first restyle/,
    );
  });

  test("rounded overflow: 'hidden' clips pointer hit-testing at corners and evaluates per-corner child radii", () => {
    let clippedChild!: UiNode;
    let perCornerClip!: UiNode;
    let childImage!: UiNode;

    const t = setup();
    const tex = createCanvasTexture(t.app.get(Render), { width: 80, height: 80 });
    let col!: UiNode;
    t.ui.mount(
      () =>
        (col = Column({ gap: 16 }, [
          Box({ width: 100, height: 100, radius: 30, overflow: "hidden" }, [
            (clippedChild = Box({
              width: 100,
              height: 100,
              background: "#336699",
              onPress: () => {},
            })),
          ]),
          (perCornerClip = Box(
            { width: 80, height: 80, radius: [24, 0, 24, 0], overflow: "hidden" },
            [
              (childImage = Image({
                width: 80,
                height: 80,
                radius: [0, 0, 24, 0],
                src: tex.handle,
              })),
            ],
          )),
        ])),
    );
    t.frames();

    const rect = t.ui.rectOf(clippedChild);
    // Top-left corner (2, 2) lies outside radius 30 rounded clip arc (distance from (30,30) is ~39.6 > 30):
    // neither clippedChild nor its rounded clip container is hit, falling through to the outer non-clipping Column.
    expect(nodeAt(t.ui.root, rect.x + 2, rect.y + 2)?.id).toBe(col.id);
    // Point inside the corner arc hits the clipped child cleanly.
    expect(nodeAt(t.ui.root, rect.x + 25, rect.y + 25)?.id).toBe(clippedChild.id);

    // Child Image has 0 top-left radius while container has top-left radius 24 -> needs mask, not sdf.
    expect(childImage.paint.radiusTopRight).toBe(0);
    expect(resolveClipMode(perCornerClip)).toBe("mask");
  });

  test("Row align: 'baseline' aligns mixed Text nodes by first-line baseline", () => {
    let small!: UiNode;
    let large!: UiNode;
    const t = setup(() =>
      Row({ align: "baseline", gap: 8 }, [
        (small = Text("Small", { fontSize: 12 })),
        (large = Text("Large", { fontSize: 32 })),
      ]),
    );
    const smallBase = t.ui.rectOf(small).y + textLayoutOf(small).glyphs[0]!.y;
    const largeBase = t.ui.rectOf(large).y + textLayoutOf(large).glyphs[0]!.y;
    expect(Math.abs(smallBase - largeBase)).toBeLessThan(0.5);
  });

  test("scoped shortcuts with navigation intent restore focus-visible mode and support takeover vs yield", () => {
    let tabIndex = 0;
    let extraCalls = 0;
    const buttons: UiNode[] = [];
    let allowTakeover = true;
    const t = setup(() => {
      const ui = useUi();
      return FocusScope(
        {
          shortcuts: {
            prevTab: {
              keys: ["KeyQ"],
              navigation: "takeover",
              onPress() {
                if (!allowTakeover) return false;
                tabIndex = Math.max(0, tabIndex - 1);
                return true;
              },
            },
            yieldRight: {
              keys: ["ArrowRight"],
              navigation: "yield",
              onPress() {
                extraCalls++;
              },
            },
          },
        },
        () => {
          ui.focus.set(
            (buttons[0] = Box({ focusId: "btn-0", width: 80, height: 30, onPress: () => {} })),
          );
          return Row({ gap: 10 }, [
            buttons[0]!,
            (buttons[1] = Box({ focusId: "btn-1", width: 80, height: 30, onPress: () => {} })),
          ]);
        },
      );
    });

    // Pointer click hides focus-visible ring.
    const r0 = t.ui.rectOf(buttons[0]!);
    t.pointer("down", r0.x + 5, r0.y + 5);
    t.pointer("up", r0.x + 5, r0.y + 5);
    expect(t.ui.focus.visible).toBe(false);

    // Declining a "takeover" shortcut keeps focus-visible false.
    allowTakeover = false;
    t.key("KeyQ");
    expect(tabIndex).toBe(0);
    expect(t.ui.focus.visible).toBe(false);

    // Triggering a "takeover" navigation shortcut re-enters focus-visible mode.
    allowTakeover = true;
    tabIndex = 2;
    t.key("KeyQ");
    expect(tabIndex).toBe(1);
    expect(t.ui.focus.visible).toBe(true);

    // "yield" lets ArrowRight move from btn-0 to btn-1 first without firing extraCalls; once at edge it runs shortcut.
    expect(t.ui.focus.focused).toBe(buttons[0]);
    t.key("ArrowRight");
    expect(t.ui.focus.focused).toBe(buttons[1]);
    expect(extraCalls).toBe(0);
    t.key("ArrowRight");
    expect(extraCalls).toBe(1);
  });

  test("unhandled Escape/Tab do not leak to game, hidden/ignored ancestor shortcuts stay inactive, and superseding cleanup preserves newer bindings", () => {
    let leakedKeys = 0;
    const hideBranch = signal(false);
    let widgetNode!: UiNode;
    let firstFired = 0;
    let secondFired = 0;

    const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
    const plugin = uiPlugin({ platform });
    const app = buildTestApp(
      createApp().use(assetsPlugin).use(headlessRender()).use(textPlugin()).use(plugin),
    );
    const ui = app.get(UiApi);
    ui.input.onEvent((e) => {
      if (e.type === "keydown") leakedKeys++;
    });

    ui.mount(() =>
      FocusScope({}, () => [
        (widgetNode = Box(
          {
            display: () => (hideBranch() ? "none" : "flex"),
            width: 80,
            height: 40,
          },
          Box({ focusId: "inner", autoFocus: true, onPress: () => {} }),
        )),
      ]),
    );
    app.frame(STEP);

    // Non-exclusive focus scope still owns unhandled Escape/Tab (never leaks to ui.input game listeners).
    platform.input.emit({ type: "keydown", code: "Escape" });
    platform.input.emit({ type: "keyup", code: "Escape" });
    platform.input.emit({ type: "keydown", code: "Tab" });
    platform.input.emit({ type: "keyup", code: "Tab" });
    expect(leakedKeys).toBe(0);

    // Disposing an earlier attachNodeShortcuts call does not evict a newer binding on the same node.
    const disposeFirst = attachNodeShortcuts(widgetNode, {
      first: { keys: ["KeyK"], onPress: () => void firstFired++ },
    });
    const disposeSecond = attachNodeShortcuts(widgetNode, {
      second: { keys: ["KeyK"], onPress: () => void secondFired++ },
    });
    disposeFirst();

    platform.input.emit({ type: "keydown", code: "KeyK" });
    platform.input.emit({ type: "keyup", code: "KeyK" });
    expect(firstFired).toBe(0);
    expect(secondFired).toBe(1);

    // Hiding the node's branch suppresses its widget shortcuts cleanly.
    hideBranch.set(true);
    app.frame(STEP);
    platform.input.emit({ type: "keydown", code: "KeyK" });
    platform.input.emit({ type: "keyup", code: "KeyK" });
    expect(secondFired).toBe(1);

    disposeSecond();
  });
});
