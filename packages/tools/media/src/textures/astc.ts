import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import sharp from "sharp";

export const BLOCKS = ["4x4", "5x5", "6x6", "8x8"] as const;
export type Block = (typeof BLOCKS)[number];

const PACKAGE = "@gpu-tex-enc/astc";

/** Arm's encoder. The build for the oldest processors gives the same bytes as the faster ones. */
async function encoder(): Promise<string> {
  const file = createRequire(import.meta.url).resolve(`${PACKAGE}/package.json`);
  const { bin } = (await Bun.file(file).json()) as { bin: Readonly<Record<string, string>> };
  const path = bin[`astcenc-${process.platform}-${process.arch}-sse2`];
  if (path === undefined) {
    throw new Error(
      `${PACKAGE} has no encoder for ${process.platform} ${process.arch}; build the release on another machine, or remove the plugin "@takten/media/textures"`,
    );
  }
  return join(dirname(file), path);
}

/** An `.astc` file: linear, without mipmaps, with premultiplied alpha like every texture in the renderer. */
export async function toAstc(image: Uint8Array, block: Block): Promise<Uint8Array> {
  const { data, info } = await sharp(image)
    .autoOrient()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] as number;
    for (let c = i; c < i + 3; c++) data[c] = Math.round(((data[c] as number) * alpha) / 255);
  }
  const dir = await mkdtemp(join(tmpdir(), "engine-astc-"));
  try {
    const source = join(dir, "image.png");
    const result = join(dir, "image.astc");
    const { width, height } = info;
    await sharp(data, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 1 })
      .toFile(source);
    const child = Bun.spawn(
      [await encoder(), "-cl", source, result, block, "-thorough", "-silent"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(`astcenc ended with code ${code}: ${stdout}${stderr}`.trim());
    return await Bun.file(result).bytes();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
