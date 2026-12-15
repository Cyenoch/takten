import { GlProgram, GpuProgram, type Shader, type TextureSource } from "pixi.js";

import type * as WebGPUCode from "./webgpu";

/** Set by releases: true where the build saw `backend: "webgpu"` when it called the game's `configure`. */
declare const ENGINE_WEBGPU: boolean | undefined;

let loaded: typeof WebGPUCode | undefined;

/** Pixi's WebGPU renderer and the engine's WGSL. Only a game that turns on WebGPU loads it. */
export async function loadWebGPU(): Promise<typeof WebGPUCode> {
  if (typeof ENGINE_WEBGPU === "undefined" || ENGINE_WEBGPU) {
    loaded ??= await import("./webgpu");
    return loaded;
  }
  throw new Error(
    '[render-pixi] this build has no WebGPU: it did not see backend: "webgpu" when it called configure() for the web, see the README of @takten/render',
  );
}

/** Undefined unless a renderer on this page asked for WebGPU. */
export const webGPUCode = (): typeof WebGPUCode | undefined => loaded;

export interface Programs {
  readonly glProgram: GlProgram;
  readonly gpuProgram?: GpuProgram;
}

/**
 * Every shader of this backend has a GLSL and a WGSL form, so one `Shader` draws on WebGL2 and on WebGPU. `wgsl` has
 * `mainVertex` and `mainFragment`, and is only called when WebGPU is loaded. A resource is named as in both: a texture as
 * its GLSL sampler and its WGSL texture, and WGSL also binds `<name>Sampler`, which WebGL does not read.
 *
 * `unfiltered` are textures of 32-bit floats, which WebGPU only binds when the layout says that nothing filters them.
 */
export function programs(
  name: string,
  gl: { readonly vertex: string; readonly fragment: string },
  wgsl: (code: typeof WebGPUCode) => string,
  unfiltered: readonly string[] = [],
): Programs {
  const glProgram = GlProgram.from({ ...gl, name });
  if (!loaded) return { glProgram };
  const source = wgsl(loaded);
  const stage = (entryPoint: string) => ({ source, entryPoint });
  const gpuProgram = GpuProgram.from({
    name,
    vertex: stage("mainVertex"),
    fragment: stage("mainFragment"),
  });
  for (const texture of unfiltered) {
    const at = gpuProgram.structsAndGroups.groups.find((g) => g.name === texture);
    const entry = at && gpuProgram.gpuLayout[at.group]?.find((e) => e.binding === at.binding);
    if (!entry?.texture) throw new Error(`[render-pixi] shader "${name}" has no "${texture}"`);
    entry.texture.sampleType = "unfilterable-float";
  }
  return { glProgram, gpuProgram };
}

/** Resources for a texture: the picture, and how WGSL samples it. */
export const textureResources = (name: string, source: TextureSource) => ({
  [name]: source,
  [`${name}Sampler`]: source.style,
});

/** Swaps a texture of a shader made with `textureResources`. */
export function setTexture(shader: Shader, name: string, source: TextureSource): void {
  const { resources } = shader;
  resources[name] = source;
  resources[`${name}Sampler`] = source.style;
}
