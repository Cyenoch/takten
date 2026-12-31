import type { Node } from "three/webgpu";
import { bool, mix, screenCoordinate, uniform, uniformTexture, vec4, wgslFn } from "three/tsl";
import { InkUniforms, type InkInput } from "./ink";
import { visibilityWGSL } from "./visibilityGPU";

const ink = wgslFn<Record<string, Node>>(`
fn tkInkFactor(pixel:vec2f, surfaces:texture_2d<f32>, depth:texture_depth_2d,
               inv:mat4x4f, thresholds:vec3f, reversed:bool) -> f32 {
  let size = vec2i(textureDimensions(surfaces, 0));
  let p = vec2i(pixel);
  var point:array<vec3f,4>;
  var normal:array<vec3f,4>;
  var sky = 0;
  for (var i=0; i<4; i++) {
    let q = clamp(p + vec2i(i & 1, i >> 1u), vec2i(0), size - 1);
    let d = textureLoad(depth, q, 0);
    if (d == select(1.0,0.0,reversed)) { sky++; continue; }
    point[i] = tkPoint(q,d,size,inv);
    normal[i] = tkNormal(textureLoad(surfaces, q, 0).rg);
  }
  if (sky > 0) { return select(1.0,0.0,sky == 4); }
  let view = select(normalize(point[0]),vec3f(0,0,1),inv[2].w == 0.0);
  let graze = 1.0 - saturate(abs(dot(normal[0],view)));
  let threshold = thresholds.x * (1.0 + thresholds.z * graze * graze * graze);
  var grad = vec2f(0.0);
  for (var i=0; i<2; i++) {
    let delta = point[i] - point[3-i];
    let jump = max(abs(dot(delta,normal[i])),abs(dot(delta,normal[3-i])));
    let z = max(1e-5,min(abs(point[i].z),abs(point[3-i].z)));
    let pair = vec2f(min(jump,abs(delta.z))/z,length(normal[i]-normal[3-i]));
    grad += pair * pair;
  }
  let strength = sqrt(grad*0.5)/vec2f(threshold,thresholds.y);
  return smoothstep(0.8,1.2,max(strength.x,strength.y));
}
${visibilityWGSL}`);

export function inkGPU(initial: InkInput, input: Node<"vec4">, reversed: boolean) {
  const values = new InkUniforms();
  const surfaces = uniformTexture(initial.surface.texture);
  const depth = uniformTexture(initial.surface.depthTexture!);
  const color = uniform(values.color);
  const factor = ink({
    pixel: screenCoordinate,
    surfaces,
    depth,
    inv: uniform(values.inverse),
    thresholds: uniform(values.thresholds),
    reversed: bool(reversed),
  }) as Node<"float">;
  return {
    input: vec4(mix(input.rgb, color.rgb.mul(input.a), factor.mul(color.a)), input.a),
    bind(next: InkInput) {
      surfaces.value = next.surface.texture;
      depth.value = next.surface.depthTexture!;
      values.update(next);
    },
  };
}
