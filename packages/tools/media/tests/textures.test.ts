import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readAstc } from "@takten/assets";
import { withAssetPaths, withCompressedTextures } from "@takten/build/runtime";
import { headlessForTests } from "@takten/platform/testing";
import { Effect } from "effect";
import sharp from "sharp";

import { varianceMips } from "../src/textures/variance";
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

test("remote ASTC images satisfy their rule along with the original fallback", async () => {
  const plugin = {
    use: "@takten/media/textures",
    config: { astc: [{ include: ["island/egg.png"] }] },
  };
  const { run } = await newProject("remote-textures", plugin, {
    "assets/island/egg.png": EGG,
    "takten.json": JSON.stringify({
      name: "remote-textures",
      plugins: [plugin],
      remoteUrl: "https://cdn.example.com/game/",
      subpackages: { island: { assets: ["island/**"], remote: true } },
    }),
  });
  const out = await run("wechat");
  const images = out.remote.filter((file) => file.asset === "island/egg.png");
  expect(images.map((file) => file.name.split(".").at(-1)).sort()).toEqual(["bin", "png"]);
});

test("native images retain the source without packing an unused ASTC variant", async () => {
  const {
    assets,
    project: opened,
    root,
  } = await project("native-textures", [{ include: ["egg.png"] }]);
  const { published } = await assets.publish(opened, "native", join(root, "out"), {
    hashNames: false,
  });
  expect(published.files["egg.png"]).toBeDefined();
  expect(published.files["egg.png.astc"]).toBeUndefined();
});

test("a pattern that matches no image fails, so that a renamed image is noticed", async () => {
  const { run } = await project("typo", [{ include: ["egg.png", "eggs/*.png"] }]);
  await expect(run("web")).rejects.toThrow('no image of the build matches "eggs/*.png"');
});

test("NPOT color chains are linear-light, deterministic and validated before upload", async () => {
  const raster = Buffer.alloc(300 * 180 * 4, 255);
  for (let i = 0; i < raster.length; i += 8) raster.fill(0, i, i + 3);
  const png = await sharp(raster, { raw: { width: 300, height: 180, channels: 4 } })
    .png()
    .toBuffer();
  async function build(name: string) {
    const { assets, project, root } = await newProject(
      name,
      {
        use: "@takten/media/textures",
        config: { astc: [{ include: ["floor.png"], block: "8x8", mipmaps: true }] },
      },
      { "assets/floor.png": png },
    );
    const out = join(root, "out");
    const { published } = await assets.publish(project, "wechat", out, { hashNames: false });
    const platform = withCompressedTextures(
      withAssetPaths(
        headlessForTests({ readFile: (path) => Bun.file(join(out, path)).bytes() }),
        published,
      ),
      published.compressed!,
    );
    expect(await Effect.runPromise(platform.fetchBytes("floor.png"))).toEqual(new Uint8Array(png));
    return Effect.runPromise(platform.compressedTexture!("floor.png")!);
  }
  const bytes = await build("chain-a");
  expect(await build("chain-b")).toEqual(bytes);
  const { levels, transfer } = readAstc(bytes, "floor.png");
  expect(transfer).toBe("srgb");
  expect(levels.map((m) => [m.width, m.height])).toEqual([
    [300, 180],
    [150, 90],
    [75, 45],
    [37, 22],
    [18, 11],
    [9, 5],
    [4, 2],
    [2, 1],
    [1, 1],
  ]);
  const mip = await decode(
    Uint8Array.from([19, 171, 161, 92, 8, 8, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0, ...levels.at(-1)!.data]),
  );
  expect(Math.abs(mip[0]! - 188)).toBeLessThan(3);
  expect(() => readAstc(bytes.subarray(0, -1), "floor.png")).toThrow(/floor.png/);
  bytes[20] = bytes[20]! ^ 1;
  expect(() => readAstc(bytes, "floor.png")).toThrow(/floor.png.*checksum/);
});

test("a shipping mini-game accounts for every ASTC block without a runtime transcoder", async () => {
  const png = await sharp({
    create: { width: 1024, height: 1024, channels: 4, background: "green" },
  })
    .png()
    .toBuffer();
  const { run } = await newProject(
    "chain-audit",
    {
      use: "@takten/media/textures",
      config: { astc: [{ include: ["floor.png"], block: "8x8", mipmaps: true }] },
    },
    { "assets/floor.png": png },
  );
  const output = await run("wechat");
  expect(
    output.modules.filter((path) =>
      /basis_transcoder|basisu|ktx2loader|gpu-tex-enc|astcenc/i.test(path),
    ),
  ).toEqual([]);
  const variant = output.files.find((file) => file.path.endsWith(".astc.bin"))!;
  expect(variant.bytes).toBeGreaterThan(0);
  const cost = output.budgetReport!.files.find((item) => item.path === variant.path)!;
  expect(cost.variants).toContain("mipmaps");
  expect(cost.gpuBytes).toBe((16384 + 4096 + 1024 + 256 + 64 + 16 + 4 + 1 + 1 + 1 + 1) * 16);
  expect(cost.bytes).toBe(variant.bytes);
});

test("large blocks cannot be selected for numeric maps", async () => {
  const { run } = await project("bad-normal", [
    { include: ["egg.png"], block: "12x12", role: "data", mipmaps: true },
  ]);
  await expect(run("wechat")).rejects.toThrow(/egg.png.*data maps/);
});

test("paired mip chains carry unresolved normal variance through flat and checkerboard regions", () => {
  const normal = { width: 32, height: 8, data: new Uint8Array(32 * 8 * 4) };
  const roughness = { ...normal, data: new Uint8Array(normal.data.length) };
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 32; x++) {
      const bump = x < 16 ? ((x + y) % 2 ? 45 : -45) : 0;
      normal.data.set([128 + bump, 128, 240, 255], 4 * (y * 32 + x));
      roughness.data.set([16, 26, 170, 255], 4 * (y * 32 + x));
    }
  const result = varianceMips(normal, roughness);
  expect(result).toEqual(varianceMips(normal, roughness));
  expect(result.roughness[0]!.data).toEqual(roughness.data);
  const levels = result.roughness.slice(1, 5);
  const green = levels.map((m) => m.data[1]!);
  expect(green[0]).toBeGreaterThan(26);
  expect(green).toEqual(green.toSorted((a, b) => a - b));
  for (const level of levels) expect(level.data.slice(-4)).toEqual(Uint8Array.of(16, 26, 170, 255));
  expect(result.normals[1]!.data[2]).toBe(255);
});
