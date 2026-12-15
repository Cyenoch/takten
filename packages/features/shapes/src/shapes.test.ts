import { describe, expect, test } from "bun:test";
import type { ComponentInit } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { polygonArea, WHITE } from "@takten/math";
import type { MeshData } from "@takten/render";
import { addTransform, transformPlugin } from "@takten/transform";

import {
  buildLine,
  buildPolygon,
  INSTANCE_STRIDE,
  Instances,
  InstancedMesh2D,
  Line2D,
  LineCap,
  LineJoint,
  lineMesh,
  LineTexture,
  Polygon2D,
  polygonMesh,
  primitiveMesh,
  PrimitiveKind,
  Shapes,
  shapesPlugin,
  type LineShape,
} from "./index";

/** Area of all triangles; every one that overlaps another counts again. */
function area({ positions, indices }: MeshData): number {
  let sum = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const corners = Array.from(indices.slice(i, i + 3)).flatMap((v) => [
      positions[2 * v]!,
      positions[2 * v + 1]!,
    ]);
    sum += Math.abs(polygonArea(corners));
  }
  return sum;
}

function bounds({ positions }: MeshData) {
  const xs = [...positions].filter((_, i) => i % 2 === 0);
  const ys = [...positions].filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const LINE: LineShape = {
  points: [0, 0, 10, 0, 10, 10],
  closed: false,
  width: 2,
  joint: LineJoint.Miter,
  beginCap: LineCap.Butt,
  endCap: LineCap.Butt,
  miterLimit: 4,
  roundPieces: 64,
};
const line = (change: Partial<LineShape>) => lineMesh({ ...LINE, ...change });

describe("lineMesh", () => {
  test.each([
    ["miter", LineJoint.Miter, 40],
    ["bevel", LineJoint.Bevel, 39.5],
    ["round", LineJoint.Round, 39 + Math.PI / 4],
  ])(
    "%s corners have exactly their area, without overlap, turning either way",
    (_n, joint, expected) => {
      expect(area(line({ joint }))).toBeCloseTo(expected, 2);
      expect(area(line({ joint, points: [0, 0, 10, 0, 10, -10] }))).toBeCloseTo(expected, 2);
    },
  );

  test("a corner sharper than the miter limit becomes a bevel", () => {
    const sharp = { points: [0, 0, 40, 0, 0, 4] };
    expect(bounds(line({ ...sharp, miterLimit: 100 }))[2]!).toBeGreaterThan(55);
    expect(bounds(line({ ...sharp, miterLimit: 4 }))[2]!).toBeLessThan(42);
  });

  test.each([
    ["butt", LineCap.Butt, 20, [0, -1, 10, 1]],
    ["square", LineCap.Square, 24, [-1, -1, 11, 1]],
    ["round", LineCap.Round, 20 + Math.PI, [-1, -1, 11, 1]],
  ])("%s caps", (_name, cap, expected, box) => {
    const mesh = line({ points: [0, 0, 10, 0], beginCap: cap, endCap: cap });
    expect(area(mesh)).toBeCloseTo(expected, 2);
    bounds(mesh).forEach((v, i) => expect(v).toBeCloseTo(box[i]!, 5));
  });

  test("a closed line has a corner where it starts", () => {
    const mesh = line({ points: [0, 0, 10, 0, 10, 10, 0, 10], closed: true });
    expect(area(mesh)).toBeCloseTo(12 * 12 - 8 * 8, 5);
    expect(bounds(mesh)).toEqual([-1, -1, 11, 11]);
  });

  test("turning straight back, repeated points and tight corners stay finite and near the line", () => {
    for (const joint of Object.values(LineJoint)) {
      for (const points of [
        [0, 0, 10, 0, 0, 0],
        [0, 0, 0, 0, 10, 0, 10, 0, 10, 10],
        [0, 0, 10, 0, 10, 0.1, 0, 0.1],
      ]) {
        const mesh = line({ joint, points, width: 6 });
        expect([...mesh.positions].every(Number.isFinite)).toBe(true);
        const [x0, y0, x1, y1] = bounds(mesh);
        expect(Math.min(x0!, y0!)).toBeGreaterThan(-13);
        expect(Math.max(x1!, y1!)).toBeLessThan(23);
      }
    }
    expect(line({ points: [3, 3] }).indices).toHaveLength(0);
  });

  test("width and colour follow their curves between the points", () => {
    const mesh = line({
      points: [0, 0, 100, 0],
      stops: [0, 0.5, 1],
      widthAt: (t) => 1 - Math.abs(2 * t - 1),
      colorAt: (t) => (t === 0.5 ? 0xff0000ff : WHITE),
    });
    expect(area(mesh)).toBeCloseTo(100);
    const middle = [...mesh.colors!].flatMap((c, i) =>
      c === 0xff0000ff ? [mesh.positions[2 * i]!] : [],
    );
    expect(new Set(middle)).toEqual(new Set([50]));
  });

  test("the texture runs along the line once, or repeats at its own length", () => {
    const lastU = (tileLength?: number) => {
      const { uvs } = line(tileLength === undefined ? {} : { tileLength });
      return Math.max(...[...uvs].filter((_, i) => i % 2 === 0));
    };
    expect(lastU()).toBeCloseTo(1);
    expect(lastU(5)).toBeCloseTo(4);
  });
});

test("around a corner the texture is not skewed", () => {
  const {
    positions: p,
    uvs,
    indices,
  } = lineMesh({
    ...LINE,
    points: [0, 0, 100, 0, 100, 100],
    width: 20,
    tileLength: 20,
  });
  // Along every edge of every triangle, one unit of the line is one unit of the texture.
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [indices[i]!, indices[i + 1]!, indices[i + 2]!];
    for (const [from, to] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      const at = (k: number) => [p[2 * k]!, p[2 * k + 1]!, uvs[2 * k]! * 20, uvs[2 * k + 1]! * 20];
      const [x0, y0, u0, v0] = at(from) as [number, number, number, number];
      const [x1, y1, u1, v1] = at(to) as [number, number, number, number];
      expect(Math.hypot(u1 - u0, v1 - v0)).toBeCloseTo(Math.hypot(x1 - x0, y1 - y0), 3);
    }
  }
});

describe("polygonMesh", () => {
  const L_SHAPE = [0, 0, 20, 0, 20, 10, 10, 10, 10, 30, 0, 30];

  test("fills a concave outline once and keeps the colours at their points", () => {
    const colors = [1, 2, 3, 4, 5, 6].map((c) => c * 0x100 + 0xff);
    const mesh = polygonMesh({ points: L_SHAPE, colors });
    expect(area(mesh)).toBeCloseTo(400);
    expect([...mesh.colors!]).toEqual(colors);
    expect([...mesh.positions]).toEqual(L_SHAPE);
  });

  test("inverted, it fills the frame around the outline", () => {
    const mesh = polygonMesh({ points: L_SHAPE }, undefined, undefined, 5);
    expect(area(mesh)).toBeCloseTo(30 * 40 - 400);
    expect(bounds(mesh)).toEqual([-5, -5, 25, 35]);
  });

  test("the texture is moved, scaled and turned on the shape", () => {
    const square = [10, 0, 20, 0, 20, 10, 10, 10];
    const placement = {
      textureX: 10,
      textureY: 0,
      textureRotation: Math.PI / 2,
      textureScaleX: 2,
      textureScaleY: 1,
    };
    const { uvs } = polygonMesh({ points: square }, { width: 10, height: 10 }, placement);
    // Turned a quarter, the texture's x axis points down and its y axis to the left.
    [0, 0, 0, -1, 0.5, -1, 0.5, 0].forEach((v, i) => expect(uvs[i]!).toBeCloseTo(v));
  });
});

describe("primitiveMesh", () => {
  const RECT = {
    kind: PrimitiveKind.Rect,
    width: 40,
    height: 20,
    radius: 0,
    fill: WHITE,
    stroke: 0xff0000ff,
    strokeWidth: 0,
    pieces: 200,
  } as const;

  test("rounded rectangle, capsule and ellipse have their area", () => {
    const corners = (r: number) => (4 - Math.PI) * r * r;
    expect(area(primitiveMesh(RECT))).toBeCloseTo(800);
    expect(area(primitiveMesh({ ...RECT, radius: 5 }))).toBeCloseTo(800 - corners(5), 0);
    expect(area(primitiveMesh({ ...RECT, radius: 99 }))).toBeCloseTo(800 - corners(10), 0);
    const ellipse = primitiveMesh({ ...RECT, kind: PrimitiveKind.Ellipse });
    expect(area(ellipse)).toBeCloseTo(Math.PI * 20 * 10, 0);
  });

  test("the stroke stays inside the bounds, also around a capsule", () => {
    for (const radius of [0, 5, 10]) {
      const mesh = primitiveMesh({ ...RECT, radius, fill: 0, strokeWidth: 4 });
      const box = [-20, -10, 20, 10];
      bounds(mesh).forEach((v, i) => expect(v).toBeCloseTo(box[i]!, 2));
      if (radius === 0) expect(area(mesh)).toBeCloseTo(800 - 32 * 12);
    }
  });
});

describe("components", () => {
  function setup() {
    const app = buildTestApp(
      createApp({ maxEntities: 16 }).use(transformPlugin).use(assetsPlugin).use(shapesPlugin()),
    );
    const { world } = app;
    const e = world.spawn();
    addTransform(world, e);
    return { app, world, e, shapes: app.get(Shapes) };
  }

  test("a run can release geometry and reuse its instance name after despawning", () => {
    const { world, e, shapes } = setup();
    const geometry = { positions: [0, 0, 6, 0, 0, 4], indices: [0, 1, 2] };
    const shared = shapes.meshes.inline(geometry);
    const mesh = shapes.meshes.register(geometry);
    const outline = shapes.outlines.register({ points: geometry.positions });
    const batch = new Instances(2);
    const instances = shapes.addInstances("debris", batch);
    world.add(e, InstancedMesh2D, { mesh: mesh.handle, instances });
    world.add(e, Polygon2D, { outline: outline.handle });
    expect(area(shapes.meshes.get(mesh.handle)!)).toBe(12);
    expect(area(world.read(e, Polygon2D, (c) => buildPolygon(shapes, c))!)).toBe(12);
    expect(shapes.instances(instances)).toBe(batch);

    world.destroyImmediate(e);
    mesh.release();
    outline.release();
    expect(shapes.removeInstances(instances)).toBe(true);
    expect(shapes.meshes.get(mesh.handle)).toBeUndefined();
    expect(shapes.outlines.get(outline.handle)).toBeUndefined();
    expect(shapes.instances(instances)).toBeUndefined();
    expect(shapes.meshes.get(shared)).toBeDefined();
    const next = new Instances(4);
    expect(shapes.addInstances("debris", next)).toBe(instances);
    expect(shapes.instances(instances)).toBe(next);
  });

  test("points come from the component or from an outline asset", () => {
    const { world, e, shapes } = setup();
    const polygon = (init: ComponentInit<typeof Polygon2D.schema>) => {
      world.add(e, Polygon2D, init);
      const mesh = world.read(e, Polygon2D, (c) => buildPolygon(shapes, c));
      world.remove(e, Polygon2D);
      return mesh;
    };
    const points = [0, 0, 10, 0, 10, 10];
    expect(area(polygon({ points, pointCount: 3 })!)).toBe(50);
    const outline = shapes.outlines.inline({
      points: [0, 0, 8, 0, 8, 8, 0, 8],
      holes: [[2, 2, 4, 2, 4, 4]],
    });
    expect(area(polygon({ outline })!)).toBe(62);
    expect(polygon({})).toBeUndefined();
    expect(() => shapes.outlines.inline({ points: [0, 0, 1, 1], colors: ["#ffffff"] })).toThrow(
      "colors: expected 2",
    );
  });

  test("a line uses its curve, gradient and tiled texture", () => {
    const { app, world, e, shapes } = setup();
    world.add(e, Line2D, {
      points: [0, 0, 100, 0],
      pointCount: 2,
      width: 10,
      texture: app.get(Assets).texture("rope.png"),
      textureMode: LineTexture.Tile,
      widthCurve: shapes.curves.inline([
        { t: 0, v: 1 },
        { t: 1, v: 0 },
      ]),
      gradient: shapes.gradients.inline([
        { t: 0, color: "#ff0000" },
        { t: 1, color: "#0000ff" },
      ]),
    });
    const mesh = world.read(e, Line2D, (c) => buildLine(shapes, c, { width: 40, height: 20 }))!;
    expect(area(mesh)).toBeCloseTo(500);
    expect(new Set(mesh.colors)).toEqual(new Set([0xff0000ff, 0x0000ffff]));
    // One repeat is 10 high and therefore 20 long.
    expect(Math.max(...[...mesh.uvs].filter((_, i) => i % 2 === 0))).toBeCloseTo(5);
  });

  test("instances keep the colour given to them and check their bounds", () => {
    const instances = new Instances(2);
    instances.setColor(1, 0x11223300);
    const before = instances.version;
    instances.set(1, 5, 6, 0, 2);
    expect(instances.version).toBeGreaterThan(before);
    const at = INSTANCE_STRIDE;
    expect(Array.from(instances.data.slice(at, at + 6))).toEqual([2, 0, -0, 2, 5, 6]);
    expect([...new Uint8Array(instances.data.buffer, (at + 6) * 4, 4)]).toEqual([
      0x11, 0x22, 0x33, 0,
    ]);
    expect(() => instances.set(2, 0, 0)).toThrow("instance 2");
  });
});
