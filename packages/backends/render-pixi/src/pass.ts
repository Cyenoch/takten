import type { GlobalShaderParamsDef } from "@takten/render";
import {
  Container,
  Geometry,
  Mesh,
  Shader,
  State,
  Texture,
  UniformGroup,
  type BLEND_MODES,
  type TextureSource,
  type Renderer,
  type UniformData,
  type WebGLRenderer,
  type WebGPURenderer,
} from "pixi.js";

import type { Drawable } from "./device";
import { createGlobalUniformGroup } from "./globalUbo";
import { programs, setTexture, textureResources } from "./programs";
import type * as WebGPUCode from "./webgpu";

/** Draws one quad over the whole target. `vUv` is 0..1 from its top-left corner. */
const VERTEX = `#version 300 es
in vec2 aPosition;
uniform mat3 uProjectionMatrix;
out vec2 vUv;
void main() {
  vUv = aPosition;
  // The projection is upside down between the canvas and a texture.
  float up = sign(uProjectionMatrix[1][1]);
  gl_Position = vec4(aPosition.x * 2.0 - 1.0, (aPosition.y * 2.0 - 1.0) * up, 0.0, 1.0);
}`;

/** A triangle strip with the diagonal of Pixi's batched quads: rasterizers place a picture a little differently for each. */
export const unitQuad = () => new Float32Array([1, 0, 0, 0, 1, 1, 0, 1]);

function copyUniformGroup<T extends Record<string, UniformData>>(
  src: UniformGroup<T>,
  dst: UniformGroup<T>,
): void {
  const s = src.uniforms as Record<string, unknown>;
  const d = dst.uniforms as Record<string, unknown>;
  for (const key in s) {
    const sv = s[key];
    const dv = d[key];
    if (sv instanceof Float32Array && dv instanceof Float32Array) {
      dv.set(sv);
    } else {
      d[key] = sv;
    }
  }
}

/**
 * Encodes one quad draw directly into the active render pass without re-entering `renderer.render()`.
 * Uses Pixi's `uniformBatch` or a caller-provided UBO pool on WebGPU so sequential draws never stomp UBOs.
 */
export function drawQuadInPass<T extends Record<string, UniformData>>(
  renderer: Renderer,
  geometry: Geometry,
  shader: Shader,
  state: State,
  uniformName?: string,
  primaryGroup?: UniformGroup<T>,
  uboPool?: UniformGroup<T>[],
  uboIndex = 0,
  makeUniforms?: () => T,
): number {
  const isWebGpu = renderer.name === "webgpu";
  const uniformBatch = isWebGpu
    ? (
        renderer.renderPipes as unknown as {
          uniformBatch?: { getUboResource(group: UniformGroup): unknown };
        }
      )?.uniformBatch
    : undefined;
  let nextIndex = uboIndex;
  let activeGroup = primaryGroup;
  if (isWebGpu && primaryGroup && !uniformBatch && uboPool && makeUniforms) {
    let pooled = uboPool[nextIndex];
    if (!pooled) {
      pooled = new UniformGroup(makeUniforms(), { ubo: true });
      uboPool[nextIndex] = pooled;
    }
    nextIndex++;
    copyUniformGroup(primaryGroup, pooled);
    pooled.update();
    activeGroup = pooled;
  } else {
    primaryGroup?.update();
  }
  const { bindGroup } = renderer.globalUniforms;
  try {
    if (isWebGpu) {
      if (uniformName && activeGroup) {
        shader.resources[uniformName] = uniformBatch
          ? uniformBatch.getUboResource(activeGroup)
          : activeGroup;
      }
      shader.groups[0] = bindGroup;
      (renderer as WebGPURenderer).encoder.draw({ geometry, shader, state });
    } else {
      const webgl = renderer as WebGLRenderer;
      shader.groups[100] = bindGroup;
      webgl.shader.bind(shader);
      webgl.geometry.bind(geometry, shader.glProgram);
      webgl.state.set(state);
      webgl.geometry.draw(geometry.topology);
    }
  } finally {
    if (isWebGpu && uniformName && primaryGroup) {
      shader.resources[uniformName] = primaryGroup;
    }
  }
  return nextIndex;
}

/** A fragment shader of a pass in both languages. The WGSL reads the uniforms as `passValues.<name>`. */
export interface PassFragment {
  readonly gl: string;
  readonly wgsl: (code: typeof WebGPUCode) => string;
}

/** A full-screen fragment shader with its uniforms and textures. It overwrites the target unless it has a blend mode. */
export class FullscreenPass<
  U extends Record<string, UniformData> = Record<string, UniformData>,
  T extends string = string,
> {
  readonly uniforms: UniformGroup<U>["uniforms"];
  readonly root = new Container();
  private readonly mesh: Mesh<Geometry, Shader>;
  private readonly textures: readonly T[];

  constructor(
    fragment: PassFragment,
    uniforms: U,
    textures: readonly T[],
    blend: BLEND_MODES = "none",
    globals?: GlobalShaderParamsDef,
  ) {
    const group = new UniformGroup(uniforms, { ubo: true });
    this.uniforms = group.uniforms;
    this.textures = textures;
    const values = Object.keys(uniforms).length > 0;
    const shader = new Shader({
      ...programs("pass", { vertex: VERTEX, fragment: fragment.gl }, (code) =>
        code.passWgsl(fragment.wgsl(code), uniforms, textures),
      ),
      resources: {
        ...(values && { passValues: group }),
        ...Object.assign(
          {},
          ...textures.map((name) => textureResources(name, Texture.EMPTY.source)),
        ),
        ...(globals && { taktenGlobals: createGlobalUniformGroup(globals) }),
      },
    });
    const geometry = new Geometry({
      attributes: { aPosition: { buffer: unitQuad(), format: "float32x2" } },
      topology: "triangle-strip",
    });
    this.mesh = new Mesh({ geometry, shader });
    // Set once: Pixi stops following the blend mode of a mesh after it has been "none".
    this.mesh.blendMode = blend;
    this.mesh.state.blendMode = blend;
    this.root.addChild(this.mesh);
  }

  setGlobalGroup(group: UniformGroup | undefined): void {
    const shader = this.mesh.shader as Shader;
    if (group && shader.resources.taktenGlobals !== group) {
      shader.resources.taktenGlobals = group;
    }
  }

  /** For compiling it. */
  into(target: Texture): Drawable {
    const { geometry, shader, state } = this.mesh;
    return { geometry, shader: shader as Shader, state, target };
  }

  draw(renderer: Renderer, textures: Record<T, TextureSource>, target: Texture): void {
    const shader = this.mesh.shader as Shader;
    for (const name of this.textures) setTexture(shader, name, textures[name]);
    renderer.render({ container: this.root, target, clear: false });
    // Nothing keeps a texture bound that the next pass writes to or that the pool throws away.
    for (const name of this.textures) setTexture(shader, name, Texture.EMPTY.source);
  }

  destroy(): void {
    const { geometry, shader } = this.mesh;
    this.root.destroy({ children: true });
    geometry.destroy(true);
    shader?.destroy();
  }
}
