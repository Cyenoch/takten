import { join } from "node:path";
import sharp from "sharp";

/** RGBA8 material pages go through the release importer, including RGB below zero alpha. */
export async function groundImages(root: string) {
  async function write(
    name: string,
    side: number,
    pages: number,
    texel: (x: number, y: number, page: number) => number[],
  ) {
    const raw = { width: side, height: side * pages, channels: 4 as const };
    const data = new Uint8Array(raw.width * raw.height * 4);
    for (let y = 0; y < raw.height; y++)
      for (let x = 0; x < raw.width; x++)
        data.set(texel(x, y % side, Math.floor(y / side)), (y * side + x) * 4);
    await Bun.write(join(root, name + ".png"), await sharp(data, { raw }).png().toBuffer());
  }
  const colors = [
    [200, 6, 6],
    [6, 200, 6],
    [6, 6, 200],
    [200, 200, 6],
    [6, 200, 200],
    [200, 6, 200],
    [210, 80, 5],
    [150, 150, 150],
  ];
  await write("bank.layers", 16, 8, (x, y, page) => {
    const seam = x < 4 || y < 4;
    const height = page === 0 ? (seam ? 0 : 255) : 128;
    return [...colors[page]!, height];
  });
  await write("bump.layers", 16, 8, () => [128, 128, 220, 255]);
  await write("relief.layers", 16, 8, () => [204, 128, 220, 255]);
  await write("cavity.layers", 16, 8, () => [128, 128, 220, 0]);
  // Equal-height complementary pairs average to the reference's linear gray (150, 150, 150).
  await write("level.layers", 16, 8, (_x, _y, page) => {
    const color = page < 4 ? [220, 80, 80] : [80, 220, 80];
    return [...(page % 4 === 3 ? color.map((value) => 300 - value) : color), 128];
  });
  await write("half.srgba", 8, 1, (x) => [
    x < 2 ? 128 : 0,
    x >= 2 && x < 4 ? 128 : 0,
    x >= 4 ? 128 : 0,
    x >= 6 ? 0 : 128,
  ]);
  await write("weight-checker.srgba", 32, 1, (x, y) => [(x + y) % 2 ? 64 : 192, 0, 0, 128]);
  await write("pair.srgba", 1, 1, () => [255, 255, 0, 0]);
  await write("one.srgba", 1, 1, () => [255, 0, 0, 0]);
  await write("empty.srgba", 1, 1, () => [0, 0, 0, 0]);
  await write("reference.srgba", 32, 1, (x) => [
    ...colors[Math.floor(x / 4)]!.map((channel) =>
      Math.round(255 * (1.055 * (channel / 255) ** (1 / 2.4) - 0.055)),
    ),
    255,
  ]);
  for (const group of [0, 1])
    await write("band" + group + ".srgba", 32, 1, (x) =>
      [0, 1, 2, 3].map((component) => (Math.floor(x / 4) === 4 * group + component ? 255 : 0)),
    );
}
