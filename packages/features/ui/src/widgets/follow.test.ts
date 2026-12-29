import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { affine3D } from "@takten/math";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render, view3D } from "@takten/render";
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
  onCleanup,
  Show,
  signal,
  UiApi,
  uiPlugin,
  useUi,
  type PointerState,
  type ReadSignal,
  type UiChild,
  type UiNode,
} from "../index";
import { setPlaced } from "../compose";

const STEP = 1 / 60;
const WARMUP = 30;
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
  for (let i = 0; i < WARMUP; i++) frame();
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
  return { app, ui, platform, world, enemy, camera, silent, frame, lookAt, center };
}

test("screen points track a moving anchor in UI units under a transformed parent", () => {
  const point = { x: 100, y: 60 };
  let label!: UiNode;
  let evaluations = 0;
  const t = setup(() =>
    Box(
      { x: 13, y: 9, scale: 1.5, width: 180, height: 100 },
      (label = Follow({
        space: "screen",
        at: () => point,
        origin: { x: 0.25, y: 1 },
        width: () => {
          evaluations++;
          return 40;
        },
        height: 16,
      })),
    ),
  );
  const initial = evaluations;
  for (let i = 0; i < 30; i++) {
    point.x += 0.75;
    point.y += 0.5;
    t.frame();
    const rect = t.ui.rectOf(label);
    expect(rect.x + rect.width / 4).toBeCloseTo(point.x, 5);
    expect(rect.y + rect.height).toBeCloseTo(point.y, 5);
    expect(t.ui.lastPlacements).toBe(0);
  }
  expect(evaluations).toBe(initial);
});

test("a lost screen point drops hits until the follower is placed again", () => {
  let point: { x: number; y: number } | undefined = { x: 60, y: 80 };
  let button!: UiNode;
  const t = setup(() =>
    Follow(
      { space: "screen", at: () => point },
      (button = Box({ hit: "block", width: 16, height: 16 })),
    ),
  );
  expect(t.center(button)).toEqual({ x: 120, y: 160 });
  expect(t.ui.hitTest(120, 160)).toBe(button);
  for (const lost of [undefined, { x: NaN, y: 80 }, { x: 60, y: Infinity }]) {
    point = lost;
    t.frame();
    expect(t.ui.hitTest(120, 160)).toBeUndefined();
    point = { x: 60, y: 80 };
    t.frame();
    expect(t.ui.hitTest(120, 160)).toBe(button);
  }
  point = { x: 160, y: 80 };
  t.frame();
  expect(t.ui.hitTest(120, 160)).toBeUndefined();
  expect(t.ui.hitTest(320, 160)).toBe(button);
});

test("a moving parent and a nested follower use the current frame for hits and hover", () => {
  let parent!: UiNode;
  let marker!: UiNode;
  const outer = { x: 120, y: 60 };
  const inner = { x: 60, y: 80 };
  let reads = 0;
  const t = setup(
    () =>
      (parent = Box(
        { width: 200, height: 120 },
        Follow(
          { space: "screen", width: 100, height: 100, at: () => outer },
          (marker = Follow({
            space: "screen",
            width: 10,
            height: 10,
            hit: "block",
            at: () => {
              reads++;
              return inner;
            },
          })),
        ),
      )),
  );
  t.platform.input.emit({
    type: "pointermove",
    id: 1,
    pointerType: "mouse",
    x: 120,
    y: 160,
    buttons: 0,
  });
  parent.animate({ x: [0, 120] }, { duration: 0.1, ease: "linear" });
  const before = reads;
  for (let i = 1; i <= 6; i++) {
    outer.x += 8;
    inner.x += 0.5;
    t.frame();
    expect(t.center(marker).x).toBeCloseTo(120 + i, 5);
    expect(t.ui.hitTest(120 + i, 160)).toBe(marker);
    expect(t.ui.pointer.hoveredNode).toBe(marker);
    expect(reads - before).toBe(i);
    expect(t.ui.lastPlacements).toBe(0);
  }
  inner.x += 40;
  t.frame();
  expect(t.ui.hitTest(120, 160)).toBeUndefined();
  expect(t.ui.pointer.hoveredNode).toBeUndefined();
});

test("placement and hover transforms keep the sampled bottom edge under a resting mouse", () => {
  let parent!: UiNode;
  let marker!: UiNode;
  const point = { x: 100, y: 120 };
  let placed = 0;
  let reads = 0;
  const t = setup(() => {
    onCleanup(
      useUi().onPlace(() => {
        placed++;
        setPlaced(parent, { x: point.x - 100 });
      }),
    );
    return (parent = Box(
      { width: 200, height: 160 },
      (marker = Follow({
        space: "screen",
        origin: { x: 0.5, y: 1 },
        width: 40,
        height: 40,
        hoverStyle: { scale: 1.5 },
        transition: "none",
        at: () => {
          reads++;
          return point;
        },
      })),
    ));
  });
  t.platform.input.emit({
    type: "pointermove",
    id: 1,
    pointerType: "mouse",
    buttons: 0,
    x: 440,
    y: 210,
  });
  point.x = 220;
  t.frame();
  const r = t.ui.rectOf(marker);
  expect([r.x + r.width / 2, r.y + r.height, r.height]).toEqual([220, 120, 60]);
  expect([reads, placed, t.ui.lastPlacements]).toEqual([WARMUP + 1, WARMUP + 1, 0]);
});

test("a shared element flies from the original while a nested follower stays on its point", () => {
  const open = signal(false);
  const card = {
    width: 20,
    height: 20,
    sharedId: "card",
    hit: "block",
    enter: false,
    transition: "fast",
  } as const;
  let next!: UiNode;
  let marker!: UiNode;
  let badge!: UiNode;
  const icon = { ...card, sharedId: "badge", position: "absolute", width: 6, height: 6 } as const;
  const t = setup(() => [
    Box({ ...card, position: "absolute", left: 50, top: 50 }),
    Box({ ...icon, left: 317, top: 142 }),
    Show(open, () =>
      Follow(
        { space: "screen", at: { x: 220, y: 100 } },
        (next = Box(
          card,
          (marker = Follow(
            { space: "screen", at: { x: 100, y: 70 }, width: 10, height: 10, hit: "block" },
            (badge = Box({ ...icon, left: 30, top: 10 })),
          )),
        )),
      ),
    ),
  ]);
  open.set(true);
  t.frame();
  expect(t.center(next)).toEqual({ x: 120, y: 120 });
  expect(t.ui.hitTest(120, 120)?.id).toBe(next.id);
  expect(t.center(badge)).toEqual({ x: 640, y: 290 });
  expect(t.ui.hitTest(640, 290)?.id).toBe(badge.id);
  for (let i = 0; i < 12; i++) {
    expect(t.ui.hitTest(200, 140)?.id).toBe(marker.id);
    t.frame();
    expect(t.ui.lastPlacements).toBe(0);
  }
  expect(t.center(next)).toEqual({ x: 440, y: 200 });
  expect(t.center(badge)).toEqual({ x: 256, y: 156 });
});

test("forwarded screen and spatial properties are read during placement", () => {
  const view = view3D({
    viewport: { x: 0, y: 0, width: 800, height: 400 },
    clearColor: 0,
    pose: affine3D.identity(),
    projection: { kind: "orthographic", height: 10, near: 0.1, far: 100 },
  });
  let world = { x: 0, y: 0, z: -5 };
  let screen: { x: number; y: number } | undefined = { x: 60, y: 60 };
  let show = true;
  let label!: UiNode;
  let cursor!: UiNode;
  let screenReads = 0;
  let worldReads = 0;
  const t = setup(() => [
    (label = Follow({
      space: "3d",
      view: () => view,
      get at() {
        worldReads++;
        return world;
      },
      get visible() {
        return show;
      },
      width: 20,
      height: 20,
      hit: "block",
    })),
    (cursor = Follow({
      space: "screen",
      get at() {
        screenReads++;
        return screen;
      },
      width: 20,
      height: 20,
      hit: "block",
    })),
  ]);
  world = { x: 2, y: 0, z: -5 };
  screen = { x: 120, y: 80 };
  t.frame();
  expect(t.ui.hitTest(480, 200)).toBe(label);
  expect(t.ui.hitTest(240, 160)).toBe(cursor);
  screen = undefined;
  show = false;
  t.frame();
  expect(t.ui.hitTest(480, 200)).toBeUndefined();
  expect(t.ui.hitTest(240, 160)).toBeUndefined();
  screen = { x: 42, y: 24 };
  show = true;
  t.frame();
  expect(t.ui.hitTest(480, 200)).toBe(label);
  expect(t.ui.hitTest(84, 48)).toBe(cursor);
  expect([screenReads, worldReads]).toEqual([WARMUP + 3, WARMUP + 2]);
});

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
  let reads = 0;
  let point: { x: number; y: number } | undefined;
  const t = setup((props) => [
    (bar = Follow({ at: () => props.enemy, width: 10, height: 10 })),
    (pointer = Offscreen({
      at: () => {
        reads++;
        return point ?? props.enemy;
      },
      inset: 20,
    })),
  ]);
  expect(t.center(bar)).toEqual(t.app.get(Render).worldToScreen(100, 0));
  const opacity = () => pointer.children[0]!.paint.opacity;
  // Both fades start on the frame the target crosses the viewport.
  point = { x: -1500, y: 0 };
  t.frame();
  expect(opacity()).toBeGreaterThan(0);
  expect(opacity()).toBeLessThan(1);
  t.frame(0.25);
  expect(opacity()).toBe(1);
  point = undefined;
  t.frame();
  expect(opacity()).toBeGreaterThan(0);
  expect(opacity()).toBeLessThan(1);
  expect(reads).toBe(WARMUP + 3);
  t.lookAt(-1000, 0);
  expect(t.center(pointer).x).toBeCloseTo(760);
});
