import { Matrix4, Vector4, type DepthTexture, type DirectionalLight } from "three";
import { CascadedShadow } from "./cascades";
import { shadowSample } from "./shadowAtlas";

/** Borrow the primary sun's depth comparison view. The main opaque pass owns the atlas. */
export class CausticShadows {
  readonly matrices = Array.from({ length: 4 }, () => new Matrix4());
  readonly tiles = new Matrix4();
  readonly slices = new Matrix4();
  readonly settings = new Vector4();
  texture?: DepthTexture;

  bind(sun?: DirectionalLight) {
    this.texture = undefined;
    this.settings.x = 0;
    if (!sun?.castShadow) return;
    const { shadow } = sun;
    const { atlas, fade, bounds } = shadowSample(sun);
    if (!atlas) return;
    this.texture = atlas.texture;
    this.settings.set(shadow.intensity, shadow.bias, fade.x, fade.y);
    this.slices.elements.fill(0);
    if (shadow instanceof CascadedShadow) {
      for (let i = 0; i < shadow.count; i++) {
        this.matrices[i]!.copy(shadow.matrices[i]!);
        shadow.slices[i]!.toArray(this.slices.elements, i * 4);
        bounds[i]!.toArray(this.tiles.elements, i * 4);
      }
    } else {
      this.matrices[0]!.copy(shadow.matrix);
      bounds[0]!.toArray(this.tiles.elements);
      this.slices.elements[1] = this.slices.elements[2] = 1e30;
      this.slices.elements[3] = shadow.normalBias;
    }
  }
}

/** Use the atlas' hardware linear comparison once per covering slice, including its blend band. */
export function causticVisibility(language: "glsl" | "wgsl") {
  const gpu = language === "wgsl";
  const value = gpu ? "let" : "float";
  const variable = gpu ? "var" : "float";
  const vec4 = gpu ? "vec4f" : "vec4";
  const header = gpu
    ? `
fn tkSunlight(world: vec3f, n: vec3f, distanceZ: f32, direction: f32,
    atlas: texture_depth_2d, comparison: sampler_comparison, settings: vec4f, tiles: mat4x4f,
    slices: mat4x4f, a: mat4x4f, b: mat4x4f, c: mat4x4f, d: mat4x4f) -> f32 {
  let matrices = array<mat4x4f, 4>(a,b,c,d);
  let texel = 1.0 / f32(textureDimensions(atlas).x);`
    : `
uniform highp sampler2DShadow tkAtlas;
uniform mat4 tkShadowMatrices[4], tkTiles, tkSlices;
uniform vec4 tkShadowParams;
float tkSunlight(vec3 world, vec3 n, float distanceZ, float direction) {
  float texel = 1.0 / float(textureSize(tkAtlas, 0).x);
  vec4 settings = tkShadowParams;`;
  return `${header}
  if (settings.x == 0.0) { return 1.0; }
  ${variable} visibility = 1.0;
  for (${gpu ? "var" : "int"} i = 3; i >= 0; i--) {
    ${gpu ? "let" : "vec4"} slice = ${gpu ? "slices" : "tkSlices"}[i];
    if (distanceZ < slice.x || distanceZ >= slice.y) { continue; }
    ${gpu ? "let" : "vec4"} tile = ${gpu ? "tiles" : "tkTiles"}[i];
    ${gpu ? "let" : "vec3"} p = (${gpu ? "matrices" : "tkShadowMatrices"}[i] * ${vec4}(world + n * slice.w, 1.0)).xyz;
    if (${gpu ? "any(p < vec3f(0.0)) || any(p > vec3f(1.0))" : "any(lessThan(p, vec3(0.0))) || any(greaterThan(p, vec3(1.0)))"}) { continue; }
    ${value} span = tile.z - tile.x + texel;
    ${gpu ? "let" : "vec2"} uv = clamp(tile.xy + ${gpu ? "vec2f(p.x, 1.0 - p.y)" : "p.xy"} * span - 0.5 * texel, tile.xy, tile.zw);
    ${value} reference = p.z + direction * (settings.y - 4e-7);
    ${value} lit = ${gpu ? "textureSampleCompareLevel(atlas, comparison, uv, reference)" : "texture(tkAtlas, vec3(uv, reference))"};
    ${value} fade = clamp((distanceZ - slice.z) / max(slice.y - slice.z, 1e-6), 0.0, 1.0);
    visibility = mix(lit, visibility, fade);
  }
  ${variable} strength = settings.x;
  if (settings.w > settings.z) { strength *= 1.0 - smoothstep(settings.z, settings.w, distanceZ); }
  return mix(1.0, visibility, strength);
}`;
}
