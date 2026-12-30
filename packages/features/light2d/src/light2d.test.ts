import { describe, expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { polygonArea } from "@takten/math";
import { box, capsule, chain, circle, Collider2D, polygon, segment } from "@takten/physics2d";
import { defineLayers, view2D, type View2D } from "@takten/render";
import { addTransform, GlobalTransform2D, Transform2D, transformPlugin } from "@takten/transform";

import { createEdgeCollector } from "./edges";
import {
  addOccluderFromCollider,
  AmbientLight2D,
  colliderOutline,
  DEFAULT_LIGHT_LIMIT,
  DirectionalLight2D,
  light2dPlugin,
  LightBlend,
  LightExposure2D,
  Lighting,
  LIGHT_STRIDE,
  LightOccluder2D,
  NO_HIT,
  occludersFromGrid,
  occludersFromOutline,
  OccluderCull,
  PointLight2D,
  pointAttenuation,
} from "./index";
import { EdgeGrid } from "./grid";
import { castDirectionalRow, castPointRow } from "./shadows";

const layers = defineLayers("ground", "actors", { name: "hud", space: "screen" });
const GROUND = 1;
const ACTORS = 2;

const viewAt = (x: number, y: number): View2D =>
  view2D({
    x,
    y,
    zoom: 1,
    rotation: 0,
    viewport: { x: 0, y: 0, width: 800, height: 600 },
    clearColor: 0,
  });

function setup() {
  const app = buildTestApp(
    createApp({ maxEntities: 256 }).use(transformPlugin).use(light2dPlugin).component(Collider2D),
  );
  const { world } = app;
  const lighting = new Lighting(world, layers, "medium");
  const spawn = (x: number, y: number, rotation = 0) => {
    const e = world.spawn();
    addTransform(world, e, { x, y, rotation });
    return e;
  };
  const groups = (view = viewAt(0, 0)) => {
    lighting.update(1, "medium");
    return lighting.forView(view);
  };
  const { atlas } = lighting;
  /** Distance to the first edge seen from a light, in world units. */
  const distanceAt = (row: number, angle: number, range: number) => {
    const bin = Math.floor((angle / (2 * Math.PI) + 1) * atlas.bins) % atlas.bins;
    return (atlas.data[row * atlas.bins + bin] as number) * range;
  };
  return { app, world, lighting, atlas, spawn, groups, distanceAt };
}

const square = (half: number) => ({
  pointCount: 4,
  points: [-half, -half, half, -half, half, half, -half, half],
});

describe("attenuation", () => {
  test("is full at the light, gone at the range, and falls in between", () => {
    expect(pointAttenuation(0, 100, 2)).toBe(1);
    expect(pointAttenuation(100, 100, 2)).toBe(0);
    expect(pointAttenuation(150, 100, 2)).toBe(0);
    expect(pointAttenuation(50, 100, 2)).toBeCloseTo(0.5625, 9);
    expect(pointAttenuation(50, 100, 4)).toBeLessThan(pointAttenuation(50, 100, 2));
    expect(pointAttenuation(99, 100, 0)).toBe(1);
  });
});

describe("occluders", () => {
  test("the outline of every collider shape covers about the same area as the collider", () => {
    const area = (init: object, offset = {}) => {
      const { world } = setup();
      const e = world.spawn();
      world.add(e, Collider2D, { ...init, ...offset });
      return polygonArea(colliderOutline(world.get(e, Collider2D)).points);
    };
    expect(area(box(10, 5))).toBe(200);
    expect(area(polygon([0, 0, 10, 0, 0, 10]))).toBe(50);
    expect(area(circle(10)) / (Math.PI * 100)).toBeWithin(0.94, 1);
    expect(area(capsule(10, 5)) / (Math.PI * 25 + 200)).toBeWithin(0.96, 1);
    expect(area(box(10, 5), { offsetX: 50 })).toBe(200);
  });

  test("a scaled entity casts the shadow of its collider, which ignores the scale", () => {
    const { app, world, spawn, atlas, groups, distanceAt } = setup();
    const crate = spawn(100, 0);
    world.set(crate, Transform2D, { scaleX: 3, scaleY: -2 });
    world.add(crate, Collider2D, box(10, 10));
    addOccluderFromCollider(world, crate, { cull: OccluderCull.None });
    app.stepN(2);
    world.add(spawn(0, 0), PointLight2D, { castShadows: true, range: 200 });
    groups();
    expect(atlas.computed).toBe(1);
    expect(distanceAt(0, 0.001, 200)).toBeCloseTo(90, 1);
  });

  test.each([1, -1])("line colliders cast shadows from their solid side, at scale %p", (scaleX) => {
    const shadowAt = (shape: object, lampX: number) => {
      const { app, world, spawn, groups, distanceAt } = setup();
      const wall = spawn(0, 0);
      world.set(wall, Transform2D, { scaleX });
      world.add(wall, Collider2D, shape);
      addOccluderFromCollider(world, wall);
      app.stepN(2);
      world.add(spawn(lampX, 0), PointLight2D, { castShadows: true, range: 200 });
      groups();
      return distanceAt(0, lampX < 0 ? 0.001 : Math.PI + 0.001, 200);
    };
    // Upwards on screen, so the body is to the right. The default cull lights the body: light stops where it leaves it.
    const [upwards] = chain([0, 50, 0, -50]);
    expect(shadowAt(upwards!, 100)).toBeCloseTo(100, 0);
    expect(shadowAt(upwards!, -100)).toBeGreaterThan(200);
    expect(shadowAt(segment(0, 50, 0, -50), 100)).toBeCloseTo(100, 0);
    expect(shadowAt(segment(0, 50, 0, -50), -100)).toBeCloseTo(100, 0);
    // The walls around a room are solid outside.
    const [room] = chain([-150, -50, -150, 50, 150, 50, 150, -50], { closed: true });
    expect(shadowAt(room!, 100)).toBeGreaterThan(200);
  });

  test("a long outline is split into pieces with exactly its own edges, in its own direction", () => {
    // A comb: concave, 4 * 7 + 4 = 32 points.
    const outline: number[] = [0, 0];
    for (let i = 0; i < 7; i++)
      outline.push(i * 2 + 1, 0, i * 2 + 1, 2, i * 2 + 2, 2, i * 2 + 2, 0);
    outline.push(15, 0, 15, 5, 0, 5);
    const edges = (points: readonly number[], n: number, closed: boolean) =>
      Array.from({ length: closed ? n : n - 1 }, (_, i) => {
        const j = (i + 1) % n;
        return `${points[i * 2]},${points[i * 2 + 1]}>${points[j * 2]},${points[j * 2 + 1]}`;
      });
    const parts = occludersFromOutline(outline, { mask: 2 });
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((o) => (o.pointCount as number) <= 12 && o.mask === 2)).toBe(true);
    const split = parts.flatMap((o) =>
      edges(o.points as readonly number[], o.pointCount as number, o.closed as boolean),
    );
    expect(split.sort()).toEqual(edges(outline, outline.length / 2, true).sort());
  });

  test("a tile wall becomes a few pieces whose edges are the wall's outline", () => {
    expect(occludersFromGrid(20, 1, 16, () => true)).toHaveLength(1);
    const comb = occludersFromGrid(15, 3, 1, (x, y) => y === 2 || x % 2 === 0);
    const length = comb.reduce((sum, o) => {
      const p = o.points as readonly number[];
      const n = o.pointCount as number;
      for (let i = 0; i < (o.closed ? n : n - 1); i++) {
        const j = (i + 1) % n;
        sum +=
          Math.abs((p[i * 2] as number) - (p[j * 2] as number)) +
          Math.abs((p[i * 2 + 1] as number) - (p[j * 2 + 1] as number));
      }
      return sum;
    }, 0);
    expect(comb.every((o) => (o.pointCount as number) <= 12)).toBe(true);
    // 15 wide and 3 high, plus both sides of 7 notches that are 2 deep.
    expect(length).toBe(2 * (15 + 3) + 7 * 4);
  });
});

describe("shadows", () => {
  test.each([
    ["all edges", OccluderCull.None, 80],
    ["far edges", OccluderCull.Front, 120],
    ["near edges", OccluderCull.Back, 80],
  ])("a box blocks the light behind it: %s", (_name, cull, distance) => {
    const { world, spawn, groups, distanceAt } = setup();
    const clockwise = square(20);
    const reversed = { pointCount: 4, points: [-20, 20, 20, 20, 20, -20, -20, -20] };
    for (const shape of [clockwise, reversed]) {
      const wall = spawn(100, 0);
      world.add(wall, LightOccluder2D, { ...shape, cull });
      const lamp = spawn(0, 0);
      world.add(lamp, PointLight2D, { castShadows: true, range: 200 });
      const row = groups()?.[0]?.batches[0]?.data[13] as number;
      expect(distanceAt(row, 0.001, 200)).toBeCloseTo(distance, 1);
      expect(distanceAt(row, Math.PI, 200)).toBe(NO_HIT * 200);
      world.destroyImmediate(wall);
      world.destroyImmediate(lamp);
    }
  });

  test("the rock around a room is lit up to its far side, however few corners the room has", () => {
    const room = (x: number, y: number) => x >= 5 && x < 10 && y >= 5 && y < 10;
    const notched = (x: number, y: number) => room(x, y) || ((x === 6 || x === 8) && y === 4);
    for (const hollow of [room, notched]) {
      const { world, spawn, groups, distanceAt } = setup();
      for (const o of occludersFromGrid(15, 15, 10, (x, y) => !hollow(x, y))) {
        world.add(spawn(0, 0), LightOccluder2D, o);
      }
      world.add(spawn(75, 75), PointLight2D, { castShadows: true, range: 200 });
      groups();
      expect(distanceAt(0, 0.001, 200)).toBeCloseTo(75, 1);
    }
  });

  test("occluders only count for lights whose shadow mask they share", () => {
    const { world, spawn, groups, distanceAt } = setup();
    world.add(spawn(100, 0), LightOccluder2D, { ...square(20), mask: 0b10 });
    world.add(spawn(0, 0), PointLight2D, { castShadows: true, range: 200, shadowMask: 0b01 });
    groups();
    expect(distanceAt(0, 0.001, 200)).toBe(NO_HIT * 200);
  });

  test("sunlight is blocked behind a box and not beside it", () => {
    const { world, spawn, groups, atlas } = setup();
    world.add(spawn(0, 0), LightOccluder2D, { ...square(50), cull: OccluderCull.Front });
    world.add(spawn(0, 0, Math.PI / 2), DirectionalLight2D, { castShadows: true });
    const light = groups()?.[0]?.batches[0]?.data as Float32Array;
    const radius = light[2] as number;
    const distance = light[16] as number;
    const bin = (x: number) =>
      Math.floor((((light[0] as number) - x) / radius / 2 + 0.5) * atlas.bins);
    const depth = atlas.data[bin(0)] as number;
    // The light goes down, so the shadow starts at the lower edge, y = 50.
    const y = depth * (2 * radius + distance) - radius - distance + (light[1] as number);
    expect(y).toBeCloseTo(50, 1);
    expect(atlas.data[bin(70)]).toBe(NO_HIT);
    expect(atlas.data[bin(-70)]).toBe(NO_HIT);
  });

  test("only lights near a moved occluder are computed again", () => {
    const { world, spawn, groups, atlas } = setup();
    const crate = spawn(-300, 50);
    world.add(crate, LightOccluder2D, square(10));
    for (const x of [-300, 300]) {
      world.add(spawn(x, 0), PointLight2D, { castShadows: true, range: 100 });
    }
    groups();
    expect(atlas.computed).toBe(2);
    groups();
    expect(atlas.computed).toBe(2);
    world.setField(crate, GlobalTransform2D, "tx", -290);
    groups();
    expect(atlas.computed).toBe(3);
  });

  test("another view and lamps beyond a corner cannot take a visible lamp's last row", () => {
    const { world, spawn, lighting, atlas } = setup();
    world.add(spawn(10, 0), LightOccluder2D, square(5));
    world.add(spawn(0, 0), PointLight2D, { castShadows: true, range: 100, layerMask: GROUND });
    for (let i = 0; i < atlas.rows; i++) {
      world.add(spawn(470, 370), PointLight2D, {
        castShadows: true,
        range: 90,
        layerMask: GROUND,
        energy: 2,
      });
      world.add(spawn(0, 0), PointLight2D, { castShadows: true, range: 150, layerMask: ACTORS });
    }
    lighting.update(1, "medium");
    const view = viewAt(0, 0);
    lighting.forView({ ...view, layerMask: ACTORS });
    const lamp = lighting.forView({ ...view, layerMask: GROUND })?.[0]?.batches[0];
    expect(lamp?.count).toBe(1);
    expect(lamp?.data[13]).toBeGreaterThanOrEqual(0);
  });

  test("only cones reaching the viewport compete for shadows, even across a clipped edge", () => {
    const { world, spawn, lighting } = setup();
    world.add(spawn(0, 0), PointLight2D, { range: 100, castShadows: true });
    for (let i = 0; i < 16; i++)
      world.add(spawn(410, 0), PointLight2D, {
        range: 180,
        energy: 2,
        cone: Math.PI / 3,
        castShadows: true,
      });
    world.add(spawn(410, 0, Math.PI), PointLight2D, { range: 180, cone: 0.01, castShadows: true });
    world.add(spawn(410, 0, Math.PI / 2), PointLight2D, {
      range: 180,
      cone: Math.PI / 3,
      castShadows: true,
    });
    world.add(spawn(410, 0, Math.PI / 2), PointLight2D, {
      range: 15,
      cone: Math.PI / 3,
      castShadows: true,
    });
    lighting.update(1, "low");
    const lamps = lighting.forView(viewAt(0, 0))?.[0]?.batches[0];
    expect(lamps?.count).toBe(3);
    expect(lamps?.data[13]).toBeGreaterThanOrEqual(0);
  });

  test("with more lights than rows, the weakest shine without a shadow", () => {
    const { world, spawn, groups, atlas } = setup();
    world.add(spawn(0, 100), LightOccluder2D, square(10));
    for (let i = 0; i < atlas.rows + 1; i++) {
      world.add(spawn(i, 0), PointLight2D, { castShadows: true, energy: i === 5 ? 0.1 : 1 });
    }
    const { data, count } = groups()?.[0]?.batches[0] ?? { data: new Float32Array(), count: 0 };
    const unshadowed = Array.from({ length: count }, (_, i) => i).filter(
      (i) => data[i * LIGHT_STRIDE + 13] === -1,
    );
    expect(unshadowed).toEqual([5]);
  });
});

describe("layers", () => {
  test("layers share a light buffer until a light treats them differently", () => {
    const { world, spawn, groups } = setup();
    expect(groups()).toBeUndefined();
    const lamp = spawn(0, 0);
    world.add(lamp, PointLight2D);
    expect(groups()?.map((g) => g.layers)).toEqual([[0, 1]]);
    world.setField(lamp, PointLight2D, "layerMask", ACTORS);
    expect(groups()?.map((g) => [g.layers, g.lit])).toEqual([
      [[0], false],
      [[1], true],
    ]);
  });

  test("a light outside the view costs nothing", () => {
    const { world, spawn, groups } = setup();
    world.add(spawn(2000, 0), PointLight2D, { range: 100, layerMask: GROUND });
    expect(groups()).toBeUndefined();
    expect(groups(viewAt(2000, 0))?.[0]?.batches[0]?.count).toBe(1);
  });

  test("ambient light replaces full white and adds up; additive lights come before the others", () => {
    const { world, spawn, groups } = setup();
    world.add(spawn(0, 0), PointLight2D, { blend: LightBlend.Mix });
    world.add(spawn(0, 0), PointLight2D, { blend: LightBlend.Subtract });
    world.add(spawn(0, 0), PointLight2D);
    expect(groups()?.[0]?.ambient).toEqual([1, 1, 1]);
    for (const color of [0xff0000, 0x0000ff])
      world.add(world.spawn(), AmbientLight2D, { color, energy: 0.5 });
    const [group] = groups() ?? [];
    expect(group?.ambient).toEqual([0.5, 0, 0.5]);
    expect(group?.batches.map((b) => b.blend)).toEqual([
      LightBlend.Add,
      LightBlend.Subtract,
      LightBlend.Mix,
    ]);
  });

  test("the exposure of the scene changes lamps, ambient light and layers without either", () => {
    const { world, spawn, groups } = setup();
    expect(groups()).toBeUndefined();
    const scene = world.spawn();
    world.add(scene, LightExposure2D, { exposure: -1, limit: 1.5 });
    expect(groups()?.[0]).toMatchObject({ lit: true, ambient: [0.5, 0.5, 0.5], limit: 1.5 });
    world.add(world.spawn(), AmbientLight2D, { color: 0xff0000 });
    world.add(spawn(0, 0), PointLight2D);
    const [group] = groups() ?? [];
    expect(group?.ambient).toEqual([0.5, 0, 0]);
    expect([...(group?.batches[0]?.data.subarray(4, 7) ?? [])]).toEqual([0.5, 0.5, 0.5]);
    world.setField(scene, LightExposure2D, "enabled", false);
    expect(groups()?.[0]).toMatchObject({ ambient: [1, 0, 0], limit: DEFAULT_LIGHT_LIMIT });
  });
});

describe("spatial grid and zero-allocation batching", () => {
  test("batchLights reuses Float32Array backing buffers across steady-state frames without cross-group aliasing", () => {
    const { world, spawn, groups } = setup();
    const l1 = spawn(-50, 0);
    world.add(l1, PointLight2D, { blend: LightBlend.Add, layerMask: GROUND, color: 0xff0000 });
    const l2 = spawn(50, 0);
    world.add(l2, PointLight2D, { blend: LightBlend.Add, layerMask: GROUND, color: 0x00ff00 });
    const l3 = spawn(0, 50);
    world.add(l3, PointLight2D, { blend: LightBlend.Subtract, layerMask: ACTORS, color: 0x0000ff });

    const first = groups()!;
    expect(first).toHaveLength(2);
    const b0 = first[0]!.batches[0]!;
    const b1 = first[1]!.batches[0]!;
    expect(b0.count).toBe(2);
    expect(b1.count).toBe(1);
    // Distinct groups in the same view must not share backing buffers.
    expect(b0.data.buffer).not.toBe(b1.data.buffer);

    const b0View = b0.data;
    const b0Buf = b0.data.buffer;
    const b1View = b1.data;
    const b1Buf = b1.data.buffer;

    world.setField(l1, GlobalTransform2D, "tx", -25);
    const second = groups()!;
    expect(second[0]!.batches[0]!.data).toBe(b0View);
    expect(second[0]!.batches[0]!.data.buffer).toBe(b0Buf);
    expect(second[0]!.batches[0]!.data[0]).toBe(-25);
    expect(second[1]!.batches[0]!.data).toBe(b1View);
    expect(second[1]!.batches[0]!.data.buffer).toBe(b1Buf);
  });

  test("uniform spatial grid produces bit-exact shadow atlas output vs brute force across static, dynamic, overflow, and directional lights", () => {
    const { world, spawn, lighting, atlas, groups } = setup();
    const edgeCollector = createEdgeCollector(world);

    // 1. Static grid of small occluders across a wide world
    for (let gx = -5; gx <= 5; gx++) {
      for (let gy = -4; gy <= 4; gy++) {
        if (gx === 0 && gy === 0) continue;
        world.add(spawn(gx * 90, gy * 90, (gx + gy) * 0.25), LightOccluder2D, {
          ...square(12),
          cull: (Math.abs(gx + gy) % 3) as 0 | 1 | 2,
          mask: (gx & 1) === 0 ? 0b11 : 0b10,
        });
      }
    }

    // 2. Giant overflow occluder spanning many grid cells (> MAX_CELLS_PER_EDGE)
    const giant = spawn(0, 0);
    world.add(giant, LightOccluder2D, {
      pointCount: 2,
      closed: false,
      cull: OccluderCull.None,
      mask: 0b01,
      points: [-1500, 140, 1500, 140],
    });

    // 3. Dynamic moving occluder
    const mover = spawn(-40, 30);
    world.add(mover, LightOccluder2D, { ...square(18), cull: OccluderCull.Front });

    // 4. Multiple point lights + 1 directional light
    const p1 = spawn(0, 0);
    world.add(p1, PointLight2D, { castShadows: true, range: 260, shadowMask: 0b01 });
    const p2 = spawn(-180, -120);
    world.add(p2, PointLight2D, { castShadows: true, range: 200, shadowMask: 0b10 });
    const p3 = spawn(220, 100);
    world.add(p3, PointLight2D, { castShadows: true, range: 180, shadowMask: 0b11 });
    const sun = spawn(0, 0, Math.PI / 2);
    world.add(sun, DirectionalLight2D, {
      castShadows: true,
      shadowDistance: 350,
      shadowMask: 0b11,
    });

    const assertBitExact = (view: View2D) => {
      const result = groups(view)!;
      const { edges } = edgeCollector(1);
      const brute = new Float32Array(atlas.bins);
      const batch = result[0]!.batches[0]!;
      const pointCoords: Record<number, readonly [number, number, number, number]> = {
        0: [0, 0, 260, 0b01],
        1: [-180, -120, 200, 0b10],
        2: [220, 100, 180, 0b11],
      };
      for (let i = 0; i < batch.count; i++) {
        const base = i * LIGHT_STRIDE;
        const row = batch.data[base + 13] as number;
        if (row < 0) continue;
        const isDir = (batch.data[base + 12] as number) > 0.5;
        if (isDir) {
          castDirectionalRow(
            brute,
            {
              x: batch.data[base] as number,
              y: batch.data[base + 1] as number,
              dirX: 0,
              dirY: 1,
              radius: batch.data[base + 2] as number,
              distance: batch.data[base + 16] as number,
            },
            0b11,
            edges,
          );
        } else {
          const [lx, ly, range, mask] = pointCoords[i]!;
          castPointRow(brute, lx, ly, range, mask, edges);
        }
        const actual = atlas.data.subarray(row * atlas.bins, (row + 1) * atlas.bins);
        // Bit-exact comparison on Uint32 view of Float32Array
        expect(new Uint32Array(actual.buffer, actual.byteOffset, atlas.bins)).toEqual(
          new Uint32Array(brute.buffer, brute.byteOffset, atlas.bins),
        );
      }
      return lighting;
    };

    // Frame 1: initial build
    assertBitExact(viewAt(0, 0));

    // Frame 2: dynamic occluder moves (incremental grid update, no full rebuild)
    world.setField(mover, GlobalTransform2D, "tx", 75);
    world.setField(mover, GlobalTransform2D, "ty", -45);
    assertBitExact(viewAt(0, 0));

    // Frame 3: add an occluder (triggers full rebuild)
    const added = spawn(15, 25);
    world.add(added, LightOccluder2D, square(10));
    assertBitExact(viewAt(0, 0));

    // Frame 4: remove an occluder (triggers full rebuild)
    world.destroyImmediate(added);
    assertBitExact(viewAt(0, 0));
  });

  test("EdgeGrid falls back on >int32 cell coords, empties inverted boxes, and rebuilds on count mismatch", () => {
    const makeEdges = (
      coords: ReadonlyArray<[number, number, number, number]>,
    ): { count: number; data: Float32Array; cull: Uint8Array; mask: Uint32Array } => {
      const cap = Math.max(64, coords.length);
      const data = new Float32Array(cap * 4);
      for (let i = 0; i < coords.length; i++) {
        const [ax, ay, bx, by] = coords[i]!;
        data[i * 4] = ax;
        data[i * 4 + 1] = ay;
        data[i * 4 + 2] = bx;
        data[i * 4 + 3] = by;
      }
      return {
        data,
        count: coords.length,
        cull: new Uint8Array(cap),
        mask: new Uint32Array(cap).fill(1),
      };
    };

    // 1. Large finite coords exceeding Int32 cell indices must not lose edges via truncation
    const large = 3e11;
    const largeEdges = makeEdges([
      [large, large, large + 10, large + 10],
      [-large - 10, -large - 10, -large, -large],
      [0, 0, 10, 10],
      [20, 0, 30, 10],
      [40, 0, 50, 10],
      [60, 0, 70, 10],
    ]);
    const grid = new EdgeGrid();
    grid.rebuild(largeEdges);

    // Query around large positive coord must fall back (return false) instead of Int32-truncated miss
    expect(grid.queryBox(large - 20, large - 20, large + 20, large + 20, largeEdges.count)).toBe(
      false,
    );
    expect(
      grid.queryBox(-large - 20, -large - 20, -large + 20, -large + 20, largeEdges.count),
    ).toBe(false);
    // Overflowed large-coord edges remain visible to normal-range queries until moved/rebuilt
    expect(grid.queryBox(0, 0, 10, 10, largeEdges.count)).toBe(true);
    expect(Array.from(grid.candidates.subarray(0, grid.candidateCount))).toContain(0);
    expect(Array.from(grid.candidates.subarray(0, grid.candidateCount))).toContain(1);

    // 2. Dual-axis inverted query box (min > max on both axes) must return empty candidates, not overflow or scan
    const mixedEdges = makeEdges([
      [0, 0, 20000, 20000], // overflows into overflowEdges
      [10, 10, 20, 20],
      [30, 10, 40, 20],
    ]);
    grid.rebuild(mixedEdges);
    expect(grid.queryBox(500, 500, 100, 100, 100)).toBe(true);
    expect(grid.candidateCount).toBe(0);

    // 3. EdgeGrid.sync must rebuild when edges.count shrinks or grows even if changedEdges is empty
    const shrinkEdges = makeEdges([
      [0, 0, 10, 10],
      [20, 20, 30, 30],
      [40, 40, 50, 50],
      [60, 60, 70, 70],
    ]);
    grid.rebuild(shrinkEdges);
    shrinkEdges.count = 2;
    grid.sync(shrinkEdges, [], []);
    expect(grid.queryBox(0, 0, 100, 100, 100)).toBe(true);
    const remaining = Array.from(grid.candidates.subarray(0, grid.candidateCount));
    expect(remaining.every((idx) => idx < 2)).toBe(true);
    expect(remaining).toEqual(expect.arrayContaining([0, 1]));
  });

  test("isEntityVisible hides and restores all light types, exposure, ambient, and shadow occluders without mutating ECS components", () => {
    const app = buildTestApp(
      createApp({ maxEntities: 64 }).use(transformPlugin).use(light2dPlugin),
    );
    const { world } = app;
    const hidden = new Set<number>();
    const lighting = new Lighting(world, layers, "medium", (entity) => !hidden.has(entity));

    const spawnAt = (x: number, y: number) => {
      const e = world.spawn();
      addTransform(world, e, { x, y, rotation: 0 });
      return e;
    };

    const eExposure = world.spawn();
    world.add(eExposure, LightExposure2D, { exposure: 1, limit: 2, enabled: true });

    const eAmbient = world.spawn();
    world.add(eAmbient, AmbientLight2D, {
      color: 0x808080,
      energy: 0.5,
      layerMask: GROUND | ACTORS,
      enabled: true,
    });

    const ePoint = spawnAt(0, 0);
    world.add(ePoint, PointLight2D, {
      castShadows: true,
      range: 200,
      energy: 1,
      layerMask: GROUND,
      enabled: true,
    });

    const eSun = spawnAt(0, 0);
    world.add(eSun, DirectionalLight2D, {
      castShadows: true,
      energy: 0.6,
      layerMask: ACTORS,
      enabled: true,
    });

    const eWall = spawnAt(60, 0);
    world.add(eWall, LightOccluder2D, {
      points: [-10, -40, 10, -40, 10, 40, -10, 40],
      pointCount: 4,
      closed: true,
      cull: OccluderCull.None,
      mask: 0xffffffff,
      enabled: true,
    });

    const readAtlasDistance = (row: number, angle: number, range: number) => {
      const bin =
        Math.floor((angle / (2 * Math.PI) + 1) * lighting.atlas.bins) % lighting.atlas.bins;
      return (lighting.atlas.data[row * lighting.atlas.bins + bin] as number) * range;
    };

    // 1. All visible: lights, exposure gain (2^1 = 2), ambient, and occluder shadow hit are active.
    lighting.update(1, "medium");
    const initialGroups = lighting.forView(viewAt(0, 0));
    expect(initialGroups).toBeDefined();
    expect(initialGroups![0]!.ambient[0]).toBeGreaterThan(0.5);
    expect(initialGroups!.some((g) => g.batches.some((b) => b.count > 0))).toBe(true);
    const pointRowBefore = initialGroups![0]!.batches[0]!.data[13] as number;
    expect(pointRowBefore).toBeGreaterThanOrEqual(0);
    expect(readAtlasDistance(pointRowBefore, 0, 200)).toBeLessThan(100);

    // 2. Hide all lights, exposure, ambient, and occluder: forView returns undefined, ECS .enabled untouched.
    hidden.add(eExposure);
    hidden.add(eAmbient);
    hidden.add(ePoint);
    hidden.add(eSun);
    hidden.add(eWall);
    lighting.update(1, "medium");
    expect(lighting.forView(viewAt(0, 0))).toBeUndefined();
    expect(world.getField(eExposure, LightExposure2D, "enabled")).toBe(true);
    expect(world.getField(eAmbient, AmbientLight2D, "enabled")).toBe(true);
    expect(world.getField(ePoint, PointLight2D, "enabled")).toBe(true);
    expect(world.getField(eSun, DirectionalLight2D, "enabled")).toBe(true);
    expect(world.getField(eWall, LightOccluder2D, "enabled")).toBe(true);

    // 3. Keep only point light visible while occluder remains hidden: shadow ray must clear to NO_HIT.
    hidden.delete(ePoint);
    lighting.update(1, "medium");
    const unoccludedGroups = lighting.forView(viewAt(0, 0));
    expect(unoccludedGroups).toBeDefined();
    const pointRowNoWall = unoccludedGroups![0]!.batches[0]!.data[13] as number;
    expect(readAtlasDistance(pointRowNoWall, 0, 200)).toBeGreaterThan(190);
    expect(world.getField(eWall, LightOccluder2D, "enabled")).toBe(true);

    // 4. Unhide everything: exposure, ambient, directional, point, and occluder shadow all restore cleanly.
    hidden.clear();
    lighting.update(1, "medium");
    const restoredGroups = lighting.forView(viewAt(0, 0));
    expect(restoredGroups).toBeDefined();
    expect(restoredGroups![0]!.ambient[0]).toBeGreaterThan(0.5);
    const pointRowRestored = restoredGroups![0]!.batches[0]!.data[13] as number;
    expect(readAtlasDistance(pointRowRestored, 0, 200)).toBeLessThan(100);
  });
});
