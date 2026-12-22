import { describe, expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import { defineLayers, headlessRender, Render, view2D, view3D } from "./index";

describe("views", () => {
  const view = view2D({
    x: 120,
    y: -40,
    zoom: 2.5,
    rotation: 0.7,
    viewport: { x: 400, y: 100, width: 300, height: 200 },
    clearColor: 0,
  });

  test("screen to world and back is the identity for a rotated, zoomed, offset view", () => {
    const render = buildTestApp(createApp().use(headlessRender())).get(Render);
    const world = render.screenToWorld(437, 251, view);
    const screen = render.worldToScreen(world.x, world.y, view);
    expect(screen.x).toBeCloseTo(437, 9);
    expect(screen.y).toBeCloseTo(251, 9);
  });

  test("the camera position is in the centre of its viewport, and turning it clockwise turns the world back", () => {
    const render = buildTestApp(createApp().use(headlessRender())).get(Render);
    expect(render.worldToScreen(120, -40, view).x).toBeCloseTo(550, 9);
    expect(render.worldToScreen(120, -40, view).y).toBeCloseTo(200, 9);
    const turned = view2D({
      x: 0,
      y: 0,
      zoom: 2,
      rotation: Math.PI / 2,
      viewport: { x: 0, y: 0, width: 100, height: 100 },
      clearColor: 0,
    });
    // World +y is to the right of a camera whose "up" points along world +x.
    const p = render.worldToScreen(0, 10, turned);
    expect(p.x).toBeCloseTo(70, 9);
    expect(p.y).toBeCloseTo(50, 9);
  });

  test("without a camera the world origin is in the middle of the canvas, also after a resize", () => {
    const render = buildTestApp(createApp().use(headlessRender())).get(Render);
    render.resize(800, 600, 2);
    expect(render.screenToWorld(400, 300)).toEqual({ x: 0, y: 0 });
    expect(render.screenToWorld(0, 0)).toEqual({ x: -400, y: -300 });
  });

  test("a 3D primary requires an explicit planar inset for affine conversion", () => {
    const render = buildTestApp(createApp().use(headlessRender())).get(Render);
    const main = view3D({
      pose: { ...affine3D.identity(), m23: 5 },
      projection: { kind: "perspective", fovY: Math.PI / 3, near: 0.1, far: 100 },
      viewport: render.views[0]!.viewport,
      clearColor: 0,
    });
    render.setViews([main, view]);
    expect(() => render.screenToWorld(0, 0)).toThrow(`camera ${main.camera}`);
    expect(() => render.worldToScreen(0, 0)).toThrow("project3D");
    const point = render.screenToWorld(500, 200, view);
    expect(render.worldToScreen(point.x, point.y, view).x).toBeCloseTo(500, 10);
    expect(() => {
      // @ts-expect-error A canvas view must be narrowed before affine conversion.
      render.screenToWorld(0, 0, render.views[0]);
    }).toThrow("screenRay3D");
  });
});

test("two apps built from one builder do not share a renderer", () => {
  const builder = createApp().use(headlessRender());
  const a = buildTestApp(builder).get(Render);
  const b = buildTestApp(builder).get(Render);
  a.resize(300, 200, 1);
  expect(a.size.width).toBe(300);
  expect(b.size.width).toBe(1280);
});

test("layers keep their order, and a world layer cannot be above a screen layer", () => {
  const layers = defineLayers("ground", "actors", { name: "hud", space: "screen" });
  expect(layers.index("actors")).toBe(1);
  expect(() => layers.index("sky")).toThrow('"sky"');
  expect(() => defineLayers({ name: "hud", space: "screen" }, "ground")).toThrow('"ground"');
  expect(defineLayers({ name: "actors", sort: "y" }).defs).toEqual([
    { name: "actors", space: "world", sort: "y" },
  ]);
  expect(() =>
    defineLayers({ name: "hud", space: "screen" }, { name: "actors", sort: "y" }),
  ).toThrow('"actors" comes after a screen layer');
  const names = { name: "names", space: "world", fullResolution: true } as const;
  expect(() => defineLayers(names, "ground")).toThrow(
    '"ground" comes after a full-resolution layer',
  );
});

test("setScreenLayerTransform validates finiteness and invertibility and resets cleanly", () => {
  const render = buildTestApp(createApp().use(headlessRender())).get(Render);
  expect(render.screenLayerTransform).toBeUndefined();

  const valid = { a: 0.5, b: 0, c: 0, d: 0.5, tx: -120, ty: 45 };
  render.setScreenLayerTransform?.(valid);
  expect(render.screenLayerTransform).toEqual(valid);

  for (const invalid of [
    { a: 0, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    { a: 1, b: 2, c: 2, d: 4, tx: 10, ty: 20 },
    { a: Number.NaN, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    { a: 1, b: 0, c: 0, d: Number.POSITIVE_INFINITY, tx: 0, ty: 0 },
    { a: 1, b: 0, c: 0, d: 1, tx: Number.NEGATIVE_INFINITY, ty: 0 },
    { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: Number.NaN },
  ]) {
    expect(() => render.setScreenLayerTransform?.(invalid)).toThrow(
      /screenLayerTransform must be finite and invertible/,
    );
  }
  // Failed validation leaves the previous valid transform intact.
  expect(render.screenLayerTransform).toEqual(valid);

  render.setScreenLayerTransform?.(undefined);
  expect(render.screenLayerTransform).toBeUndefined();
});
