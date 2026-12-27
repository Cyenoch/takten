import {
  Box2,
  DataTexture,
  FloatType,
  NearestFilter,
  RedFormat,
  RenderTarget,
  Vector2,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { WebGPURenderer } from "three/webgpu";
import { DepthPyramid } from "../src/three/hiz";
import { reflectionsGL } from "../src/three/reflectionsGL";
import { reflectionsGPU } from "../src/three/reflectionsGPU";
import { check } from "./report";
import { BACKEND } from "./scene";

/** Read the root texel, including non-zero native mips, on the real graphics API. */
export async function spatialHiz() {
  const webgl = BACKEND === "webgl2" ? new WebGLRenderer() : undefined;
  const gpu = webgl ? undefined : new WebGPURenderer();
  if (gpu) await gpu.init();
  const reduction = webgl ? reflectionsGL(webgl) : reflectionsGPU(gpu!);
  const scratch = new RenderTarget(1, 1, {
    type: FloatType,
    format: RedFormat,
    depthBuffer: false,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
  });
  gpu?.initRenderTarget(scratch);
  async function read(level: { target: RenderTarget; lod: number }, x = 0, y = 0) {
    const { target, lod } = level;
    if (gpu) {
      gpu.copyTextureToTexture(
        target.texture,
        scratch.texture,
        new Box2(new Vector2(x, y), new Vector2(x + 1, y + 1)),
        null,
        lod,
        0,
      );
      return (await gpu.readRenderTargetPixelsAsync(scratch, 0, 0, 1, 1))[0]!;
    }
    webgl!.setRenderTarget(target as WebGLRenderTarget, 0, lod);
    const gl = webgl!.getContext() as WebGL2RenderingContext;
    const result = new Uint32Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, result);
    if (gl.getError() !== gl.NO_ERROR) throw new Error("Hi-Z readback failed");
    return new Float32Array(result.buffer)[0]!;
  }
  try {
    for (const [width, height] of [
      [1, 1],
      [3, 3],
      [5, 5],
      [1, 17],
      [17, 1],
      [18, 22],
      [197, 129],
    ] as const) {
      const values = new Float32Array(width * height);
      const input = new DataTexture(values, width, height, RedFormat, FloatType);
      const hierarchy = new DepthPyramid(
        webgl ? WebGLRenderTarget : RenderTarget,
        width,
        height,
        reduction.type,
      );
      try {
        const samples: number[][] = [];
        const low = Math.fround(0.499991);
        const high = Math.fround(0.500009);
        for (const reversed of [false, true]) {
          const near = reversed ? high : low;
          values.fill(0.5);
          values[width === 5 ? 12 : values.length - 1] = near;
          input.needsUpdate = true;
          hierarchy.build(reduction, input, reversed);
          const root = hierarchy.levels.at(-1);
          if (!root) {
            check(
              "a single pixel uses only scene depth",
              width === 1 && height === 1 && hierarchy.bytes === 0,
              hierarchy.bytes,
            );
            break;
          }
          const seen = [await read(root)];
          if (width === 5) {
            // A central texel belongs to all four overlapping 3x3 footprints.
            const middle = hierarchy.levels[0]!;
            for (let y = 0; y < 2; y++)
              for (let x = 0; x < 2; x++) seen.push(await read(middle, x, y));
          }
          samples.push(seen);
        }
        if (samples.length)
          check(
            `Hi-Z retains nearest edge texels for both depth conventions at ${width}x${height}`,
            samples[0]!.every((d) => d === low) && samples[1]!.every((d) => d === high),
            samples,
          );
      } finally {
        hierarchy.dispose();
        input.dispose();
      }
    }
  } finally {
    scratch.dispose();
    reduction.dispose();
    webgl?.dispose();
    await gpu?.dispose();
  }
}
