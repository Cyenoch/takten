import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { boxMip } from "@takten/build";

import { astcBlocks as BLOCKS, packAstc } from "@takten/assets";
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

export interface AstcOptions {
  readonly block: Block;
  readonly mipmaps?: boolean;
  readonly role?: "color" | "data";
  readonly model?: boolean;
  readonly normalVariance?: boolean;
}

export interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export async function pixels(image: Uint8Array, flip = false): Promise<Pixels> {
  const {
    data,
    info: { width, height },
  } = await sharp(image)
    .autoOrient()
    .flip(flip)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { width, height, data };
}

export async function toAstc(
  image: Uint8Array,
  options: AstcOptions,
  baked?: Pixels[],
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const { block, mipmaps, role = "color", model } = options;
  if (role === "data" && !mipmaps) throw new Error("data maps require mipmaps: true");
  if (role === "data" && parseInt(block, 10) >= 6)
    throw new Error(`block ${block} is too large for data maps`);
  const base = baked?.[0] ?? (await pixels(image, !!mipmaps && !model));
  const { data } = base;
  if (!mipmaps && role === "color") {
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3]!;
      for (let c = i; c < i + 3; c++) data[c] = Math.round((data[c]! * alpha) / 255);
    }
  }
  const dir = await mkdtemp(join(tmpdir(), "engine-astc-"));
  try {
    const source = join(dir, "image.png");
    const result = join(dir, "image.astc");
    const binary = await encoder();
    const levels: Uint8Array[] = [];
    const srgb = !!mipmaps && role === "color";
    let { width, height } = base;
    let current = base.data;
    for (;;) {
      signal?.throwIfAborted();
      await sharp(current, { raw: { width, height, channels: 4 } })
        .png({ compressionLevel: 1 })
        .toFile(source);
      const child = Bun.spawn(
        [binary, srgb ? "-cs" : "-cl", source, result, block, "-thorough", "-silent"],
        { stdout: "pipe", stderr: "pipe", signal },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      signal?.throwIfAborted();
      if (code !== 0) throw new Error(`astcenc ended with code ${code}: ${stdout}${stderr}`.trim());
      const level = await Bun.file(result).bytes();
      if (!mipmaps) return level;
      levels.push(level);
      if (width === 1 && height === 1) return packAstc(levels, srgb);
      current = baked ? baked[levels.length]!.data : boxMip(current, width, height, srgb);
      width = Math.max(1, width >> 1);
      height = Math.max(1, height >> 1);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
