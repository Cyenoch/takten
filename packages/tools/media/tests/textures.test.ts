import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withAssetPaths, withCompressedTextures } from "@takten/build/runtime";
import { headlessForTests } from "@takten/platform/testing";
import { Effect } from "effect";
import sharp from "sharp";

import { testProjects } from "./project";

const newProject = testProjects();

setDefaultTimeout(60_000);

const WIDTH = 60;
const HEIGHT = 32;
/** An orange egg with a soft edge on nothing. The width is not a multiple of any block. */
const RGBA = Buffer.alloc(WIDTH * HEIGHT * 4);
for (let i = 0; i < WIDTH * HEIGHT; i++) {
  const distance = Math.hypot((i % WIDTH) - 30, Math.floor(i / WIDTH) - 16);
  RGBA.set([255, 160, 64, Math.max(0, Math.min(1, 12.5 - distance / 1.2)) * 255], i * 4);
}
const EGG = new Uint8Array(
  await sharp(RGBA, { raw: { width: WIDTH, height: HEIGHT, channels: 4 } })
    .png()
    .toBuffer(),
);

const project = (name: string, astc: object[]) =>
  newProject(
    name,
    { use: "@takten/media/textures", config: { astc } },
    { "assets/egg.png": EGG, "assets/lut.png": EGG },
  );

/** The pixels of an `.astc` file, by Arm's own decoder. */
async function decode(astc: Uint8Array): Promise<Buffer> {
  const file = createRequire(import.meta.url).resolve("@gpu-tex-enc/astc/package.json");
  const { bin } = await Bun.file(file).json();
  const dir = await mkdtemp(join(tmpdir(), "engine-astc-test-"));
  try {
    await Bun.write(join(dir, "in.astc"), astc);
    const encoder = join(dirname(file), bin[`astcenc-${process.platform}-${process.arch}-sse2`]);
    const child = Bun.spawn([
      encoder,
      "-dl",
      join(dir, "in.astc"),
      join(dir, "out.png"),
      "-silent",
    ]);
    expect(await child.exited).toBe(0);
    return await sharp(join(dir, "out.png")).ensureAlpha().raw().toBuffer();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a chosen image ships twice, and the game gets the ASTC form with premultiplied alpha", async () => {
  const {
    assets: assetsService,
    project: opened,
    root,
  } = await project("chosen", [{ include: ["egg.png"] }]);
  const out = join(root, "out");
  const { published, changes } = await assetsService.publish(opened, "wechat", out, {
    hashNames: false,
  });
  const files = [...new Bun.Glob("assets/**/*").scanSync(out)].sort();
  expect(files).toEqual(["assets/egg.png", "assets/egg.png.astc.bin", "assets/lut.png"]);
  const extra = Bun.file(join(out, "assets/egg.png.astc.bin")).size;
  expect(changes).toEqual([
    {
      by: "textures",
      from: ["egg.png"],
      to: `egg.png and its ASTC form, which adds ${extra} B:`,
      bytesBefore: EGG.length,
      bytesAfter: EGG.length + extra,
    },
  ]);

  const { compressed = [], ...assets } = published;
  const readFile = (path: string) => Bun.file(join(out, path)).bytes();
  const platform = withCompressedTextures(
    withAssetPaths(headlessForTests({ readFile }), assets),
    compressed,
  );
  expect(platform.compressedTexture?.("lut.png")).toBeUndefined();
  const astcEffect = platform.compressedTexture?.("egg.png");
  if (!astcEffect) throw new Error("expected compressedTexture for egg.png");
  const astc = await Effect.runPromise(astcEffect);
  // Magic number, blocks of 4x4x1, and the size in pixels.
  expect([...astc.subarray(0, 16)]).toEqual([
    0x13,
    0xab,
    0xa1,
    0x5c,
    4,
    4,
    1,
    WIDTH,
    0,
    0,
    HEIGHT,
    0,
    0,
    1,
    0,
    0,
  ]);
  expect(astc.length).toBe(16 + 15 * 8 * 16);
  const pixels = await decode(astc);
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = RGBA[i + 3] as number;
    for (let c = 0; c < 4; c++) {
      const value = c === 3 ? alpha : ((RGBA[i + c] as number) * alpha) / 255;
      expect(Math.abs((pixels[i + c] as number) - value)).toBeLessThan(20);
    }
  }
});

test("a game without such textures does not contain the code that unpacks them", async () => {
  const none = await newProject("none", { use: "@takten/build/images" }, { "assets/egg.png": EGG });
  const some = await project("some", [{ include: ["egg.png"], block: "6x6" }]);
  const unpacks = async ({ run }: typeof none) =>
    (await run("wechat")).modules.some((file) => file.includes("/node_modules/fflate/"));
  expect(await unpacks(some)).toBe(true);
  expect(await unpacks(none)).toBe(false);
});

test("a pattern that matches no image fails, so that a renamed image is noticed", async () => {
  const { run } = await project("typo", [{ include: ["egg.png", "eggs/*.png"] }]);
  await expect(run("web")).rejects.toThrow('no image of the build matches "eggs/*.png"');
});
