import type { PostStage } from "./post";

type Reader = NonNullable<PostStage["reader"]>["kind"];

export const DISPLAY_READERS_WGSL: Record<Exclude<Reader, "shader" | "bloom">, string> = {
  pixelate: `
fn read(uv: vec2<f32>) -> vec4<f32> {
  let blocks = passValues.uSize / passValues.uPixelSize;
  return source((floor(uv * blocks) + 0.5) / blocks);
}`,
  aberration: `
fn read(uv: vec2<f32>) -> vec4<f32> {
  let size = passValues.uSize;
  let offset = (uv - 0.5) * passValues.uAberration / (0.5 * length(size)) * vec2<f32>(size.y / size.x, 1.0);
  let c = source(uv);
  return vec4<f32>(source(uv + offset).r, c.g, source(uv - offset).b, c.a);
}`,
  crt: `
fn read(uv: vec2<f32>) -> vec4<f32> {
  let crt = passValues.uCrt;
  var p = uv * 2.0 - 1.0;
  p = p * (1.0 + crt.x * p.yx * p.yx);
  if (max(abs(p.x), abs(p.y)) > 1.0) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let at = p * 0.5 + 0.5;
  let c = source(at);
  let line = 0.5 + 0.5 * cos(at.y * passValues.uSize.y / crt.z * 6.2831853);
  let column = floor(at.x * passValues.uSize.x) % 3.0;
  let mask = vec3<f32>(f32(column == 0.0), f32(column == 1.0), f32(column == 2.0));
  return vec4<f32>(c.rgb * (1.0 - crt.y * line) * mix(vec3<f32>(1.0), 0.4 + 1.2 * mask, crt.w), c.a);
}`,
};

/** Full-screen entry points and Three.js use the same linear-light Bloom kernels. */
export const BLOOM_PREFILTER_FN_WGSL = `fn tkBloomPrefilter(uv: vec2f, image: texture_2d<f32>, imageSampler: sampler,
                    texel: vec2f, threshold: vec2f, inputMode: f32) -> vec4f {
  let o = vec4f(texel, -texel) * 0.5;
  let offsets = array(o.xy, o.zy, o.xw, o.zw);
  var sum = vec3f(0.0);
  for (var i = 0; i < 4; i++) {
    let s = textureSampleLevel(image, imageSampler, uv + offsets[i], 0.0);
    var c = min(s.rgb, vec3f(64.0));
    if (inputMode < 0.5) {
      c = min(s.rgb, vec3f(8.0));
    } else if (inputMode < 1.5) {
      let a = max(s.a, 1e-4);
      c = min(pow(max(s.rgb / a, vec3<f32>(0.0)), vec3<f32>(2.2)) * s.a, vec3f(64.0));
    }
    let level = max(c.r, max(c.g, c.b));
    sum += c * smoothstep(threshold.x - threshold.y, threshold.x + threshold.y + 1e-4, level);
  }
  return vec4f(sum * 0.25, 1.0);
}`;

export const BLOOM_DOWN_FN_WGSL = `fn tkBloomDown(uv: vec2f, image: texture_2d<f32>, imageSampler: sampler) -> vec4f {
  let o = 0.5 / vec2f(textureDimensions(image));
  var c = textureSampleLevel(image, imageSampler, uv, 0.0) * 4.0;
  c += textureSampleLevel(image, imageSampler, uv - o, 0.0);
  c += textureSampleLevel(image, imageSampler, uv + o, 0.0);
  c += textureSampleLevel(image, imageSampler, uv + vec2f(-o.x, o.y), 0.0);
  c += textureSampleLevel(image, imageSampler, uv + vec2f(o.x, -o.y), 0.0);
  return c / 8.0;
}`;

export const BLOOM_UP_FN_WGSL = `fn tkBloomUp(uv: vec2f, image: texture_2d<f32>, imageSampler: sampler, gain: f32) -> vec4f {
  let o = 1.0 / vec2f(textureDimensions(image));
  var c = textureSampleLevel(image, imageSampler, uv, 0.0) * 4.0;
  c += textureSampleLevel(image, imageSampler, uv + vec2f(o.x, 0.0), 0.0) * 2.0;
  c += textureSampleLevel(image, imageSampler, uv - vec2f(o.x, 0.0), 0.0) * 2.0;
  c += textureSampleLevel(image, imageSampler, uv + vec2f(0.0, o.y), 0.0) * 2.0;
  c += textureSampleLevel(image, imageSampler, uv - vec2f(0.0, o.y), 0.0) * 2.0;
  c += textureSampleLevel(image, imageSampler, uv - o, 0.0);
  c += textureSampleLevel(image, imageSampler, uv + o, 0.0);
  c += textureSampleLevel(image, imageSampler, uv + vec2f(-o.x, o.y), 0.0);
  c += textureSampleLevel(image, imageSampler, uv + vec2f(o.x, -o.y), 0.0);
  return c / 16.0 * gain;
}`;

export const BLOOM_PREFILTER_WGSL = `${BLOOM_PREFILTER_FN_WGSL}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4f {
  return tkBloomPrefilter(in.vUv, uTexture, uTextureSampler,
                          passValues.uTexel, passValues.uThreshold, passValues.uInputMode);
}`;

export const BLOOM_DOWN_WGSL = `${BLOOM_DOWN_FN_WGSL}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4f {
  return tkBloomDown(in.vUv, uTexture, uTextureSampler);
}`;

export const BLOOM_UP_WGSL = `${BLOOM_UP_FN_WGSL}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4f {
  return tkBloomUp(in.vUv, uTexture, uTextureSampler, passValues.uGain);
}`;

// Symmetric pixel-space rings stay fixed across cuts, seeks and backend Y conventions.
export const lensDisk = [
  [0.22, 0],
  [-0.22, 0],
  [0, 0.22],
  [0, -0.22],
  [0.48, 0.2],
  [-0.48, 0.2],
  [0.48, -0.2],
  [-0.48, -0.2],
  [0.2, 0.48],
  [-0.2, 0.48],
  [0.2, -0.48],
  [-0.2, -0.48],
  [0.86, 0],
  [-0.86, 0],
  [0, 0.86],
  [0, -0.86],
  [0.745, 0.43],
  [-0.745, 0.43],
  [0.745, -0.43],
  [-0.745, -0.43],
  [0.43, 0.745],
  [-0.43, 0.745],
  [0.43, -0.745],
  [-0.43, -0.745],
] as const;

/** Source and depth cover one viewport. Lens is (focus, radius at infinity, cap, reversed Z). */
export const DOF_WGSL = `fn tkDepthOfField(pixel: vec2f, source: texture_2d<f32>, depth: texture_depth_2d,
                    lens: vec4f, clip: vec2f) -> vec4f {
  let disk = array(${lensDisk.map(([x, y]) => `vec2f(${x}, ${y})`).join(", ")});
  let last = vec2i(textureDimensions(source)) - 1;
  let p = vec2i(pixel);
  let base = textureLoad(source, p, 0);
  // Reciprocal view depth is affine in stored perspective depth on both clip conventions.
  let z = select(1.0 / clip, 1.0 / clip.yx, lens.w > 0.5);
  let limit = min(lens.z, f32(max(last.x, last.y)));
  let center = clamp(lens.y * (1.0 - lens.x * mix(z.x, z.y, textureLoad(depth, p, 0))), -limit, limit);
  var background = base;
  var weight = 1.0;
  var foreground = vec4f(0.0);
  var coverage = 0.0;
  for (var i = 0; i < ${lensDisk.length}; i++) {
    // The inner ring follows the local focus to cover small radii. Outer taps
    // still admit nearby foreground discs over an otherwise sharp background.
    let reach = select(limit, min(limit, max(4.0, abs(center))), i < 4);
    let at = disk[i] * reach;
    let delta = sign(at) * floor(abs(at) + 0.5);
    let distancePx = length(delta);
    if (distancePx < 0.5 || distancePx > limit) { continue; }
    let q = clamp(p + vec2i(delta), vec2i(0), last);
    let radius = clamp(lens.y * (1.0 - lens.x * mix(z.x, z.y, textureLoad(depth, q, 0))), -limit, limit);
    let backRadius = select(min(center, radius), -center, center < 0.0 && radius >= 0.0);
    let back = clamp(backRadius - distancePx + 0.5, 0.0, 1.0);
    let front = clamp(-radius - distancePx + 0.5, 0.0, 1.0);
    if (back + front > 0.0) {
      let sampleColor = textureLoad(source, q, 0);
      background += sampleColor * back;
      weight += back;
      foreground += sampleColor * front;
      coverage += front;
    }
  }
  if (center < 0.0) { return (background + foreground) / (weight + coverage); }
  let behind = background / weight;
  let opacity = coverage / ${lensDisk.length}.0;
  return mix(behind, (foreground + base) / (coverage + 1.0), opacity);
}`;

/** A strip may be atlas-rotated, and its source sampler may be nearest. Address its texels directly. */
export const LUT_WGSL = `fn tkLut(source: texture_2d<f32>, encoded: vec3f, n: i32,
         origin: vec2i, dx: vec2i, dy: vec2i) -> vec3f {
  let value = saturate(encoded) * f32(n - 1);
  let lo = min(vec3i(value), vec3i(n - 2));
  let blend = value - vec3f(lo);
  let p = origin + (lo.r + n * lo.b) * dx + lo.g * dy;
  let q = p + n * dx;
  let row0 = mix(textureLoad(source, p, 0).rgb, textureLoad(source, p + dx, 0).rgb, blend.r);
  let row1 = mix(textureLoad(source, p + dy, 0).rgb, textureLoad(source, p + dy + dx, 0).rgb, blend.r);
  let row2 = mix(textureLoad(source, q, 0).rgb, textureLoad(source, q + dx, 0).rgb, blend.r);
  let row3 = mix(textureLoad(source, q + dy, 0).rgb, textureLoad(source, q + dy + dx, 0).rgb, blend.r);
  return mix(mix(row0, row1, blend.g), mix(row2, row3, blend.g), blend.b);
}`;

/** Straight linear input after exposure. AgX's polynomial produces an encoded result. */
export const TONE_WGSL = `fn tkTone(rgb: vec3f, curve: f32) -> vec3f {
  let c = max(rgb, vec3f(0.0));
  if (curve == 1.0) { return c * (1.0 + c / 16.0) / (1.0 + c); }
  if (curve == 2.0) {
    let x = c * 0.6;
    return saturate((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
  }
  if (curve == 3.0) { return max(tkFilmic(c) / tkFilmic(vec3f(4.0)), vec3f(0.0)); }
  if (curve == 4.0) { return pow(max(tkAgX(c), vec3f(0.0)), vec3f(2.2)); }
  return c;
}
fn tkFilmic(x: vec3<f32>) -> vec3<f32> {
  let c = x * 2.0;
  return (c * (0.22 * c + 0.03) + 0.002) / (c * (0.22 * c + 0.3) + 0.06) - 1.0 / 30.0;
}
fn tkAgX(x: vec3<f32>) -> vec3<f32> {
  var c = mat3x3<f32>(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
                      0.0784335999999992, 0.878468636469772, 0.0784336,
                      0.0792237451477643, 0.0791661274605434, 0.879142973793104) * x;
  c = clamp((log2(max(c, vec3<f32>(1e-8))) + 12.47393) / 16.5, vec3<f32>(0.0), vec3<f32>(1.0));
  let c2 = c * c;
  let c4 = c2 * c2;
  c = 15.5 * c4 * c2 - 40.14 * c4 * c + 31.96 * c4 - 6.868 * c2 * c + 0.4298 * c2 + 0.1191 * c - 0.00232;
  return mat3x3<f32>(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                     -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                     -0.0990297440797205, -0.0989611768448433, 1.15107367264116) * c;
}`;
