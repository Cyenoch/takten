import { describe, expect, test } from "bun:test";
import { defineComponent, f64, NULL_ENTITY } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessRender, requireView2D, Render, viewAt } from "@takten/render";
import { spawnTilemap, Tilemaps, tilemapPlugin } from "@takten/tilemap";
import { addTransform, DrawnTransforms, Transform2D, transformPlugin } from "@takten/transform";

import { Camera2D, cameraPlugin, CameraShake, LocalCamera, limitToLayer } from "./index";

/** Turns back at step `turnAt`. */
const Path = defineComponent("Path", { speed: f64(0), jitter: f64(0), turnAt: f64(Infinity) });
const SIZE = { width: 400, height: 300, pixelRatio: 1 };

function setup() {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 64 })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(tilemapPlugin())
      .use(headlessRender({ size: SIZE }))
      .use(cameraPlugin)
      .component(Path)
      .system("update", "walk", (a) => {
        const q = a.world.query(Transform2D, Path);
        const [t, path] = q.cursors;
        return (world, dt) => {
          for (let i = 0, n = q.count(); i < n; i++) {
            q.seek(i);
            const speed = world.tick < path.turnAt ? path.speed : -path.speed;
            t.x += speed * dt + (world.tick % 2 === 0 ? path.jitter : -path.jitter);
          }
        };
      }),
  );
  const { world } = app;
  const target = world.spawn();
  addTransform(world, target);
  world.add(target, Path);
  const camera = world.spawn();
  addTransform(world, camera);
  world.add(camera, Camera2D, { follow: target, smoothing: 0.1 });
  const render = app.get(Render);
  return { app, world, target, camera, render, local: app.get(LocalCamera) };
}

type Setup = ReturnType<typeof setup>;

const centre = ({ render }: Setup) => render.screenToWorld(SIZE.width / 2, SIZE.height / 2);

/** Follows in the World, or only on this device. */
const sides = [
  ["in the World", () => {}],
  [
    "on this device",
    ({ world, local, camera, target }: Setup) => {
      world.setField(camera, Camera2D, "follow", NULL_ENTITY);
      local.show(camera);
      local.follow(target);
    },
  ],
] as const;

describe.each(sides)("dead zone, following %s", (_name, choose) => {
  test("the view is still while the target jitters inside it, and makes up only the rest outside", () => {
    const s = setup();
    choose(s);
    s.world.set(s.camera, Camera2D, { deadZoneX: 10, smoothing: 0 });
    s.world.setField(s.target, Path, "jitter", 7);
    for (let i = 0; i < 60; i++) {
      s.app.frame(1 / 144);
      expect(centre(s).x).toBe(0);
    }
    s.world.setField(s.target, Path, "jitter", 0);
    s.world.setField(s.target, Transform2D, "x", 50);
    s.app.frame(2 / 60);
    s.app.frame(2 / 60);
    expect(centre(s).x).toBeCloseTo(40, 9);
  });

  test("the path is the same at 30, 60 and 120 frames per second, also when the target turns back", () => {
    const run = (fps: number) => {
      const s = setup();
      choose(s);
      s.world.set(s.camera, Camera2D, { deadZoneX: 10 });
      s.world.set(s.target, Path, { speed: 137, turnAt: 31 });
      const path: number[] = [];
      for (let i = 1; i <= fps; i++) {
        s.app.frame(1 / fps);
        if (i % (fps / 30) === 0) path.push(centre(s).x);
      }
      return path;
    };
    const path = run(60);
    expect(Math.max(...path)).toBeGreaterThan(40);
    expect(path.at(-1)).toBeLessThan(30);
    for (const fps of [30, 120]) {
      run(fps).forEach((x, i) => expect(x).toBeCloseTo(path[i] as number, 6));
    }
  });
});

test("steps run again after a restore put the camera in exactly the same place", () => {
  const { app, world, target, camera } = setup();
  world.set(camera, Camera2D, { deadZoneX: 10, deadZoneY: 5 });
  world.set(target, Path, { speed: 137, jitter: 3 });
  app.stepN(20);
  const snapshot = world.snapshot();
  app.stepN(40);
  const hash = world.stateHash();
  world.restore(snapshot);
  app.stepN(40);
  expect(world.stateHash()).toBe(hash);
});

describe("limitToLayer", () => {
  /** 64x30 cells of 16 units, from row 2 on, in a map that is moved. */
  function withMap() {
    const s = setup();
    const tilemaps = s.app.get(Tilemaps);
    const tileset = tilemaps.defineTileSet({
      grid: { shape: "square", width: 16, height: 16 },
      sources: { 1: { columns: 1, rows: 1, tiles: {} } },
    });
    const right = [...Array<string>(2).fill(""), ...Array<string>(30).fill("32*1:0,0")];
    const map = tilemaps.define({
      layers: [{ name: "ground", tileset, chunks: { "0,0": right, "1,0": right } }],
    });
    const entity = spawnTilemap(s.app, { map, x: 100, y: -50 }).layers[0]!;
    limitToLayer(s.world, s.camera, tilemaps.layer(entity));
    return { ...s, left: 100, top: -50 + 2 * 16, right: 100 + 64 * 16, bottom: -50 + 32 * 16 };
  }

  test.each(sides)(
    "a shaking view that follows to the corners %s never leaves the map",
    (_name, choose) => {
      const s = withMap();
      choose(s);
      s.local.insets = { top: 0, right: 0, bottom: 30, left: 44 };
      s.world.add(s.camera, CameraShake, { decay: 0.6, insideBounds: true });
      for (const [x, y] of [
        [s.left, s.top],
        [s.right, s.top],
        [s.right, s.bottom],
        [s.left, s.bottom],
      ] as const) {
        s.world.set(s.target, Transform2D, { x, y });
        s.local.shake(1);
        for (let i = 0; i < 180; i++) {
          s.app.frame(1 / 60);
          for (const cx of [0, SIZE.width]) {
            for (const cy of [0, SIZE.height]) {
              const p = s.render.screenToWorld(cx, cy);
              expect(p.x).toBeGreaterThanOrEqual(s.left - 1e-6);
              expect(p.x).toBeLessThanOrEqual(s.right + 1e-6);
              expect(p.y).toBeGreaterThanOrEqual(s.top - 1e-6);
              expect(p.y).toBeLessThanOrEqual(s.bottom + 1e-6);
            }
          }
        }
        // All the way in the corner.
        const corner = s.render.worldToScreen(x, y);
        expect(corner.x).toBeCloseTo(x === s.left ? 0 : SIZE.width, 3);
        expect(corner.y).toBeCloseTo(y === s.top ? 0 : SIZE.height, 3);
      }
    },
  );
});

test("by default shake moves a view as large as its bounds; insideBounds keeps all of it inside", () => {
  const { app, world, camera, render, local } = setup();
  // A single-screen arena: the bounds are exactly the 400 x 300 view.
  world.set(camera, Camera2D, { bounded: true, minX: -200, minY: -150, maxX: 200, maxY: 150 });
  world.add(camera, CameraShake, { decay: 0 });
  local.shake(1);
  /** How far the corners of the picture got outside the bounds. */
  const outside = () => {
    let most = 0;
    for (let i = 0; i < 30; i++) {
      app.frame(1 / 60);
      for (const [x, y] of [
        [0, 0],
        [SIZE.width, 0],
        [0, SIZE.height],
        [SIZE.width, SIZE.height],
      ] as const) {
        const p = render.screenToWorld(x, y);
        most = Math.max(most, Math.abs(p.x) - 200, Math.abs(p.y) - 150);
      }
    }
    return most;
  };
  expect(outside()).toBeGreaterThan(5);
  world.setField(camera, CameraShake, "insideBounds", true);
  expect(outside()).toBeLessThan(1e-9);
});

test("with pixelSnap the view stands on whole pixels, and at the bounds exactly on them", () => {
  const { app, world, camera, target, render } = setup();
  world.set(camera, Camera2D, {
    follow: target,
    smoothing: 0.1,
    zoom: 2.37,
    pixelSize: 2,
    pixelSnap: true,
    bounded: true,
    minX: -300,
    minY: -200,
    maxX: 300,
    maxY: 200,
  });
  const centres: number[] = [];
  for (let i = 0; i < 240; i++) {
    world.setField(target, Transform2D, "x", i * 1.7);
    app.frame(1 / 144);
    centres.push(render.screenToWorld(SIZE.width / 2, SIZE.height / 2).x);
    expect(render.screenToWorld(SIZE.width, 0).x).toBeLessThanOrEqual(300 + 1e-9);
  }
  const edge = 300 - SIZE.width / 2 / 2.37;
  expect(centres.at(-1)).toBeCloseTo(edge, 9);
  const free = centres.filter((x) => x < edge - 2);
  expect(new Set(free.map((x) => Math.round(x))).size).toBeGreaterThan(20);
  for (const x of free) expect(Math.abs(x / 2 - Math.round(x / 2))).toBeLessThan(1e-9);
});

test("a displayed pixel marker still picks its world point after split-screen resizes and room clamps", () => {
  const { app, world, target, camera, render, local } = setup();
  const common = {
    follow: target,
    smoothing: 0,
    zoom: 1.75,
    pixelSnap: true,
    pixelSize: 1,
    bounded: true,
    minX: -300,
    maxX: 300,
    minY: -200,
    maxY: 200,
    viewportWidth: 0.5,
    viewportY: 0.1,
    viewportHeight: 0.8,
  };
  world.set(camera, Camera2D, common);
  const second = world.spawn();
  addTransform(world, second);
  world.add(second, Camera2D, { ...common, viewportX: 0.5, order: 1 });
  local.insets = { top: 14, left: 24, right: 12, bottom: 6 };
  const drawn = new DrawnTransforms(world);
  const marker = { x: 0, y: 0 };
  for (const [width, height, dpr] of [
    [400, 300, 1],
    [733, 384, 3],
    [390, 600, 2],
  ] as const) {
    render.resize(width, height, dpr);
    const still = new Set<string>();
    for (let frame = 0; frame < 96; frame++) {
      const x = Math.min(284, 150 + frame * 1.875);
      world.setField(target, Transform2D, "x", x);
      app.frame(1 / 60);
      expect(drawn.positionAt(marker, target, app.displayAlpha)).toBeTrue();
      expect(render.displayedViews).toHaveLength(2);
      expect(viewAt(render.displayedViews, 10, 0)).toBeUndefined();
      for (const sample of render.displayedViews) {
        const view = requireView2D(sample);
        const point = render.worldToScreen(marker.x, marker.y, view);
        const px = Math.round(point.x * dpr),
          py = Math.round(point.y * dpr);
        const picked = viewAt(render.displayedViews, px / dpr, py / dpr);
        expect(picked?.camera).toBe(view.camera);
        const result = render.screenToWorld(px / dpr, py / dpr, requireView2D(picked!));
        expect(
          Math.hypot(result.x - marker.x, result.y - marker.y) * common.zoom * dpr,
        ).toBeLessThanOrEqual(1);
        if (frame >= 80) still.add([view.camera, px, py].join("/"));
      }
    }
    expect(still.size).toBe(2);
  }
});

test("the target is in the middle of what the insets leave free, in each half of a split screen", () => {
  const { app, world, target, camera, render, local } = setup();
  local.insets = { top: 20, right: 0, bottom: 0, left: 60 };
  world.set(camera, Camera2D, { zoom: 2, rotation: 0.3, viewportWidth: 0.5 });
  const second = world.spawn();
  addTransform(world, second);
  world.add(second, Camera2D, { follow: target, order: 1, viewportX: 0.5, viewportWidth: 0.5 });
  app.frame(1 / 60);
  const [a, b] = render.views.map((view) => render.worldToScreen(0, 0, requireView2D(view)));
  expect(a?.x).toBeCloseTo((60 + 200) / 2, 9);
  expect(a?.y).toBeCloseTo((20 + 300) / 2, 9);
  // The notch on the left does not reach the right half.
  expect(b?.x).toBeCloseTo(300, 9);
  expect(b?.y).toBeCloseTo((20 + 300) / 2, 9);
});

test("insetsCoverOutside brings the edge of the map out from under a HUD; without it the HUD covers the edge", () => {
  const { app, world, target, camera, render, local } = setup();
  local.insets = { top: 60, right: 0, bottom: 0, left: 0 };
  world.set(camera, Camera2D, {
    follow: target,
    smoothing: 0,
    bounded: true,
    minX: -1000,
    minY: -1000,
    maxX: 1000,
    maxY: 1000,
  });
  const settle = () => {
    for (let i = 0; i < 4; i++) app.frame(1 / 60);
  };
  // The target stands at the top edge of the map.
  world.setField(target, Transform2D, "y", -1000);
  settle();
  expect(render.worldToScreen(0, -1000).y).toBeCloseTo(0, 9);
  local.insetsCoverOutside = true;
  settle();
  expect(render.worldToScreen(0, -1000).y).toBeCloseTo(60, 9);
  // Away from the edge it is in the middle of the free part, as before.
  world.setField(target, Transform2D, "y", 0);
  settle();
  expect(render.worldToScreen(0, 0).y).toBeCloseTo((60 + 300) / 2, 9);
  // The other edges stay where the bounds are.
  world.setField(target, Transform2D, "y", 1000);
  settle();
  expect(render.worldToScreen(0, 1000).y).toBeCloseTo(300, 9);
});
