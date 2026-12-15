import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { EntityId } from "@takten/ecs";
import type { Rect } from "@takten/math";
import type { SafeArea, Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render } from "@takten/render";
import { textPlugin } from "@takten/text";
import { addTransform, transformPlugin } from "@takten/transform";

import {
  Box,
  intersectLocalSafeArea,
  Row,
  Show,
  signal,
  Text,
  UiApi,
  uiPlugin,
  useLocalSafeArea,
  ViewportHud,
  type UiChild,
  type UiNode,
} from "../index";

const STEP = 1 / 60;

describe("intersectLocalSafeArea", () => {
  const screen = { width: 800, height: 600 };
  const notch: SafeArea = { top: 24, right: 16, bottom: 20, left: 44 };
  const capsule: Rect = { x: 690, y: 8, width: 87, height: 32 };

  test("1P full screen applies full safeArea and clears top-right capsule", () => {
    const local = intersectLocalSafeArea({ x: 0, y: 0, width: 800, height: 600 }, screen, notch, [
      capsule,
    ]);
    expect(local).toEqual({ top: 40, right: 16, bottom: 20, left: 44 });
  });

  test("2P left/right split gives left viewport only left/top/bottom and right viewport capsule + right", () => {
    const left = intersectLocalSafeArea({ x: 0, y: 0, width: 400, height: 600 }, screen, notch, [
      capsule,
    ]);
    const right = intersectLocalSafeArea({ x: 400, y: 0, width: 400, height: 600 }, screen, notch, [
      capsule,
    ]);
    expect(left).toEqual({ top: 24, right: 0, bottom: 20, left: 44 });
    expect(right).toEqual({ top: 40, right: 16, bottom: 20, left: 0 });
  });

  test("2P top/bottom split isolates top notch/capsule from bottom viewport", () => {
    const top = intersectLocalSafeArea({ x: 0, y: 0, width: 800, height: 300 }, screen, notch, [
      capsule,
    ]);
    const bottom = intersectLocalSafeArea(
      { x: 0, y: 300, width: 800, height: 300 },
      screen,
      notch,
      [capsule],
    );
    expect(top).toEqual({ top: 40, right: 16, bottom: 0, left: 44 });
    expect(bottom).toEqual({ top: 0, right: 16, bottom: 20, left: 44 });
  });

  test("3P 2+1 and 3-column splits isolate edge insets per viewport", () => {
    const twoPlusOne = [
      intersectLocalSafeArea({ x: 0, y: 0, width: 400, height: 300 }, screen, notch, [capsule]),
      intersectLocalSafeArea({ x: 400, y: 0, width: 400, height: 300 }, screen, notch, [capsule]),
      intersectLocalSafeArea({ x: 0, y: 300, width: 800, height: 300 }, screen, notch, [capsule]),
    ];
    expect(twoPlusOne).toEqual([
      { top: 24, right: 0, bottom: 0, left: 44 },
      { top: 40, right: 16, bottom: 0, left: 0 },
      { top: 0, right: 16, bottom: 20, left: 44 },
    ]);

    const w3 = 800 / 3;
    const threeCol = [
      intersectLocalSafeArea({ x: 0, y: 0, width: w3, height: 600 }, screen, notch, [capsule]),
      intersectLocalSafeArea({ x: w3, y: 0, width: w3, height: 600 }, screen, notch, [capsule]),
      intersectLocalSafeArea({ x: w3 * 2, y: 0, width: w3, height: 600 }, screen, notch, [capsule]),
    ];
    expect(threeCol[0]).toEqual({ top: 24, right: 0, bottom: 20, left: 44 });
    expect(threeCol[1]).toEqual({ top: 24, right: 0, bottom: 20, left: 0 });
    expect(threeCol[2]).toEqual({ top: 40, right: 16, bottom: 20, left: 0 });
  });

  test("4P 2x2 split isolates P1 notch, P2 capsule, and gives P3/P4 zero top/capsule inset", () => {
    const p1 = intersectLocalSafeArea({ x: 0, y: 0, width: 400, height: 300 }, screen, notch, [
      capsule,
    ]);
    const p2 = intersectLocalSafeArea({ x: 400, y: 0, width: 400, height: 300 }, screen, notch, [
      capsule,
    ]);
    const p3 = intersectLocalSafeArea({ x: 0, y: 300, width: 400, height: 300 }, screen, notch, [
      capsule,
    ]);
    const p4 = intersectLocalSafeArea({ x: 400, y: 300, width: 400, height: 300 }, screen, notch, [
      capsule,
    ]);

    expect(p1).toEqual({ top: 24, right: 0, bottom: 0, left: 44 });
    expect(p2).toEqual({ top: 40, right: 16, bottom: 0, left: 0 });
    expect(p3).toEqual({ top: 0, right: 0, bottom: 20, left: 44 });
    expect(p4).toEqual({ top: 0, right: 16, bottom: 20, left: 0 });
  });

  test("clamps partial overlaps and oversized insets within viewport bounds", () => {
    const partial = intersectLocalSafeArea(
      { x: 20, y: 10, width: 770, height: 575 },
      screen,
      notch,
      [capsule],
    );
    expect(partial).toEqual({ top: 30, right: 6, bottom: 5, left: 24 });

    const tiny = intersectLocalSafeArea({ x: 0, y: 0, width: 12, height: 10 }, screen, {
      top: 50,
      right: 50,
      bottom: 50,
      left: 50,
    });
    expect(tiny).toEqual({ top: 10, right: 0, bottom: 0, left: 12 });

    const offscreen = intersectLocalSafeArea(
      { x: 900, y: 0, width: 200, height: 200 },
      screen,
      notch,
      [capsule],
    );
    expect(offscreen).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
  });

  test("guards degenerate, zero-area, negative, and non-finite inputs", () => {
    const cases: readonly Rect[] = [
      { x: 0, y: 0, width: 0, height: 300 },
      { x: 0, y: 0, width: 300, height: 0 },
      { x: 0, y: 0, width: -100, height: 300 },
      { x: Number.NaN, y: 0, width: 200, height: 200 },
      { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 200 },
    ];
    for (const rect of cases) {
      expect(intersectLocalSafeArea(rect, screen, notch, [capsule])).toEqual({
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
      });
    }
    expect(
      intersectLocalSafeArea(
        { x: 0, y: 0, width: 400, height: 300 },
        { width: Number.NaN, height: 600 },
        notch,
      ),
    ).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    expect(
      intersectLocalSafeArea(
        { x: 0, y: 0, width: 400, height: 300 },
        screen,
        { top: -10, right: Number.NaN, bottom: Number.POSITIVE_INFINITY, left: 20 },
        [{ x: 10, y: 10, width: -5, height: 20 }],
      ),
    ).toEqual({ top: 0, right: 0, bottom: 0, left: 20 });
  });
});

function setupHudTest(
  mountView: (ctx: {
    ui: ReturnType<(typeof UiApi)["of"] extends never ? never : () => never> | any;
    cam1: EntityId;
    cam2: EntityId;
  }) => UiChild,
  viewport: Partial<Viewport> = {},
) {
  const platform = headlessForTests({
    viewport: {
      width: 800,
      height: 600,
      safeArea: { top: 24, right: 16, bottom: 20, left: 44 },
      occluded: [{ x: 690, y: 8, width: 87, height: 32 }],
      ...viewport,
    },
  });
  const plugin = uiPlugin({ platform });
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(headlessRender())
      .use(cameraPlugin)
      .use(textPlugin())
      .use(plugin),
  );
  app
    .get(Render)
    .resize(
      platform.getViewport().width,
      platform.getViewport().height,
      platform.getViewport().devicePixelRatio,
    );
  const { world } = app;
  const cam1 = world.spawn();
  addTransform(world, cam1, {});
  world.add(cam1, Camera2D, {
    viewportX: 0,
    viewportY: 0,
    viewportWidth: 0.5,
    viewportHeight: 0.5,
  });

  const cam2 = world.spawn();
  addTransform(world, cam2, {});
  world.add(cam2, Camera2D, {
    viewportX: 0.5,
    viewportY: 0,
    viewportWidth: 0.5,
    viewportHeight: 0.5,
  });

  const ui = app.get(UiApi);
  ui.mount(() => mountView({ ui, cam1, cam2 }), { safeArea: false });
  const frames = (n = 2) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP);
    }
  };
  frames();
  return { app, platform, ui, world, cam1, cam2, frames };
}

describe("ViewportHud", () => {
  test("clips overflow and applies local safe-area insets to flow and absolute children", () => {
    let hud1!: UiNode;
    let hud4!: UiNode;
    let p1Abs!: UiNode;
    let p4Flow!: UiNode;
    let p1Btn!: UiNode;
    let p1Pressed = 0;

    const t = setupHudTest(() => [
      (hud1 = ViewportHud({ viewport: { x: 0, y: 0, width: 400, height: 300 } }, () => [
        (p1Abs = Box({ position: "absolute", top: 0, left: 0, width: 80, height: 30 })),
        (p1Btn = Box(
          {
            position: "absolute",
            left: 320,
            top: 0,
            width: 100,
            height: 40,
            onPress: () => p1Pressed++,
          },
          "Wide",
        )),
      ])),
      (hud4 = ViewportHud({ viewport: { x: 400, y: 300, width: 400, height: 300 } }, (safe) => {
        p4Flow = Row(
          { gap: "sm" },
          Text(() => `${safe().top}:${safe().right}:${safe().bottom}:${safe().left}`),
        );
        return p4Flow;
      })),
    ]);

    expect(hud1.clip).toBe(true);
    expect(t.ui.rectOf(hud1)).toEqual({ x: 0, y: 0, width: 400, height: 300 });
    expect(t.ui.rectOf(hud4)).toEqual({ x: 400, y: 300, width: 400, height: 300 });

    // P1 top-left inset is top: 24, left: 44.
    expect(t.ui.rectOf(p1Abs)).toEqual({ x: 44, y: 24, width: 80, height: 30 });
    // P4 bottom-right inset is top: 0, left: 0 (retains top-left corner of P4 split).
    expect(t.ui.rectOf(p4Flow).x).toBe(400);
    expect(t.ui.rectOf(p4Flow).y).toBe(300);

    // Button overflows hud1's right edge (x = 400): inside hits, outside is clipped.
    expect(t.ui.hitTest(390, 40)?.id).toBe(p1Btn.id);
    expect(t.ui.hitTest(410, 40)).toBeUndefined();
    expect(p1Pressed).toBe(0);
  });

  test("reacts live to viewport signal updates, platform resizes, and useLocalSafeArea", () => {
    const vp = signal<Rect>({ x: 0, y: 0, width: 400, height: 300 });
    let hud!: UiNode;
    let absChild!: UiNode;
    let observedTop = -1;
    let observedLeft = -1;

    function SafeReader(): UiChild {
      const safe = useLocalSafeArea();
      return Box(
        { position: "absolute", top: 0, left: 0, width: 40, height: 20 },
        Text(() => {
          const s = safe();
          observedTop = s.top;
          observedLeft = s.left;
          return `${s.left},${s.top}`;
        }),
      );
    }

    const t = setupHudTest(
      () => (hud = ViewportHud({ viewport: vp }, () => (absChild = SafeReader() as UiNode))),
    );

    expect(t.ui.rectOf(hud)).toEqual({ x: 0, y: 0, width: 400, height: 300 });
    expect(t.ui.rectOf(absChild)).toEqual({ x: 44, y: 24, width: 40, height: 20 });
    expect([observedLeft, observedTop]).toEqual([44, 24]);

    // Move viewport to bottom-right quadrant: notch & capsule no longer intersect it.
    vp.set({ x: 400, y: 300, width: 400, height: 300 });
    t.frames();
    expect(t.ui.rectOf(hud)).toEqual({ x: 400, y: 300, width: 400, height: 300 });
    expect(t.ui.rectOf(absChild)).toEqual({ x: 400, y: 300, width: 40, height: 20 });
    expect([observedLeft, observedTop]).toEqual([0, 0]);

    // Move viewport to top-right quadrant and resize screen: capsule clearance kicks in.
    t.platform.setViewport({
      width: 1000,
      height: 600,
      occluded: [{ x: 890, y: 8, width: 87, height: 32 }],
    });
    vp.set({ x: 500, y: 0, width: 500, height: 300 });
    t.frames();
    expect(t.ui.rectOf(hud)).toEqual({ x: 500, y: 0, width: 500, height: 300 });
    expect(observedTop).toBe(40);
    expect(t.ui.rectOf(absChild).y).toBe(40);
  });

  test("resolves camera EntityId via Render views and updates when Render resizes", () => {
    let hud1!: UiNode;
    let hud2!: UiNode;
    let p2Child!: UiNode;

    const t = setupHudTest(({ cam1, cam2 }) => [
      (hud1 = ViewportHud({ camera: cam1 }, () => Box({ width: 20, height: 20 }))),
      (hud2 = ViewportHud(
        { camera: cam2 },
        () => (p2Child = Box({ position: "absolute", top: 0, right: 0, width: 30, height: 20 })),
      )),
    ]);

    expect(t.ui.rectOf(hud1)).toEqual({ x: 0, y: 0, width: 400, height: 300 });
    expect(t.ui.rectOf(hud2)).toEqual({ x: 400, y: 0, width: 400, height: 300 });
    // P2 gets top-right capsule top: 40 and right: 16.
    expect(t.ui.rectOf(p2Child)).toEqual({ x: 800 - 16 - 30, y: 40, width: 30, height: 20 });

    // Resize render + platform to 1000x800 and move capsule.
    t.platform.setViewport({
      width: 1000,
      height: 800,
      occluded: [{ x: 890, y: 12, width: 87, height: 36 }],
    });
    t.app.get(Render).resize(1000, 800, 1);
    t.frames();

    expect(t.ui.rectOf(hud1)).toEqual({ x: 0, y: 0, width: 500, height: 400 });
    expect(t.ui.rectOf(hud2)).toEqual({ x: 500, y: 0, width: 500, height: 400 });
    expect(t.ui.rectOf(p2Child)).toEqual({ x: 1000 - 16 - 30, y: 48, width: 30, height: 20 });
  });

  test("render callback builds once across safe-area updates and unmounts camera frame listeners cleanly", () => {
    const mounted = signal(true);
    let builds = 0;
    let hud!: UiNode;
    let child!: UiNode;
    let observedTop = -1;

    const t = setupHudTest(({ cam2 }) =>
      Show(
        mounted,
        () =>
          (hud = ViewportHud({ camera: cam2 }, (safe) => {
            builds++;
            // Reading safe() during render-callback setup must not cause rebuilds when safe() updates.
            observedTop = safe().top;
            return (child = Box(
              { width: 40, height: 20 },
              Text(() => {
                observedTop = safe().top;
                return `${safe().top}`;
              }),
            ));
          })),
      ),
    );

    expect(builds).toBe(1);
    expect(observedTop).toBe(40);
    expect(hud.disposed).toBe(false);
    expect(child.disposed).toBe(false);

    // Update capsule & resize: child reactive text updates, subtree is NOT rebuilt or disposed.
    t.platform.setViewport({
      width: 1000,
      height: 800,
      occluded: [{ x: 890, y: 12, width: 87, height: 44 }],
    });
    t.app.get(Render).resize(1000, 800, 1);
    t.frames();

    expect(builds).toBe(1);
    expect(observedTop).toBe(56);
    expect(hud.disposed).toBe(false);
    expect(child.disposed).toBe(false);

    // Unmount ViewportHud: node and frame listener clean up cleanly across subsequent resizes.
    mounted.set(false);
    t.frames();
    expect(hud.disposed).toBe(true);
    expect(child.disposed).toBe(true);

    t.platform.setViewport({
      width: 640,
      height: 480,
      occluded: [],
    });
    t.app.get(Render).resize(640, 480, 1);
    t.frames();
    expect(builds).toBe(1);
    expect(observedTop).toBe(56);
  });
});
