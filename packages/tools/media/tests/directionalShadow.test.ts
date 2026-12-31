import { affine3D } from "@takten/math";
import { expect, test } from "bun:test";
import sharp from "sharp";
import { bakeDirectionalShadow, type ShadowCaster3D } from "../src/models/bake";

const zenith = { x: 0, y: 1, z: 0 };
const options = { side: 32, bakedTexelSize: 1, bakedHeightUnit: 0.01 };

function slab(x: number, y: number, z: number, size: number): ShadowCaster3D {
  return {
    world: { ...affine3D.identity(), m03: x, m13: y, m23: z },
    positions: new Float32Array([0, 0, 0, size, 0, 0, size, 0, size, 0, 0, size]),
    indices: new Uint16Array([0, 1, 2, 3, 2, 0]),
  };
}

// Read pixel coordinates in the bottom-up space used by both backends.
async function field(png: Uint8Array) {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const side = info.width;
  const offset = (layer: number, x: number, z: number) =>
    4 * (((layer + 1) * side - z - 1) * side + x);
  return (pageX: number, pageZ: number, x: number, z: number) => {
    const page = offset(0, pageX + side / 2, pageZ + side / 2);
    const layer = data[page + 2]!;
    if (!layer) return undefined;
    const row = offset(layer, data[page]! * 16, data[page + 1]! * 32 + 1 + z);
    const code = data.readUInt16LE(row + (x + 1) * 2);
    return code ? (code - 32768) * options.bakedHeightUnit : undefined;
  };
}

test("an editor request can interrupt a dense field before publication", async () => {
  const controller = new AbortController();
  const roof = slab(2, 6, -7, 3);
  const work = bakeDirectionalShadow(
    Array<ShadowCaster3D>(6000).fill(roof),
    zenith,
    options,
    controller.signal,
  );
  controller.abort(new Error("scene closed"));
  await expect(work).rejects.toThrow("scene closed");
});

test("the light sees the topmost transformed face across pages, regardless of winding and order", async () => {
  const light = { x: 1, y: 2, z: -2 };
  const roof = slab(2, 6, -7, 3);
  const floor = slab(-4, -2, -1, 6);
  const png = await bakeDirectionalShadow([floor, roof], light, options);
  expect(await bakeDirectionalShadow([roof, floor], light, options)).toEqual(png);
  const read = await field(png);
  for (const x of [-1, 0, 1]) {
    for (const z of [-1, 0, 1]) {
      expect(read(Math.floor(x / 30), Math.floor(z / 30), (x + 30) % 30, (z + 30) % 30)).toBe(6);
    }
  }
  expect(read(0, 0, 2, 2)).toBe(-2);
  expect(read(0, 0, 3, 2)).toBeUndefined();
  expect(read(1, 1, 0, 0)).toBeUndefined();
});

test("a roof ending exactly at a page corner shades all four filter footprints and leaves the doorway open", async () => {
  const read = await field(await bakeDirectionalShadow([slab(29, 2, 29, 1)], zenith, options));
  expect(read(0, 0, 29, 29)).toBe(2);
  expect(read(1, 0, -1, 29)).toBe(2);
  expect(read(0, 1, 29, -1)).toBe(2);
  expect(read(1, 1, -1, -1)).toBe(2);
  expect(read(1, 1, 0, 0)).toBeUndefined();
  expect(read(0, 0, 30, 30)).toBeUndefined();
});

test("an empty field transmits light and invalid geometry identifies the caster", async () => {
  const empty = await field(await bakeDirectionalShadow([], zenith, options));
  expect(empty(0, 0, 0, 0)).toBeUndefined();
  const good = slab(0, 3, 0, 2);
  const invalid = { ...good, indices: new Uint32Array([0, 1, 4]) };
  await expect(bakeDirectionalShadow([good, invalid], zenith, options)).rejects.toThrow(
    /caster 1 triangle 0/,
  );
  await expect(bakeDirectionalShadow([slab(0, 400, 0, 1)], zenith, options)).rejects.toThrow(
    /caster 0 vertex 0/,
  );
  await expect(bakeDirectionalShadow([slab(480, 2, 0, 1)], zenith, options)).rejects.toThrow(
    /caster 0 vertex 1/,
  );
  await expect(bakeDirectionalShadow([], { ...zenith, y: 0 })).rejects.toThrow(/positive Y/);
  await expect(bakeDirectionalShadow([], zenith, { side: 40 })).rejects.toThrow(/multiple of 32/);
});
