import { describe, expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessRender, requireView2D, Render } from "@takten/render";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import {
  applySplitScreenLayout,
  Camera2D,
  cameraPlugin,
  CameraTarget,
  cameraView,
  computeSplitScreenLayout,
  FovMode,
} from "./index";

function setup(width: number, height: number) {
  const app = buildTestApp(
    createApp({ maxEntities: 32 })
      .use(transformPlugin)
      .use(headlessRender({ size: { width, height, pixelRatio: 1 } }))
      .use(cameraPlugin),
  );
  const { world } = app;
  const render = app.get(Render);
  const spawnCam = (init: Record<string, unknown> = {}) => {
    const cam = world.spawn();
    addTransform(world, cam);
    world.add(cam, Camera2D, init);
    return cam;
  };
  return { app, world, render, spawnCam };
}

describe("Camera2D fovMode and minVisibleWorldSpan", () => {
  test("fovMode 0 (height) keeps world height equal to viewHeight / zoom regardless of viewport width", () => {
    for (const [w, h] of [
      [1280, 720],
      [640, 720],
      [400, 800],
    ] as const) {
      const { app, render, spawnCam } = setup(w, h);
      spawnCam({ viewHeight: 360, zoom: 1.5, fovMode: FovMode.Height });
      app.frame(1 / 60);
      const topLeft = render.screenToWorld(0, 0);
      const bottomRight = render.screenToWorld(w, h);
      expect(bottomRight.y - topLeft.y).toBeCloseTo(360 / 1.5, 9);
    }
  });

  test("fovMode 1 (minSpan) fits both reference height and reference width on narrow split viewports", () => {
    // 2P side-by-side on 1280x720 -> each viewport is 640x720 (8:9), narrower than 16:9.
    const { app, render, spawnCam } = setup(1280, 720);
    spawnCam({
      viewHeight: 720,
      zoom: 1,
      fovMode: FovMode.MinSpan,
      refAspect: 16 / 9,
      viewportWidth: 0.5,
    });
    app.frame(1 / 60);
    const view = requireView2D(render.views[0]!);
    const topLeft = render.screenToWorld(0, 0, view);
    const bottomRight = render.screenToWorld(640, 720, view);
    // Reference width = 720 * (16/9) = 1280 must still fit inside the 640px wide viewport.
    expect(bottomRight.x - topLeft.x).toBeCloseTo(1280, 6);
    expect(bottomRight.y - topLeft.y).toBeCloseTo(1440, 6);

    // On ultrawide 2560x720, height is the tighter span so vertical world span stays 720.
    const wide = setup(2560, 720);
    wide.spawnCam({
      viewHeight: 720,
      zoom: 1,
      fovMode: FovMode.MinSpan,
      refAspect: 16 / 9,
    });
    wide.app.frame(1 / 60);
    const wideTL = wide.render.screenToWorld(0, 0);
    const wideBR = wide.render.screenToWorld(2560, 720);
    expect(wideBR.y - wideTL.y).toBeCloseTo(720, 6);
    expect(wideBR.x - wideTL.x).toBeCloseTo(2560, 6);
  });

  test("fovMode 2 (equalArea) keeps visible world area constant across aspect ratios", () => {
    const viewHeight = 720;
    const refAspect = 16 / 9;
    const expectedArea = viewHeight * viewHeight * refAspect;

    for (const [w, h, vw, vh] of [
      [1280, 720, 1, 1],
      [1280, 720, 0.5, 1],
      [1280, 720, 0.5, 0.5],
      [2560, 1080, 1 / 3, 1],
    ] as const) {
      const { app, render, spawnCam } = setup(w, h);
      spawnCam({
        viewHeight,
        zoom: 1,
        fovMode: FovMode.EqualArea,
        refAspect,
        viewportWidth: vw,
        viewportHeight: vh,
      });
      app.frame(1 / 60);
      const view = requireView2D(render.views[0]!);
      const vpW = w * vw;
      const vpH = h * vh;
      const topLeft = render.screenToWorld(0, 0, view);
      const bottomRight = render.screenToWorld(vpW, vpH, view);
      const worldW = bottomRight.x - topLeft.x;
      const worldH = bottomRight.y - topLeft.y;
      expect(worldW * worldH).toBeCloseTo(expectedArea, 3);
    }
  });

  test("minVisibleWorldSpan clamps effective ppu so narrow or zoomed-in viewports keep flank visibility", () => {
    const { app, render, spawnCam } = setup(1280, 720);
    spawnCam({
      viewHeight: 720,
      zoom: 2,
      fovMode: FovMode.EqualArea,
      refAspect: 16 / 9,
      viewportWidth: 0.5,
      minVisibleWorldSpan: 520,
    });
    app.frame(1 / 60);
    const view = requireView2D(render.views[0]!);
    const topLeft = render.screenToWorld(0, 0, view);
    const bottomRight = render.screenToWorld(640, 720, view);
    const worldW = bottomRight.x - topLeft.x;
    const worldH = bottomRight.y - topLeft.y;
    expect(Math.min(worldW, worldH)).toBeCloseTo(520, 6);
    expect(worldH).toBeCloseTo(585, 6);
  });

  test("invalid fovMode, non-positive/non-finite params throw with entity context", () => {
    const badMode = setup(800, 600);
    const camMode = badMode.spawnCam({ fovMode: 9 });
    expect(() => badMode.app.frame(1 / 60)).toThrow(new RegExp(`entity ${camMode}: .*fovMode`));

    const badAspect = setup(800, 600);
    const camAspect = badAspect.spawnCam({ fovMode: FovMode.EqualArea, refAspect: 0 });
    expect(() => badAspect.app.frame(1 / 60)).toThrow(
      new RegExp(`entity ${camAspect}: .*refAspect`),
    );

    for (const value of [Infinity, -Infinity, NaN]) {
      const infAspect = setup(800, 600);
      const c1 = infAspect.spawnCam({ fovMode: FovMode.MinSpan, refAspect: value });
      expect(() => infAspect.app.frame(1 / 60)).toThrow(new RegExp(`entity ${c1}: .*refAspect`));

      const badSpan = setup(800, 600);
      const c2 = badSpan.spawnCam({ minVisibleWorldSpan: value });
      expect(() => badSpan.app.frame(1 / 60)).toThrow(
        new RegExp(`entity ${c2}: .*minVisibleWorldSpan`),
      );
    }

    const negSpan = setup(800, 600);
    const c3 = negSpan.spawnCam({ minVisibleWorldSpan: -10 });
    expect(() => negSpan.app.frame(1 / 60)).toThrow(
      new RegExp(`entity ${c3}: .*minVisibleWorldSpan`),
    );

    const floatMode = setup(800, 600);
    const camObj = floatMode.world.get(floatMode.spawnCam(), Camera2D);
    expect(() =>
      cameraView(
        { ...camObj, fovMode: 1.5 },
        { x: 0, y: 0, zoom: 1, rotation: 0 },
        { width: 800, height: 600 },
      ),
    ).toThrow(/unknown fovMode/);
  });

  test("Camera2D.group framing with minVisibleWorldSpan > 0 on split viewport keeps targets inside view", () => {
    const { app, world, render, spawnCam } = setup(1280, 720);
    spawnCam({
      viewHeight: 720,
      fovMode: FovMode.Height,
      zoom: 1,
      minZoom: 0.1,
      group: 1,
      minVisibleWorldSpan: 1000,
      viewportWidth: 0.5,
    });
    const leftTarget = world.spawn();
    addTransform(world, leftTarget, { x: -640, y: 0 });
    world.add(leftTarget, CameraTarget, { group: 1, weight: 1, radius: 0 });
    const rightTarget = world.spawn();
    addTransform(world, rightTarget, { x: 640, y: 0 });
    world.add(rightTarget, CameraTarget, { group: 1, weight: 1, radius: 0 });

    app.frame(1 / 60);
    const view = requireView2D(render.views[0]!);
    const leftScreen = render.worldToScreen(-640, 0, view);
    const rightScreen = render.worldToScreen(640, 0, view);
    expect(leftScreen.x).toBeGreaterThanOrEqual(-1e-6);
    expect(rightScreen.x).toBeLessThanOrEqual(640 + 1e-6);
  });

  test("0 or negative canvas sizes and extreme aspect ratios produce finite View2D without NaN", () => {
    const { world, spawnCam } = setup(800, 600);
    const camEntity = spawnCam({ viewHeight: 360, fovMode: FovMode.EqualArea, refAspect: 16 / 9 });
    const cam = world.get(camEntity, Camera2D);

    for (const size of [
      { width: 0, height: 600 },
      { width: -100, height: 600 },
      { width: 800, height: 0 },
      { width: 800, height: -50 },
    ]) {
      const view = cameraView(cam, { x: 10, y: 20, zoom: 1, rotation: 0 }, size);
      expect(Number.isFinite(view.matrix.a)).toBe(true);
      expect(Number.isFinite(view.matrix.tx)).toBe(true);
      expect(Number.isFinite(view.matrix.ty)).toBe(true);
      expect(view.matrix.a).toBeGreaterThan(0);
    }

    const negApp = setup(-100, 600);
    negApp.spawnCam({ fovMode: FovMode.EqualArea, viewHeight: 360 });
    const initialViews = negApp.render.views;
    negApp.app.frame(1 / 60);
    expect(negApp.render.views).toBe(initialViews);

    const extreme = cameraView(
      cam,
      { x: 0, y: 0, zoom: 1, rotation: 0 },
      { width: 32000, height: 100 },
    );
    expect(Number.isFinite(extreme.matrix.a)).toBe(true);
    expect(extreme.matrix.a).toBeGreaterThan(0);
  });
});

describe("computeSplitScreenLayout & applySplitScreenLayout", () => {
  test("1P returns single full-canvas viewport with no infoPanel or dividers", () => {
    const layout = computeSplitScreenLayout(1, 1280, 720);
    expect(layout.viewports).toEqual([[0, 0, 1, 1]]);
    expect(layout.infoPanel).toBeUndefined();
    expect(layout.dividers).toEqual([]);
  });

  test("2P splits side-by-side when aspect >= 1.25 and stacked when aspect < 1.25", () => {
    const wide = computeSplitScreenLayout(2, 1280, 720);
    expect(wide.viewports).toEqual([
      [0, 0, 0.5, 1],
      [0.5, 0, 0.5, 1],
    ]);
    expect(wide.infoPanel).toBeUndefined();
    expect(wide.dividers).toEqual([{ x1: 0.5, y1: 0, x2: 0.5, y2: 1 }]);

    const boundary = computeSplitScreenLayout(2, 1000, 800);
    expect(boundary.viewports).toEqual([
      [0, 0, 0.5, 1],
      [0.5, 0, 0.5, 1],
    ]);

    const portrait = computeSplitScreenLayout(2, 720, 1280);
    expect(portrait.viewports).toEqual([
      [0, 0, 1, 0.5],
      [0, 0.5, 1, 0.5],
    ]);
    expect(portrait.infoPanel).toBeUndefined();
    expect(portrait.dividers).toEqual([{ x1: 0, y1: 0.5, x2: 1, y2: 0.5 }]);
  });

  test("3P uses 2+1 quadrants + tactical infoPanel below aspect 2.2, and 3 columns at >= 2.2", () => {
    for (const [w, h] of [
      [1280, 720],
      [1600, 1000],
      [1024, 768],
      [800, 1000],
    ] as const) {
      const quad = computeSplitScreenLayout(3, w, h);
      expect(quad.viewports).toEqual([
        [0, 0, 0.5, 0.5],
        [0.5, 0, 0.5, 0.5],
        [0, 0.5, 0.5, 0.5],
      ]);
      expect(quad.infoPanel).toEqual([0.5, 0.5, 0.5, 0.5]);
      expect(quad.dividers).toEqual([
        { x1: 0.5, y1: 0, x2: 0.5, y2: 1 },
        { x1: 0, y1: 0.5, x2: 1, y2: 0.5 },
      ]);
    }

    const ultrawideBoundary = computeSplitScreenLayout(3, 2200, 1000);
    expect(ultrawideBoundary.aspect).toBeCloseTo(2.2, 9);
    expect(ultrawideBoundary.infoPanel).toBeUndefined();
    expect(ultrawideBoundary.viewports).toHaveLength(3);

    const ultrawide = computeSplitScreenLayout(3, 2560, 1080);
    expect(ultrawide.infoPanel).toBeUndefined();
    expect(ultrawide.viewports).toHaveLength(3);
    expect(ultrawide.viewports[0]![0]).toBeCloseTo(0, 9);
    expect(ultrawide.viewports[1]![0]).toBeCloseTo(1 / 3, 9);
    expect(ultrawide.viewports[2]![0]).toBeCloseTo(2 / 3, 9);
    for (const vp of ultrawide.viewports) {
      expect(vp[1]).toBe(0);
      expect(vp[2]).toBeCloseTo(1 / 3, 9);
      expect(vp[3]).toBe(1);
    }
    expect(ultrawide.dividers).toHaveLength(2);
    expect(ultrawide.dividers[0]!.x1).toBeCloseTo(1 / 3, 9);
    expect(ultrawide.dividers[1]!.x1).toBeCloseTo(2 / 3, 9);
  });

  test("4P produces 2x2 quadrants with cross dividers and no infoPanel", () => {
    const layout = computeSplitScreenLayout(4, 1280, 720);
    expect(layout.viewports).toEqual([
      [0, 0, 0.5, 0.5],
      [0.5, 0, 0.5, 0.5],
      [0, 0.5, 0.5, 0.5],
      [0.5, 0.5, 0.5, 0.5],
    ]);
    expect(layout.infoPanel).toBeUndefined();
    expect(layout.dividers).toEqual([
      { x1: 0.5, y1: 0, x2: 0.5, y2: 1 },
      { x1: 0, y1: 0.5, x2: 1, y2: 0.5 },
    ]);
  });

  test("rejects invalid playerCount, canvas dimensions, and non-finite thresholds", () => {
    expect(() => computeSplitScreenLayout(0 as 1, 1280, 720)).toThrow(/playerCount/);
    expect(() => computeSplitScreenLayout(5 as 4, 1280, 720)).toThrow(/playerCount/);
    expect(() => computeSplitScreenLayout(2, 0, 720)).toThrow(/canvasWidth/);
    expect(() => computeSplitScreenLayout(2, 1280, -10)).toThrow(/canvasHeight/);
    expect(() =>
      computeSplitScreenLayout(2, 1280, 720, {
        horizontalThreshold: Infinity,
        ultrawideThreshold: Infinity,
      }),
    ).toThrow(/horizontalThreshold/);
    expect(() => computeSplitScreenLayout(3, 1280, 720, { ultrawideThreshold: Infinity })).toThrow(
      /ultrawideThreshold/,
    );
    expect(() => computeSplitScreenLayout(3, 1280, 720, { ultrawideThreshold: NaN })).toThrow(
      /ultrawideThreshold/,
    );
  });

  test("applySplitScreenLayout writes viewport rectangles atomically without altering order", () => {
    const { app, world, render, spawnCam } = setup(1280, 720);
    const cam1 = spawnCam({ order: 10, clearColor: 0x111111 });
    const cam2 = spawnCam({ order: 20, clearColor: 0x222222 });
    const cam3 = spawnCam({ order: 30, clearColor: 0x333333 });
    world.setField(cam1, Transform2D, "x", 100);
    world.setField(cam2, Transform2D, "x", 200);
    world.setField(cam3, Transform2D, "x", 300);

    const notACam = world.spawn();
    expect(() =>
      applySplitScreenLayout(world, [cam1, notACam], computeSplitScreenLayout(2, 1280, 720)),
    ).toThrow(/has no Camera2D/);
    expect(world.getField(cam1, Camera2D, "viewportWidth")).toBe(1);

    expect(() =>
      applySplitScreenLayout(
        world,
        [cam1, cam2],
        [
          [0, 0, 0.5, 1],
          [0.5, 0, Infinity, 1],
        ],
      ),
    ).toThrow(/finite width > 0/);
    expect(world.getField(cam1, Camera2D, "viewportWidth")).toBe(1);

    const layout = computeSplitScreenLayout(3, 1280, 720);
    applySplitScreenLayout(world, [cam1, cam2, cam3], layout);

    expect(world.getField(cam1, Camera2D, "order")).toBe(10);
    expect(world.getField(cam2, Camera2D, "viewportX")).toBe(0.5);
    expect(world.getField(cam3, Camera2D, "viewportY")).toBe(0.5);

    app.frame(1 / 60);
    expect(render.views.map((v) => v.viewport)).toEqual([
      { x: 0, y: 0, width: 640, height: 360 },
      { x: 640, y: 0, width: 640, height: 360 },
      { x: 0, y: 360, width: 640, height: 360 },
    ]);

    expect(() => applySplitScreenLayout(world, [cam1, cam2], layout)).toThrow(/expected 3 cameras/);
  });
});
