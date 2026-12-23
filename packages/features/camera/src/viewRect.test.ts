import { describe, expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { rectContains } from "@takten/math";
import { headlessRender, Render, view2D } from "@takten/render";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import {
  Camera2D,
  cameraPlugin,
  cameraView,
  cameraViewRect,
  cameraWorldRect,
  computeSplitScreenLayout,
  applySplitScreenLayout,
  FovMode,
  LocalCamera,
  renderedViewWorldRect,
  provisionalView2D,
  worldToViewport,
  viewWorldRect,
} from "./index";

const SIZE = { width: 800, height: 600, pixelRatio: 1 };

function setup(size = SIZE) {
  const app = buildTestApp(
    createApp({ seed: 1, stepRate: 60, deterministic: true, rollback: true, maxEntities: 32 })
      .use(transformPlugin)
      .use(headlessRender({ size }))
      .use(cameraPlugin),
  );
  const { world } = app;
  const render = app.get(Render);
  const local = app.get(LocalCamera);
  const spawnCam = (x = 0, y = 0, init: Record<string, unknown> = {}) => {
    const cam = world.spawn();
    addTransform(world, cam, { x, y });
    world.add(cam, Camera2D, init);
    return cam;
  };
  return { app, world, render, local, spawnCam };
}

describe("Camera2D world view rect", () => {
  test("single-camera view rect matches Render.screenToWorld edges and Rect/Bounds contract", () => {
    const { app, world, render, spawnCam } = setup({ width: 1280, height: 720, pixelRatio: 1 });
    const cam = spawnCam(100, -50, { viewHeight: 360 });
    app.step();
    app.frame(1 / 60);

    const fromWorld = cameraWorldRect(world, cam, { width: 1280, height: 720 });
    const fromRendered = renderedViewWorldRect(app)!;
    expect(fromRendered).toBeDefined();

    // 1280x720 with viewHeight=360 -> ppu = 2, so world span is 640 x 360 around (100, -50).
    for (const rect of [fromWorld, fromRendered]) {
      expect(rect.zoom).toBeCloseTo(2, 9);
      expect(rect.rotation).toBe(0);
      expect(rect.minX).toBeCloseTo(-220, 9);
      expect(rect.maxX).toBeCloseTo(420, 9);
      expect(rect.minY).toBeCloseTo(-230, 9);
      expect(rect.maxY).toBeCloseTo(130, 9);
      expect(rect.x).toBeCloseTo(rect.minX, 9);
      expect(rect.y).toBeCloseTo(rect.minY, 9);
      expect(rect.width).toBeCloseTo(640, 9);
      expect(rect.height).toBeCloseTo(360, 9);
      expect(rect.center.x).toBeCloseTo(100, 9);
      expect(rect.center.y).toBeCloseTo(-50, 9);
      expect(rect.screenRect).toEqual({ x: 0, y: 0, width: 1280, height: 720 });

      const tl = render.screenToWorld(0, 0);
      const br = render.screenToWorld(1280, 720);
      expect(rect.minX).toBeCloseTo(tl.x, 9);
      expect(rect.minY).toBeCloseTo(tl.y, 9);
      expect(rect.maxX).toBeCloseTo(br.x, 9);
      expect(rect.maxY).toBeCloseTo(br.y, 9);
      expect(rectContains(rect, 100, -50)).toBe(true);
      expect(rectContains(rect, -221, -50)).toBe(false);
    }
  });

  test("zoomed, offset, and fovMode/minVisibleWorldSpan cameras match rendered projection", () => {
    const { app, world, render, spawnCam } = setup({ width: 640, height: 720, pixelRatio: 1 });
    const cam = spawnCam(200, 100, {
      zoom: 2,
      viewHeight: 720,
      fovMode: FovMode.EqualArea,
      refAspect: 16 / 9,
      minVisibleWorldSpan: 500,
      offsetX: 35,
      offsetY: -15,
    });
    app.step();
    app.frame(1 / 60);

    const simRect = cameraWorldRect(world, cam, { width: 640, height: 720 });
    const renRect = renderedViewWorldRect(app)!;
    const tl = render.screenToWorld(0, 0);
    const br = render.screenToWorld(640, 720);

    expect(simRect.center.x).toBeCloseTo(235, 9);
    expect(simRect.center.y).toBeCloseTo(85, 9);
    expect(Math.min(simRect.width, simRect.height)).toBeCloseTo(500, 6);
    expect(simRect.minX).toBeCloseTo(tl.x, 9);
    expect(simRect.maxX).toBeCloseTo(br.x, 9);
    expect(simRect.minY).toBeCloseTo(tl.y, 9);
    expect(simRect.maxY).toBeCloseTo(br.y, 9);
    expect(renRect.minX).toBeCloseTo(simRect.minX, 9);
    expect(renRect.maxY).toBeCloseTo(simRect.maxY, 9);
  });

  test("rotated camera computes exact oriented corners and axis-aligned bounding rect", () => {
    const angle = Math.PI / 6; // 30 degrees
    const { app, world, render, spawnCam } = setup({ width: 800, height: 600, pixelRatio: 1 });
    const cam = spawnCam(50, 80, { zoom: 2, rotation: angle, offsetX: 10, offsetY: -20 });
    app.step();
    app.frame(1 / 60);

    const simRect = cameraWorldRect(world, cam, SIZE);
    const renRect = renderedViewWorldRect(app)!;

    // Expected axis-aligned extents of 400 x 300 world rect rotated by 30 deg.
    const worldW = 800 / 2;
    const worldH = 600 / 2;
    const expectedWidth = worldW * Math.abs(Math.cos(angle)) + worldH * Math.abs(Math.sin(angle));
    const expectedHeight = worldW * Math.abs(Math.sin(angle)) + worldH * Math.abs(Math.cos(angle));

    expect(simRect.rotation).toBeCloseTo(angle, 9);
    expect(simRect.center.x).toBeCloseTo(60, 9);
    expect(simRect.center.y).toBeCloseTo(60, 9);
    expect(simRect.width).toBeCloseTo(expectedWidth, 9);
    expect(simRect.height).toBeCloseTo(expectedHeight, 9);
    expect(renRect.width).toBeCloseTo(expectedWidth, 9);
    expect(renRect.height).toBeCloseTo(expectedHeight, 9);

    // Every corner must match Render.screenToWorld on the viewport corners.
    const expectedCorners = [
      render.screenToWorld(0, 0),
      render.screenToWorld(800, 0),
      render.screenToWorld(800, 600),
      render.screenToWorld(0, 600),
    ];
    for (let i = 0; i < 4; i++) {
      expect(simRect.corners[i]!.x).toBeCloseTo(expectedCorners[i]!.x, 9);
      expect(simRect.corners[i]!.y).toBeCloseTo(expectedCorners[i]!.y, 9);
    }
  });

  test("HUD/safe-area screen insets and worldInsets derive from the exact projection", () => {
    const { app, world, render, local, spawnCam } = setup({
      width: 800,
      height: 600,
      pixelRatio: 1,
    });
    const target = world.spawn();
    addTransform(world, target, { x: 200, y: 150 });
    const cam = spawnCam(200, 150, { zoom: 2 });
    local.show(cam);
    local.follow(target);
    // 60px top HUD bar, 40px bottom bar, 20px left safe-area, 100px right HUD sidebar.
    const insets = { top: 60, right: 100, bottom: 40, left: 20 };
    local.insets = insets;
    app.frame(1 / 60);

    // Target is centered in the free screen region [20..700, 60..560] -> (360, 310).
    const targetScreen = render.worldToScreen(200, 150);
    expect(targetScreen.x).toBeCloseTo(360, 9);
    expect(targetScreen.y).toBeCloseTo(310, 9);

    const safeRect = renderedViewWorldRect(app)!;
    expect(safeRect.screenRect).toEqual({ x: 20, y: 60, width: 680, height: 500 });
    expect(safeRect.center.x).toBeCloseTo(200, 9);
    expect(safeRect.center.y).toBeCloseTo(150, 9);
    expect(safeRect.width).toBeCloseTo(680 / 2, 9);
    expect(safeRect.height).toBeCloseTo(500 / 2, 9);
    expect(safeRect.minX).toBeCloseTo(200 - 170, 9);
    expect(safeRect.maxX).toBeCloseTo(200 + 170, 9);
    expect(safeRect.minY).toBeCloseTo(150 - 125, 9);
    expect(safeRect.maxY).toBeCloseTo(150 + 125, 9);

    // safeArea: false returns the full viewport world rect while preserving the HUD-framed center.
    const fullRect = renderedViewWorldRect(app, { safeArea: false })!;
    expect(fullRect.screenRect).toEqual({ x: 0, y: 0, width: 800, height: 600 });
    expect(fullRect.width).toBeCloseTo(400, 9);
    expect(fullRect.height).toBeCloseTo(300, 9);
    expect(fullRect.minX).toBeCloseTo(safeRect.minX - 20 / 2, 9);
    expect(fullRect.maxX).toBeCloseTo(safeRect.maxX + 100 / 2, 9);
    expect(fullRect.minY).toBeCloseTo(safeRect.minY - 60 / 2, 9);
    expect(fullRect.maxY).toBeCloseTo(safeRect.maxY + 40 / 2, 9);

    // worldInsets shrink inward in world units along camera axes (even with rotation).
    const padded = renderedViewWorldRect(app, {
      worldInsets: { left: 10, right: 15, top: 5, bottom: 20 },
    })!;
    expect(padded.minX).toBeCloseTo(safeRect.minX + 10, 9);
    expect(padded.maxX).toBeCloseTo(safeRect.maxX - 15, 9);
    expect(padded.minY).toBeCloseTo(safeRect.minY + 5, 9);
    expect(padded.maxY).toBeCloseTo(safeRect.maxY - 20, 9);
  });

  test("split-screen viewports clip canvas insets via freeEdges and apply per-camera viewportInsets", () => {
    const { app, world, local, spawnCam } = setup({ width: 800, height: 600, pixelRatio: 1 });
    const camLeft = spawnCam(0, 0, { order: 0 });
    const camRight = spawnCam(1000, 0, { order: 1 });
    applySplitScreenLayout(world, [camLeft, camRight], computeSplitScreenLayout(2, 800, 600));
    local.show([camLeft, camRight]);
    local.insets = { top: 40, right: 0, bottom: 0, left: 30 };
    local.setInsets({ top: 0, right: 20, bottom: 50, left: 0 }, camRight);
    app.step();
    app.frame(1 / 60);

    const leftRect = renderedViewWorldRect(app, { camera: camLeft })!;
    const rightRect = renderedViewWorldRect(app, { camera: camRight })!;
    const simRight = cameraWorldRect(
      world,
      camRight,
      { width: 800, height: 600 },
      { insets: local.insets, viewportInsets: local.getInsets(camRight) },
    );

    // Canvas left=30 applies only to left viewport [0..400]; right viewport starts at x=400.
    expect(leftRect.screenRect).toEqual({ x: 30, y: 40, width: 370, height: 560 });
    expect(rightRect.screenRect).toEqual({ x: 400, y: 40, width: 380, height: 510 });
    expect(rightRect).toEqual(simRight);
  });

  test("bounded cameras and insetsCoverOutside match cameraView clamping", () => {
    const size = { width: 400, height: 300 };
    const { world, spawnCam } = setup({ ...size, pixelRatio: 1 });
    const cam = spawnCam(0, -1000, {
      bounded: true,
      minX: -1000,
      minY: -1000,
      maxX: 1000,
      maxY: 1000,
    });

    const covered = cameraWorldRect(world, cam, size, {
      insets: { top: 60 },
      insetsCoverOutside: false,
      safeArea: false,
    });
    expect(covered.minY).toBeCloseTo(-1000, 9);

    const uncovered = cameraWorldRect(world, cam, size, {
      insets: { top: 60 },
      insetsCoverOutside: true,
    });
    // The free region below the 60px top HUD starts exactly at map edge minY = -1000.
    expect(uncovered.minY).toBeCloseTo(-1000, 9);
    expect(uncovered.screenRect).toEqual({ x: 0, y: 60, width: 400, height: 240 });
  });

  test("empty or over-inset viewports collapse without negative dimensions and invalid inputs fail clearly", () => {
    const view = view2D({
      x: 10,
      y: 20,
      zoom: 2,
      rotation: 0,
      viewport: { x: 0, y: 0, width: 100, height: 80 },
      clearColor: 0,
    });
    const collapsed = viewWorldRect(view, { insets: { left: 80, right: 80, top: 50, bottom: 50 } });
    expect(collapsed.width).toBe(0);
    expect(collapsed.height).toBe(0);
    expect(collapsed.screenRect.width).toBe(0);
    expect(collapsed.screenRect.height).toBe(0);
    expect(collapsed.center.x).toBeCloseTo(10, 9);
    expect(collapsed.center.y).toBeCloseTo(20, 9);

    // Asymmetric over-insets stay clamped inside view.viewport rather than overshooting its edges.
    const asymmetricLeftTop = viewWorldRect(view, { insets: { left: 500, top: 300 } });
    expect(asymmetricLeftTop.screenRect).toEqual({ x: 100, y: 80, width: 0, height: 0 });
    expect(asymmetricLeftTop.width).toBe(0);
    expect(asymmetricLeftTop.height).toBe(0);
    expect(asymmetricLeftTop.center.x).toBeCloseTo(10 + 50 / 2, 9);
    expect(asymmetricLeftTop.center.y).toBeCloseTo(20 + 40 / 2, 9);

    const asymmetricRightBottom = viewWorldRect(view, { insets: { right: 500, bottom: 300 } });
    expect(asymmetricRightBottom.screenRect).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(asymmetricRightBottom.center.x).toBeCloseTo(10 - 50 / 2, 9);
    expect(asymmetricRightBottom.center.y).toBeCloseTo(20 - 40 / 2, 9);

    expect(() => viewWorldRect(view, { insets: { left: -1 } })).toThrow(/insets\.left/);
    expect(() => viewWorldRect(view, { worldInsets: { top: Number.NaN } })).toThrow(
      /worldInsets\.top/,
    );

    const { app, world, spawnCam } = setup();
    const cam = spawnCam();
    // Before frame(), Render exposes the default view, while cam itself has not been rendered yet.
    expect(renderedViewWorldRect(app)).toBeDefined();
    expect(renderedViewWorldRect(app, { camera: cam })).toBeUndefined();

    const simOnlyApp = buildTestApp(
      createApp({ maxEntities: 8 }).use(transformPlugin).use(cameraPlugin),
    );
    expect(renderedViewWorldRect(simOnlyApp)).toBeUndefined();

    const noCam = world.spawn();
    addTransform(world, noCam);
    expect(() => cameraWorldRect(world, noCam, SIZE)).toThrow(/has no Camera2D/);

    const noTransform = world.spawn();
    world.add(noTransform, Camera2D);
    expect(() => cameraWorldRect(world, noTransform, SIZE)).toThrow(/has no Transform2D/);
  });

  test("deterministic simulation: cameraWorldRect is identical across separate runs with same seed", () => {
    const run = () => {
      const { app, world, spawnCam } = setup({ width: 800, height: 600, pixelRatio: 1 });
      const cam = spawnCam(0, 0, { zoom: 1.5, rotation: 0.25, offsetX: 12, offsetY: -8 });
      const rects = [];
      for (let i = 0; i < 10; i++) {
        world.set(cam, Transform2D, { x: i * 15, y: -i * 5 });
        app.step();
        rects.push(cameraWorldRect(world, cam, SIZE, { insets: { top: 48, bottom: 24 } }));
      }
      return { hash: world.stateHash(), rects };
    };
    expect(run()).toEqual(run());
  });

  test("cameraViewRect directly delegates to cameraView", () => {
    const { world, spawnCam } = setup();
    const cam = world.get(spawnCam(0, 0, { viewHeight: 360 }), Camera2D);
    const pose = { x: 40, y: -20, zoom: 1.5, rotation: 0.1 };
    const insets = { top: 30, right: 0, bottom: 0, left: 0 };
    const view = cameraView(cam, pose, SIZE, { insets });
    const viaView = viewWorldRect(view, { insets, canvasSize: SIZE });
    const viaHelper = cameraViewRect(cam, pose, SIZE, { insets });
    expect(viaHelper).toEqual(viaView);
  });
});

test("a rotated provisional split matches the first display through the same bounds and insets", () => {
  const { app, world, spawnCam, render, local } = setup();
  const camera = spawnCam(100, 200, {
    rotation: Math.PI / 3,
    viewportX: 0.5,
    viewportWidth: 0.5,
    zoom: 2,
    bounded: true,
    minX: -50,
    minY: -60,
    maxX: 1000,
    maxY: 1200,
  });
  local.insets = { left: 50, top: 20, bottom: 5, right: 4 };
  local.setInsets({ left: 15, top: 0, right: 16, bottom: 0 }, camera);
  const pose = { x: 100, y: 200, rotation: Math.PI / 3, zoom: 2 };
  const before = provisionalView2D(world, camera, pose, SIZE, local);
  expect(renderedViewWorldRect(app, { world, camera })).toBeUndefined();
  app.frame(0);
  const point = render.worldToScreen(130, 190);
  expect(worldToViewport(before, 130, 190)).toEqual({ x: point.x - 400, y: point.y });
  expect(
    viewWorldRect(before, {
      canvasSize: SIZE,
      insets: local.insets,
      viewportInsets: local.getInsets(camera),
    }).corners,
  ).toEqual(renderedViewWorldRect(app, { world, camera })!.corners);
});
