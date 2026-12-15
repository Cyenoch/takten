import type { UniformData } from "pixi.js";

import { GLOBALS, textureBlock, uniformBlock } from "./wgsl";

/** The same in WGSL. A pass's fragment code defines `mainFragment(in: PassOut)`. */
const VERTEX = `${GLOBALS}
struct PassOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec2<f32>,
};
@vertex fn mainVertex(@location(0) aPosition: vec2<f32>) -> PassOut {
  var out: PassOut;
  out.vUv = aPosition;
  let up = sign(globalUniforms.uProjectionMatrix[1][1]);
  out.position = vec4<f32>(aPosition.x * 2.0 - 1.0, (aPosition.y * 2.0 - 1.0) * up, 0.0, 1.0);
  return out;
}`;

/** Both stages of a `FullscreenPass`. */
export function passWgsl(
  fragment: string,
  uniforms: Readonly<Record<string, UniformData>>,
  textures: readonly string[],
): string {
  const values = Object.keys(uniforms).length > 0;
  return [
    VERTEX,
    values ? uniformBlock("passValues", uniforms, 1, 0) : "",
    textureBlock(textures, 1, values ? 1 : 0),
    fragment,
  ].join("\n");
}
