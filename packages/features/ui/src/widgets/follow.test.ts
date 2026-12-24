import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render } from "@takten/render";
import { textPlugin } from "@takten/text";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { Write, type EntityId } from "@takten/ecs";

import {
  Box,
  Column,
  createTheme,
  darkTheme,
  Follow,
  Offscreen,
  UiApi,
  uiPlugin,
  type PointerState,
  type ReadSignal,
  type UiChild,
  type UiNode,
} from "../index";

const STEP = 1 / 60;
const menu = { x: 690, y: 8, width: 87, height: 32 };

/** Everything moves 60 units per second to the right, so that frames fall between steps. */
const drift: Plugin = {
  name: "drift",
  requires: ["transform"],
  build(b) {
    b.system("update", "drift", (app) => {
      const q = app.world.query(Write(Transform2D));
      const [t] = q.cursors;
      return () => {
        for (let i = 0; i < q.count(); i++) {
          q.seek(i);
          t.x += 1;
        }
      };
    });
  },
};

function setup(view: (ids: { enemy: EntityId; camera: EntityId }) => UiChild, moving = false) {
  const platform = headlessForTests({
    viewport: {
      width: 800,
      height: 400,
      safeArea: { top: 0, right: 0, bottom: 0, left: 44 },
      occluded: [menu],
    },
  });
  const theme = createTheme(darkTheme, { sounds: { press: "click.mp3", focus: "tick.mp3" } });
  const silent = silentAudio();
  const ui_ = uiPlugin({ platform, scale: 2, theme });
  let builder = createApp()
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(headlessRender())
    .use(cameraPlugin)
    .use(textPlugin())
    .use(ui_)
    .use(audioPlugin({ backend: silent }));
  if (moving) builder = builder.use(drift);
  const app = buildTestApp(builder);
  app.get(Render).resize(800, 400, 1);
  const { world } = app;
  const enemy = world.spawn();
  addTransform(world, enemy, { x: 100, y: 0 });
  const camera = world.spawn();
  addTransform(world, camera, {});
  world.add(camera, Camera2D, {});
  const ui = app.get(UiApi);
  ui.mount(() => view({ enemy, camera }), { safeArea: false });
  const frame = (dt = STEP) => app.frame(dt);
  for (let i = 0; i < 30; i++) frame();
  const lookAt = (x: number, y: number) => {
    world.mutate(camera, Transform2D, (t) => {
      t.x = x;
      t.y = y;
    });
    let placements = 0;
    for (let i = 0; i < 30; i++) {
      frame();
      placements += ui.lastPlacements;
    }
    return placements;
  };
  const center = (node: UiNode) => {
    const r = ui.rectOf(node);
    return { x: (r.x + r.width / 2) * 2, y: (r.y + r.height / 2) * 2 };
  };
  return { app, ui, world, enemy, camera, silent, frame, lookAt, center };
}

test("a health bar stays above its enemy while the camera moves, without a layout", () => {
  let bar!: UiNode;
  const t = setup(
    ({ enemy }) =>
      (bar = Follow(
        { at: enemy, offset: { x: 0, y: -30 }, origin: { x: 0.5, y: 1 } },
        Box({ width: 40, height: 6 }),
      )),
  );
  const bottom = () => {
    const r = t.ui.rectOf(bar);
    return { x: (r.x + r.width / 2) * 2, y: (r.y + r.height) * 2 };
  };
  const expected = () => t.app.get(Render).worldToScreen(100, -30);
  expect(bottom()).toEqual(expected());
  expect(t.lookAt(60, 40)).toBe(0);
  expect(bottom()).toEqual(expected());
  t.world.destroyImmediate(t.enemy);
  t.frame();
  expect(bar.concealed).toBe(true);
});

test("between two steps it is where its enemy is drawn", () => {
  let bar!: UiNode;
  const t = setup(
    ({ enemy }) => (bar = Follow({ at: enemy }, Box({ width: 10, height: 10 }))),
    true,
  );
  // Camera and enemy drift together, so they only keep their distance if both are drawn at the same time.
  const before = t.center(bar).x;
  t.frame(STEP * 0.4);
  t.frame(STEP * 0.3);
  expect(t.center(bar).x).toBeCloseTo(before, 6);
});

test("an indicator stands at the edge of the safe area and points at what is out of view", () => {
  let mark!: UiNode;
  let state!: ReadSignal<PointerState>;
  const t = setup(
    ({ enemy }) =>
      (mark = Offscreen({ at: enemy, inset: 20 }, (s) => {
        state = s;
        return Box({ width: 20, height: 20 });
      })),
  );
  const opacity = () => mark.children[0]?.paint.opacity;
  expect(opacity()).toBe(0);
  expect(t.lookAt(1100, 0)).toBe(0);
  expect(opacity()).toBe(1);
  // Left, where the notch is.
  expect(t.center(mark)).toEqual({ x: 44 + 40, y: 200 });
  expect(Math.abs(state().angle)).toBeCloseTo(Math.PI, 5);
  expect(state().distance).toBeCloseTo(1000, 5);

  expect(t.lookAt(100, 900)).toBe(0);
  expect(t.center(mark).y).toBe(40);
  expect(state().angle).toBeCloseTo(-Math.PI / 2, 1);

  // Up to the right, where the menu button of a mini game is.
  t.lookAt(100 - 1000, 520);
  const at = t.center(mark);
  expect(at.y - 20 >= menu.y + menu.height || at.x + 20 <= menu.x).toBe(true);

  t.lookAt(100, 0);
  expect(opacity()).toBe(0);
});

test("buttons sound as the theme says, once, and silent ones do not", () => {
  const nodes: UiNode[] = [];
  const t = setup(() =>
    Column({ gap: 8 }, [
      (nodes[0] = Box({ onPress() {} }, "A")),
      (nodes[1] = Box({ onPress() {}, pressSound: false }, "B")),
      (nodes[2] = Box({ onPress() {}, pressSound: "buy.mp3" }, "C")),
    ]),
  );
  for (const node of nodes) t.ui.press(node);
  expect(t.silent.played()).toEqual(["click.mp3", "buy.mp3"]);
  t.silent.clear();
  t.ui.focus.move("down");
  t.ui.focus.move("down");
  expect(t.silent.played()).toEqual(["tick.mp3"]);
});

test("auto-reactive planar entity getters resolve Follow and Offscreen", () => {
  let bar!: UiNode;
  let pointer!: UiNode;
  const t = setup((props) => [
    (bar = Follow({ at: () => props.enemy, width: 10, height: 10 })),
    (pointer = Offscreen({ at: () => props.enemy, inset: 20 })),
  ]);
  expect(t.center(bar)).toEqual(t.app.get(Render).worldToScreen(100, 0));
  t.lookAt(-1000, 0);
  expect(t.center(pointer).x).toBeCloseTo(760);
});
