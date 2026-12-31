import { expect, test } from "bun:test";
import { affine3D, createRng } from "@takten/math";
import { LightClusters, project3D, projectionSpan3D, view3D } from "./index";

test("an offset orthographic view packs bottom-up tiles followed by linear depth bands", () => {
  const grid = new LightClusters();
  grid.begin(33, true, 1, 25, 0.5, 0.5, -0.25, 0.125);
  // This receiver lands in column 1, row 1, band 5. The two lights straddle a word boundary.
  grid.add(31, -1.125, -1.5, 6.5, 0.05);
  grid.add(32, -1.125, -1.5, 6.5, 0.05);
  const { columns, rows, depthSlice } = LightClusters;
  const band = depthSlice(6.5, true, 1, grid.depthScale, grid.depthBias);
  const tileOffset = (columns + 1) * grid.words;
  const bandOffset = (columns * rows + band) * grid.words;
  expect(band).toBe(5);
  expect(grid.words).toBe(2);
  expect(grid.masks[tileOffset]).toBe(0x80000000);
  expect(grid.masks[tileOffset + 1]).toBe(1);
  expect(grid.masks[bandOffset]).toBe(0x80000000);
  expect(grid.masks[bandOffset + 1]).toBe(1);
  expect(grid.includes(31, -0.8125, -0.625, 6.5)).toBe(true);
  expect(grid.includes(32, -0.8125, -0.625, 6.5)).toBe(true);
  expect(grid.includes(31, 0, -0.625, 6.5)).toBe(false);
  expect(grid.includes(32, -0.8125, -0.625, 8)).toBe(false);
});

test("an invalid slot cannot spill into the next tile or the previous view", () => {
  const grid = new LightClusters();
  for (const count of [257, -1, 0.5]) {
    expect(() => grid.begin(count, true, 1, 25, 1, 1)).toThrow(RangeError);
  }
  grid.begin(32, true, 1, 25, 1, 1);
  grid.add(0, 0, 0, 3, 0.25);
  expect(() => grid.add(32, 0, 0, 3, 1)).toThrow(RangeError);
  expect(grid.includes(32, 0, 0, 3)).toBe(false);
  grid.begin(0, true, 1, 25, 1, 1);
  expect(grid.words).toBe(0);
  expect(grid.includes(0, 0, 0, 3)).toBe(false);
  expect(() => grid.add(0, 0, 0, 3, 1)).toThrow(RangeError);
});

test("perspective masks cover off-axis spheres, near-plane crossings and offscreen emitters", () => {
  const grid = new LightClusters();
  grid.begin(6, false, 1, 4096, 2, 1.5, -0.3, 0.2);
  grid.add(0, 3, -2, 10, 0.1);
  // Two bands per octave. Depth 10 lies in band 6, not the first linear band.
  const { depthScale, depthBias } = grid;
  expect(LightClusters.depthSlice(10, false, 1, depthScale, depthBias)).toBe(6);
  expect(LightClusters.depthSlice(0, false, 1, depthScale, depthBias)).toBe(0);
  expect(LightClusters.depthSlice(4096, false, 1, depthScale, depthBias)).toBe(
    LightClusters.slices - 1,
  );
  expect(grid.masks[144 + 6]).toBe(1);
  expect(grid.includes(0, 0.3, -0.1, 10)).toBe(true);
  expect(grid.includes(0, 0.3, -0.1, 16)).toBe(false);
  grid.add(1, 0.4, 0.1, -0.2, 1.5);
  expect(grid.includes(1, 0.5, 0.35, 1)).toBe(true);
  expect(grid.includes(1, 0.5, 0.35, 16)).toBe(false);
  grid.add(2, 7, 0, 10, 1);
  expect(grid.includes(2, 0.98, 0.2, 10)).toBe(true);
  grid.add(3, 0, 0, -2, 1);
  expect(grid.includes(3, -0.3, 0.2, 1)).toBe(false);
  grid.add(4, 0, 0, 4096.1, 0.4);
  grid.add(5, 0, 0, 4097, 0.4);
  expect(grid.includes(4, -0.3, 0.2, 4096)).toBe(true);
  expect(grid.includes(5, -0.3, 0.2, 4096)).toBe(false);
});

test("all 256 lights can overlap, then two views can shrink and reuse their own storage", () => {
  const street = new LightClusters();
  const inset = new LightClusters();
  const storage = street.masks;
  street.begin(256, false, 0.1, 80, 1, 1);
  for (let i = 0; i < 255; i++) street.add(i, 0, 0, 30, 200);
  street.add(255, -200, 100, -50, 0);
  expect(street.words).toBe(8);
  expect(street.masks.byteLength).toBe(5376);
  expect(street.masks.every((word) => word === 0xffffffff)).toBe(true);

  inset.begin(1, true, 1, 25, 1, -1);
  inset.add(0, -0.5, 0.5, 15, 0.1);
  expect(inset.includes(0, -0.5, -0.5, 15)).toBe(true);
  expect(inset.includes(0, -0.5, 0.5, 15)).toBe(false);
  expect(street.includes(255, 1, -1, 80)).toBe(true);

  for (const count of [1, 8, 9, 16, 17, 31, 32, 33, 64, 96, 256]) {
    street.begin(count, true, 1, 25, 1, 1);
    expect(street.masks).toBe(storage);
    expect(street.words).toBe(Math.ceil(count / 32));
    expect(street.masks.subarray(0, 168 * street.words).every((word) => word === 0)).toBe(true);
    street.add(count - 1, 50, 0, 50, 0);
    expect(street.includes(count - 1, -1, 1, 1)).toBe(true);
  }
  expect(inset.includes(0, -0.5, -0.5, 15)).toBe(true);
  inset.begin(1, true, 1, 25, 1, -1);
  inset.add(0, 0.5, -0.5, 5, 0.1);
  expect(inset.includes(0, -0.5, -0.5, 15)).toBe(false);
  expect(inset.includes(0, 0.5, 0.5, 5)).toBe(true);
});

test("all eight frustum corners use finite, clamped cells at both clip planes", () => {
  const grid = new LightClusters();
  for (const ortho of [false, true]) {
    grid.begin(256, ortho, 0.125, 4096, 1, 1);
    let slot = 248;
    for (const depth of [0.125, 4096]) {
      const scale = ortho ? 1 : depth;
      const slice = LightClusters.depthSlice(depth, ortho, 0.125, grid.depthScale, grid.depthBias);
      expect(slice).toBe(depth === 0.125 ? 0 : 23);
      for (const x of [-1, 1]) {
        for (const y of [-1, 1]) {
          grid.add(slot, x * scale, y * scale, depth, 0.001);
          expect(grid.includes(slot, x, y, depth)).toBe(true);
          expect(grid.includes(slot, -x, -y, depth)).toBe(false);
          slot++;
        }
      }
    }
  }
});

test("f32 rounding at tile and depth boundaries cannot hide a light", () => {
  const grid = new LightClusters();
  grid.begin(1, true, 1, 25, 1, 1);
  grid.add(0, -2e-8, 0, 2 - 5e-8, 1e-8);
  // Adding 1 to the projected X and uploading the depth both round upward in f32.
  expect(grid.includes(0, -2e-8, 0, 2 - 5e-8)).toBe(true);
  expect(grid.includes(0, 0, 0, 2)).toBe(true);

  grid.begin(1, false, 9999.9, 10000.1, 1, 1);
  grid.add(0, 0, 0, 10000, 0.0001);
  // At log2(10000), one f32 ULP is 2^-20. A narrow lens amplifies the log2 error.
  for (const error of [-3, 0, 3]) {
    const d = Math.fround(Math.log2(10000)) + error * 2 ** -20;
    const slice = Math.floor(Math.fround(d * grid.depthScale) + grid.depthBias);
    expect(grid.masks[144 + slice]).toBe(1);
  }
});

test("empty corners of a finite light's projected bounds stay clear", () => {
  const grid = new LightClusters();
  for (const ortho of [true, false]) {
    grid.begin(1, ortho, 0.1, 50, 1, 1);
    grid.add(0, 0, 0, 4, ortho ? 0.625 : 2);
    expect(grid.includes(0, 0.51, 0, ortho ? 4 : 3)).toBe(true);
    expect(grid.includes(0, 0.51, 0.6, 4)).toBe(false);

    // Only a small cap reaches the near plane, even though the eye lies inside the sphere.
    grid.begin(1, ortho, 1, 50, 1, 1);
    grid.add(0, 0, 0, -1, 2.01);
    expect(grid.includes(0, 0.19, 0, 1)).toBe(true);
    expect(grid.includes(0, 0.8, 0, 1)).toBe(false);
  }
});

test("dense light coverage needs both the viewport and the depth range in the current view", () => {
  const grid = new LightClusters();
  grid.begin(0, true, 1, 25, 1, 1);
  expect(grid.dense).toBe(false);
  for (const count of [4, 64, 256]) {
    grid.begin(count, true, 1, 25, 1, 1);
    for (let i = 0; i < count; i++) grid.add(i, 0, 0, 13, 15);
    expect(grid.dense).toBe(true);
    expect(grid.includes(count - 1, -1, 1, 25)).toBe(true);

    grid.begin(count, true, 1, 25, 1, 1);
    for (let i = 0; i < count; i++) grid.add(i, 0, 0, i % 2 ? 3 : 23, 2);
    expect(grid.dense).toBe(false);
    grid.begin(count, true, 1, 25, 0.05, 0.05);
    for (let i = 0; i < count; i++) grid.add(i, 22, 22, 13, 15);
    expect(grid.dense).toBe(false);

    grid.begin(count, false, 0.01, 100000, 1, 1);
    for (let i = 0; i < count; i++) grid.add(i, 0, 0, -100, 0);
    expect(grid.dense).toBe(true);
    expect(grid.includes(count - 1, 1, -1, 0.01)).toBe(true);

    grid.begin(count, false, 0.01, 100000, 5, 5);
    for (let i = 0; i < count; i++) {
      const depth = i % 2 ? 0.05 : 50000;
      grid.add(i, 0, 0, depth, depth / 2);
    }
    expect(grid.dense).toBe(false);
  }
});

test("direct traversal is preferred only when very few light-cell pairs can be skipped", () => {
  const grid = new LightClusters();
  for (const full of [27, 28]) {
    grid.begin(32, true, 1, 25, 1, 1);
    for (let i = 31; i >= 0; i--) grid.add(i, 0, 0, 12, i < full ? 0 : 0.01);
    expect(grid.dense).toBe(full === 28);
    expect(grid.includes(31, 0, 0, 12)).toBe(true);
    expect(grid.includes(31, 1, 1, 25)).toBe(false);
  }
});

for (const lens of [
  { kind: "orthographic", height: 12 },
  { kind: "perspective", fovY: Math.PI / 3 },
] as const) {
  test(`${lens.kind} candidates match testing every point and spot at the projected receivers`, () => {
    const viewport = { x: 51, y: 34, width: 320, height: 180 };
    const view = view3D({
      viewport,
      pose: affine3D.identity(),
      clearColor: 0,
      projection: { ...lens, near: 0.1, far: 50 },
    });
    const { projection } = view;
    const grid = new LightClusters();
    const scaleY = 2 / projectionSpan3D(projection, 1);
    const scaleX = (scaleY * viewport.height) / viewport.width;
    const random = createRng(42);
    const lights = Array.from({ length: 96 }, (_, i) => ({
      x: random() * 18 - 9,
      y: random() * 10 - 5,
      depth: random() * 12 + 4,
      range: 1.6 + random() * 3.4,
      coneCos: i % 2 === 0 ? 0 : 0.8,
    }));
    grid.begin(
      lights.length,
      projection.kind === "orthographic",
      projection.near,
      projection.far,
      scaleX,
      scaleY,
    );
    for (const [i, light] of lights.entries()) {
      // Spots face down -Z. Their tight bounding spheres touch the apex and outer rim.
      const offset = light.coneCos ? light.range / (2 * light.coneCos) : 0;
      grid.add(i, light.x, light.y, light.depth + offset, offset || light.range);
    }

    let direct = 0;
    let clustered = 0;
    let candidates = 0;
    let tested = 0;
    for (const depth of [6, 12, 18]) {
      for (let y = -5; y <= 5; y++) {
        for (let x = -9; x <= 9; x++) {
          const point = project3D(view, { x, y, z: -depth });
          if (point.kind !== "visible") continue;
          const u = (2 * (point.x - viewport.x)) / viewport.width - 1;
          const v = 1 - (2 * (point.y - viewport.y)) / viewport.height;
          for (let i = 0; i < lights.length; i++) {
            const light = lights[i]!;
            const dz = depth - light.depth;
            const distance = Math.hypot(x - light.x, y - light.y, dz);
            const included = grid.includes(i, u, v, depth);
            tested++;
            if (included) candidates++;
            if (distance > light.range || (light.coneCos && dz < distance * light.coneCos))
              continue;
            direct++;
            if (included) clustered++;
          }
        }
      }
    }
    expect(direct).toBeGreaterThan(100);
    expect(clustered).toBe(direct);
    expect(candidates).toBeLessThan(tested / 4);
  });
}
