import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { mat2d } from "@takten/math";
import { headlessRender, Render, view2D, type MeshData } from "@takten/render";
import { addTransform, ChildOf, transformPlugin } from "@takten/transform";

import {
  NineSlice,
  nineSliceMesh,
  Parallax,
  ParallaxFrame,
  parallaxShift,
  shownRect,
  SliceFill,
  spritePlugin,
  tilingMesh,
} from "./index";

const TEXTURE = { width: 30, height: 30 };
const PANEL = {
  width: 100,
  height: 60,
  left: 10,
  top: 10,
  right: 10,
  bottom: 10,
  scale: 1,
  fillX: SliceFill.Stretch,
  fillY: SliceFill.Stretch,
  drawCenter: true,
};

interface Quad {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly u0: number;
  readonly u1: number;
}

/** Every rectangle of a mesh, from its top-left and bottom-right vertices. */
function quads({ positions: p, uvs }: MeshData): Quad[] {
  return Array.from({ length: p.length / 8 }, (_, i) => ({
    x0: p[8 * i]!,
    y0: p[8 * i + 1]!,
    x1: p[8 * i + 4]!,
    y1: p[8 * i + 5]!,
    u0: uvs[8 * i]!,
    u1: uvs[8 * i + 4]!,
  }));
}

const area = (mesh: MeshData) =>
  quads(mesh).reduce((sum, q) => sum + (q.x1 - q.x0) * (q.y1 - q.y0), 0);

describe("nineSliceMesh", () => {
  test("corners keep their size, the rest fills the panel without gaps", () => {
    const mesh = nineSliceMesh(PANEL, TEXTURE, 0, 0);
    const all = quads(mesh);
    expect(all).toHaveLength(9);
    expect(all[0]).toMatchObject({ x0: 0, y0: 0, x1: 10, y1: 10, u0: 0 });
    expect(all[8]).toMatchObject({ x0: 90, y0: 50, x1: 100, y1: 60, u1: 1 });
    expect(area(mesh)).toBeCloseTo(6000);
  });

  test("the anchor sits on the origin and the middle can be left out", () => {
    const mesh = nineSliceMesh({ ...PANEL, drawCenter: false }, TEXTURE, 0.5, 1);
    expect(quads(mesh)).toHaveLength(8);
    expect(quads(mesh)[0]).toMatchObject({ x0: -50, y0: -60 });
    expect(area(mesh)).toBeCloseTo(6000 - 80 * 40);
  });

  test("a panel smaller than its borders shrinks all corners alike and never folds over", () => {
    const mesh = nineSliceMesh({ ...PANEL, width: 10, height: 60 }, TEXTURE, 0, 0);
    expect(quads(mesh)[0]).toMatchObject({ x1: 5, y1: 5 });
    for (const q of quads(mesh)) {
      expect(q.x1).toBeGreaterThanOrEqual(q.x0);
      expect(q.y1).toBeGreaterThanOrEqual(q.y0);
    }
    expect(area(mesh)).toBeCloseTo(600);
  });

  /** The texture pixel shown at `x` of the top edge. */
  const pixelAt = (fillX: number, x: number): number => {
    const row = quads(nineSliceMesh({ ...PANEL, width: 45, fillX }, TEXTURE, 0, 0));
    const q = row.find((r) => r.y0 === 0 && r.x0 <= x && x <= r.x1)!;
    return 30 * (q.u0 + ((q.u1 - q.u0) * (x - q.x0)) / (q.x1 - q.x0));
  };

  test("tiles keep the texture's size and cut the last one; fitted tiles are all whole", () => {
    // 25 units of 10 pixel tiles: two and a half, or three squeezed into 25 / 3 each.
    for (const [x, pixel] of [
      [13, 13],
      [23, 13],
      [33, 13],
      [34.9, 14.9],
    ] as const) {
      expect(pixelAt(SliceFill.Tile, x)).toBeCloseTo(pixel, 4);
    }
    for (const tile of [0, 1, 2]) {
      expect(pixelAt(SliceFill.TileFit, 10 + ((tile + 0.5) * 25) / 3)).toBeCloseTo(15, 4);
    }
  });

  test("where tiles touch, filtering cannot reach the border next to them in the texture", () => {
    for (const x of [19.99, 20.01, 29.99, 30.01]) {
      const pixel = pixelAt(SliceFill.Tile, x);
      expect(pixel).toBeGreaterThan(10.499);
      expect(pixel).toBeLessThan(19.501);
    }
  });

  test("borders larger than the texture are an error", () => {
    expect(() => nineSliceMesh({ ...PANEL, left: 25 }, TEXTURE, 0, 0)).toThrow("30x30");
  });
});

describe("tilingMesh", () => {
  const PATTERN = { width: 0, height: 0, offsetX: 0, offsetY: 0, scaleX: 2, scaleY: 2 };
  const seen = (x: number) => ({ x, y: 0, width: 600, height: 300 });

  test("an endless axis covers what is shown and its pattern stays put when the view moves", () => {
    const at = (viewX: number, worldX: number): number => {
      const q = quads(tilingMesh(PATTERN, TEXTURE, 0, 0, seen(viewX)))[0]!;
      expect([q.x0, q.x1]).toEqual([viewX, viewX + 600]);
      const u = q.u0 + ((q.u1 - q.u0) * (worldX - q.x0)) / (q.x1 - q.x0);
      return u - 2 * Math.floor(u / 2 + 1e-5);
    };
    // Tiles are 60 units wide, so x = 90 is always the middle of the second, mirrored one.
    for (const viewX of [0, -250, 61, -100000]) {
      if (viewX > -1000) expect(at(viewX, 90)).toBeCloseTo(1.5, 4);
      expect(Math.abs(quads(tilingMesh(PATTERN, TEXTURE, 0, 0, seen(viewX)))[0]!.u0)).toBeLessThan(
        2,
      );
    }
  });

  test("a finite area starts with a whole tile at its corner", () => {
    const q = quads(
      tilingMesh({ ...PATTERN, width: 120, height: 60 }, TEXTURE, 0.5, 0.5, seen(0)),
    )[0]!;
    expect(q).toEqual({ x0: -60, y0: -30, x1: 60, y1: 30, u0: 0, u1: 2 });
  });

  test("what is shown includes every camera, in the sprite's own units", () => {
    const view = (x: number) =>
      view2D({
        x,
        y: 0,
        zoom: 2,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 400, height: 200 },
        clearColor: 0,
      });
    const scaled = mat2d.fromTRS(mat2d.identity(), 0, 0, 0, 2, 2);
    expect(shownRect([view(0), view(100)], scaled)).toEqual({
      x: -50,
      y: -25,
      width: 150,
      height: 50,
    });
  });
});

describe("parallax", () => {
  test("the factor is the speed on screen relative to the world", () => {
    const onScreen = (camera: number, factor: number) =>
      100 + parallaxShift(100, camera, factor, 0, 0) - camera;
    expect(onScreen(0, 0.5)).toBe(100);
    expect(onScreen(40, 1)).toBe(60);
    expect(onScreen(40, 0.5)).toBe(80);
    expect(onScreen(40, 0)).toBe(100);
  });

  test("beyond its limits it stays where it is on screen", () => {
    const onScreen = (camera: number) =>
      100 + parallaxShift(100, camera, 0.5, 0, 0, -50, 200) - camera;
    expect(onScreen(100)).toBe(50);
    expect([onScreen(200), onScreen(900)]).toEqual([0, 0]);
    expect([onScreen(-50), onScreen(-900)]).toEqual([125, 125]);
  });

  test("a repeating one is always within half a period of the camera", () => {
    for (let camera = -5000; camera < 5000; camera += 37) {
      const distance = 100 + parallaxShift(100, camera, 0.3, 12, 900) - camera;
      expect(Math.abs(distance)).toBeLessThanOrEqual(450);
    }
  });

  test("every view has its own shift, children share it and the simulation does not see it", () => {
    const run = (cameras: readonly number[]) => {
      const app = buildTestApp(
        createApp({ maxEntities: 16 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(spritePlugin),
      );
      const { world } = app;
      const hill = world.spawn();
      addTransform(world, hill, { x: 10 });
      world.add(hill, Parallax, { factorX: 0.5 });
      const tree = world.spawn();
      addTransform(world, tree);
      world.relate(tree, ChildOf, hill);
      const viewport = { x: 0, y: 0, width: 100, height: 100 };
      const views = cameras.map((x) =>
        view2D({ x, y: 0, zoom: 1, rotation: 0, viewport, clearColor: 0 }),
      );
      app.get(Render).setViews(views);
      app.frame(1 / 60);
      const shift = { x: 0, y: 0 };
      const shifts = views.map((view) => {
        world.getResource(ParallaxFrame).show(view);
        expect(world.getResource(ParallaxFrame).of(tree, shift)).toBe(true);
        return shift.x;
      });
      return { shifts, hash: world.stateHash() };
    };
    const { shifts, hash } = run([80, -20]);
    expect(shifts[0]).toBeCloseTo(40);
    expect(shifts[1]).toBeCloseTo(-10);
    expect(run([0]).hash).toBe(hash);
  });
});

test("NineSlice fields match what the geometry reads", () => {
  expect(Object.keys(NineSlice.schema).sort()).toEqual(Object.keys(PANEL).sort());
});
