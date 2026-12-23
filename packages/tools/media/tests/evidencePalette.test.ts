import { expect, test } from "bun:test";
import sharp from "sharp";
import { palettePng, readPalettePng } from "../src/models/evidence";

test("palette strips keep display order and duplicate roles across an opaque PNG round trip", async () => {
  const png = await palettePng({
    version: 1,
    palette: { z: "#00ff00", a: "#ff0000", b: "#00ff00" },
    paletteGroups: [{ id: "g", label: "G", swatches: ["z", "a"] }],
  });
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  expect([info.width, info.height, info.channels]).toEqual([3, 1, 3]);
  expect([...data]).toEqual([0, 255, 0, 255, 0, 0, 0, 255, 0]);
  const result = await readPalettePng(png);
  expect(result.colors).toEqual(["#00FF00", "#FF0000", "#00FF00"]);
  expect(Object.keys(result.palette.palette)).toHaveLength(3);
});

test("masking padding and explicitly compositing alpha retain exact sample counts", async () => {
  const png = await sharp(
    Uint8Array.from([7, 8, 9, 0, 255, 0, 0, 128, 255, 255, 255, 255, 255, 255, 255, 255]),
    { raw: { width: 2, height: 2, channels: 4 } },
  )
    .png()
    .toBuffer();
  await expect(readPalettePng(png)).rejects.toThrow(/1 pixels with partial alpha/);
  const result = await readPalettePng(png, { background: "#000000", maxColors: 2 });
  expect(result).toMatchObject({
    colors: ["#FFFFFF", "#800000"],
    frequencies: [2, 1],
    samples: 3,
    partialAlpha: 1,
    changedPixels: 0,
    originalCount: 2,
  });
});

test("the preview shows assigned weighted means, keeping direct reduction independent of encoder bit depth", async () => {
  const png = await sharp(Uint8Array.from([0, 0, 0, 2, 2, 2, 255, 255, 255]), {
    raw: { width: 3, height: 1, channels: 3 },
  })
    .png()
    .toBuffer();
  const result = await readPalettePng(png, { maxColors: 2, preview: true });
  expect(result).toMatchObject({
    colors: ["#010101", "#FFFFFF"],
    frequencies: [2, 1],
    changedPixels: 2,
    originalCount: 3,
  });
  expect([...(await sharp(result.png!).removeAlpha().raw().toBuffer())]).toEqual([
    0, 0, 0, 2, 2, 2, 255, 255, 255, 1, 1, 1, 1, 1, 1, 255, 255, 255,
  ]);
});

test("a 65,536-color image stays within a five-color cap after PNG encoding and decoding", async () => {
  const pixels = Buffer.alloc(256 * 256 * 3);
  for (let i = 0; i < 65536; i++) pixels.writeUIntBE(i, 3 * i, 3);
  const png = await sharp(pixels, { raw: { width: 256, height: 256, channels: 3 } })
    .png()
    .toBuffer();
  const result = await readPalettePng(png, { maxColors: 5, preview: true });
  expect(result.originalCount).toBe(65536);
  expect(result.colors.length).toBeLessThanOrEqual(5);
  expect(result.frequencies.reduce((sum, n) => sum + n, 0)).toBe(65536);
  const tiles = await sharp(result.png!).removeAlpha().raw().toBuffer();
  const colors = new Set<number>();
  let changed = 0;
  for (let i = 0; i < 65536; i++) {
    const rgb = tiles.readUIntBE((Math.floor(i / 256) * 512 + 256 + (i % 256)) * 3, 3);
    colors.add(rgb);
    if (rgb !== i) changed++;
  }
  expect(colors.size).toBe(result.colors.length);
  expect(changed).toBe(result.changedPixels);
});

test("invalid images fail before returning a partial palette", async () => {
  const empty = await sharp(Buffer.alloc(4), { raw: { width: 1, height: 1, channels: 4 } })
    .png()
    .toBuffer();
  await expect(readPalettePng(empty)).rejects.toThrow(/no visible samples/);
  await expect(readPalettePng(empty, { maxColors: 1 })).rejects.toThrow(/maxColors/);
  await expect(readPalettePng(new Uint8Array(8))).rejects.toThrow(/PNG/);
  await expect(readPalettePng(new Uint8Array(4 * 1024 * 1024 + 1))).rejects.toThrow(/4 MiB/);
  const big = await sharp({
    create: { width: 2049, height: 2048, channels: 3, background: "#112233" },
  })
    .png()
    .toBuffer();
  await expect(readPalettePng(big)).rejects.toThrow(/pixel limit/);
});
