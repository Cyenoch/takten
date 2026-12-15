import type { PublishedAssets } from "@takten/build/runtime";
import { Effect } from "effect";

import { check, shots } from "./report";
import { BACKEND, makeApp } from "./scene";

const ASTC = "texture-compression-astc";

/** Counts the compressed uploads of the API in use and, with `astc` false, hides that the GPU reads ASTC. */
function watchUploads(astc: boolean) {
  const counter = { uploads: 0, stop() {} };
  if (BACKEND === "webgpu") {
    const queue = GPUQueue.prototype;
    const features = GPUSupportedFeatures.prototype;
    const { writeTexture } = queue;
    const { has } = features;
    queue.writeTexture = function (this: GPUQueue, to, data, layout, size) {
      if (to.texture.format.startsWith("astc")) counter.uploads++;
      writeTexture.call(this, to, data, layout, size as Iterable<number>);
    };
    features.has = function (this: GPUSupportedFeatures, name) {
      return (astc || name !== ASTC) && has.call(this, name);
    };
    counter.stop = () => {
      queue.writeTexture = writeTexture;
      features.has = has;
    };
    return counter;
  }
  const { prototype } = WebGL2RenderingContext;
  const { compressedTexImage2D, getExtension } = prototype;
  prototype.compressedTexImage2D = function (this: WebGL2RenderingContext, ...a: unknown[]) {
    counter.uploads++;
    (compressedTexImage2D as (...a: unknown[]) => void).apply(this, a);
  } as typeof compressedTexImage2D;
  prototype.getExtension = function (this: WebGL2RenderingContext, extension: string) {
    if (!astc && extension === "WEBGL_compressed_texture_astc") return null;
    return (getExtension as (name: string) => unknown).call(this, extension);
  } as typeof getExtension;
  counter.stop = () => void Object.assign(prototype, { compressedTexImage2D, getExtension });
  return counter;
}

async function gpuReadsAstc(): Promise<boolean> {
  if (BACKEND === "webgpu")
    return (await navigator.gpu.requestAdapter())?.features.has(ASTC) === true;
  const gl = document.createElement("canvas").getContext("webgl2");
  return gl?.getExtension("WEBGL_compressed_texture_astc") != null;
}

/** Draws the packed images and counts the compressed uploads. `astc` false is a GPU that cannot read them. */
async function draw(name: string, published: PublishedAssets, astc: boolean) {
  const counter = watchUploads(astc);
  try {
    const s = await makeApp(400, 300, { published });
    s.sprite("white.png", 200, 150, 400, 300, 0, { tint: 0x507090 });
    s.sprite("halves.png", 80, 80, 128, 128, 1);
    s.sprite("dome.png", 90, 220, 64, 64, 1);
    // Soft edges show whether the alpha is premultiplied once.
    s.sprite("ball.png", 220, 80, 144, 144, 1);
    s.sprite("ball.png", 250, 200, 48, 48, 1, { alpha: 0.5 });
    await Effect.runPromise(s.assets.whenLoaded());
    const stop = s.render.collectStats();
    s.frame();
    s.frame();
    const p = await s.pixels();
    const { textureBytes } = s.render.stats;
    stop();
    shots[`astc-${name}`] = p.png;
    s.dispose();
    return { all: p.all(), uploads: counter.uploads, textureBytes };
  } finally {
    counter.stop();
  }
}

async function compressedTextures() {
  const published = (await (await fetch("/astc.json")).json()) as PublishedAssets;
  const compressed = await draw("compressed", published, true);
  const plain = await draw("plain", published, false);
  let worst = 0;
  let total = 0;
  compressed.all.forEach((v, i) => {
    const off = Math.abs(v - (plain.all[i] as number));
    worst = Math.max(worst, off);
    total += off;
  });
  const mean = total / compressed.all.length;
  const readsAstc = await gpuReadsAstc();
  check(
    readsAstc
      ? "compressed textures: the atlas page as ASTC looks like its image and takes a quarter of the memory"
      : "compressed textures: this GPU reads no ASTC and gets the image; ASTC itself is NOT checked",
    compressed.uploads === (readsAstc ? 1 : 0) &&
      plain.uploads === 0 &&
      worst <= 32 &&
      mean < 0.5 &&
      (!readsAstc || compressed.textureBytes < plain.textureBytes / 3),
    {
      worst,
      mean,
      uploads: [compressed.uploads, plain.uploads],
      textureBytes: [compressed.textureBytes, plain.textureBytes],
    },
  );
}

export const ASTC_SUITES: Record<string, () => Promise<unknown>> = {
  "compressed-textures": compressedTextures,
};
