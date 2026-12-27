import type { SurfaceProgram } from "@takten/render";

// The camera block is one dynamic uniform slot. All other rows share the frame upload.
// Mesh data stays in its packed glTF layout, including optional skin, UV and terrain streams.
const geometry = /* wgsl */ `
struct SpatialView {
  right: vec4f, up: vec4f, back: vec4f, eye: vec4f,
  lens: vec4f, clear: vec4f, fogColor: vec4f, fog: vec4f,
  sky: vec4f, environment: vec4f, frame: vec2f, lightOffset: u32, viewFlags: u32,
  sunRight: vec4f, sunUp: vec4f, sunForward: vec4f, sunLens: vec4f, shadow: vec4f,
}
@group(0) @binding(0) var<uniform> camera: SpatialView;
@group(0) @binding(1) var<storage, read> rows: array<vec4f>;
@group(1) @binding(0) var panorama: texture_2d<f32>;
@group(1) @binding(1) var reflectionMap: texture_2d<f32>;
@group(1) @binding(2) var panoramaSampler: sampler;
@group(1) @binding(3) var sunDepth: texture_depth_2d;
@group(1) @binding(4) var sunSampler: sampler_comparison;
@group(1) @binding(5) var opaqueColor: texture_2d<f32>;
@group(1) @binding(6) var opaqueDepth: texture_depth_2d;
@group(1) @binding(7) var sceneSampler: sampler;
@group(1) @binding(8) var silhouette: texture_2d<f32>;
@group(2) @binding(0) var baseMap: texture_2d<f32>;
@group(2) @binding(1) var baseSampler: sampler;
@group(2) @binding(2) var normalMap: texture_2d<f32>;
@group(2) @binding(3) var normalSampler: sampler;
@group(2) @binding(4) var emissionMap: texture_2d<f32>;
@group(2) @binding(5) var emissionSampler: sampler;
@group(2) @binding(6) var factorsMap: texture_2d<f32>;
@group(2) @binding(7) var factorsSampler: sampler;
@group(2) @binding(8) var occlusionMap: texture_2d<f32>;
@group(2) @binding(9) var occlusionSampler: sampler;
@group(2) @binding(10) var detailMap: texture_2d<f32>;
@group(2) @binding(11) var detailSampler: sampler;
@group(2) @binding(12) var layersMap: texture_2d_array<f32>;
@group(2) @binding(13) var layersSampler: sampler;
@group(3) @binding(0) var<storage, read> vertices: array<u32>;

fn tkUnit(v: vec3f) -> vec3f {
  return v * inverseSqrt(max(dot(v, v), 1e-20));
}

fn tkBasis() -> mat3x3f {
  return mat3x3f(camera.right.xyz, camera.up.xyz, camera.back.xyz);
}

fn tkPoint(index: u32) -> vec3f {
  return bitcast<vec3f>(vec3u(vertices[index], vertices[index + 1u], vertices[index + 2u]));
}

fn tkUvAt(index: u32) -> vec2f {
  return bitcast<vec2f>(vec2u(vertices[index], vertices[index + 1u]));
}

fn tkPose(index: u32) -> mat4x3f {
  return transpose(mat3x4f(rows[index], rows[index + 1u], rows[index + 2u]));
}

fn tkLinear(pose: mat4x3f) -> mat3x3f {
  return mat3x3f(pose[0], pose[1], pose[2]);
}

fn tkNormalMatrix(m: mat3x3f) -> mat3x3f {
  let cofactor = mat3x3f(cross(m[1], m[2]), cross(m[2], m[0]), cross(m[0], m[1]));
  let det = dot(m[0], cofactor[0]);
  return cofactor * (select(-1.0, 1.0, det >= 0.0) / max(abs(det), 1e-20));
}

fn tkSkin(start: u32, palette: u32) -> mat4x3f {
  let packed = vec2u(vertices[start], vertices[start + 1u]);
  let joints = vec4u(packed.x & 65535u, packed.x >> 16u, packed.y & 65535u, packed.y >> 16u);
  let weights = vec4f(unpack2x16unorm(vertices[start + 2u]), unpack2x16unorm(vertices[start + 3u]));
  let at = vec4u(palette) + joints * 3u;
  return tkPose(at.x) * weights.x + tkPose(at.y) * weights.y
       + tkPose(at.z) * weights.z + tkPose(at.w) * weights.w;
}

fn tkClip(world: vec3f) -> vec4f {
  let p = (world - camera.eye.xyz) * tkBasis();
  let depth = -p.z;
  let near = camera.lens.z;
  let far = camera.lens.w;
  let perspective = camera.eye.w > 0.0;
  let z = (far - depth) * select(1.0, near, perspective) / (far - near);
  return vec4f(p.xy / camera.lens.xy, z, select(1.0, depth, perspective));
}

fn tkDepth(z: f32) -> f32 {
  let near = camera.lens.z;
  let far = camera.lens.w;
  return select(far - z * (far - near), near * far / (near + z * (far - near)), camera.eye.w > 0.0);
}

fn tkDepthGap(pixel: vec2f, depth: f32) -> f32 {
  return max(0.0, tkDepth(textureLoad(opaqueDepth, vec2i(pixel), 0)) - depth);
}

fn tkSunClip(world: vec3f) -> vec4f {
  let p = vec4f(world, 1.0);
  let lens = camera.sunLens;
  let depth = (dot(p, camera.sunForward) - lens.y) / (lens.z - lens.y);
  return vec4f(vec2f(dot(p, camera.sunRight), dot(p, camera.sunUp)) * lens.x, depth, 1.0);
}

struct SpatialColor {
  @location(0) radiance: vec4f,
  @location(1) mask: f32,
}

struct SpatialOut {
  @builtin(position) clip: vec4f,
  @location(0) world: vec3f,
  @location(1) local: vec3f,
  @location(2) normal: vec3f,
  @location(3) uv: vec4f,
  @location(4) dataUv: vec4f,
  @location(5) tint: vec4f,
  @location(6) @interpolate(flat) instance: u32,
  @location(7) @interpolate(flat) winding: f32,
}

fn tkTransform(vertex: u32, instance: u32) -> SpatialOut {
  let transform = instance * 4u;
  let info = rows[transform + 3u];
  let mat = u32(info.x);
  let layoutBits = u32(info.z);
  let skin = (layoutBits & 1u) != 0u;
  let extended = (layoutBits & 2u) != 0u;
  let morph = (layoutBits & 4u) != 0u;
  let stride = 9u + select(0u, 4u, skin) + select(0u, 6u, extended) + select(0u, 6u, morph);
  let start = vertex * stride;
  let model = tkPose(transform);
  var basis = tkLinear(model);
  var position = tkPoint(start);
  var normal = tkPoint(start + 3u);
  let uv = tkUvAt(start + 6u);
  var out: SpatialOut;
  out.tint = unpack4x8unorm(vertices[start + 8u]) * rows[mat];
  var next = start + 9u;
  if skin {
    let bones = tkSkin(next, u32(info.y));
    position = bones * vec4f(position, 1.0);
    basis = basis * tkLinear(bones);
    next += 4u;
  }
  let sampling = rows[mat + 3u];
  let base = uv * sampling.xy + sampling.zw;
  out.uv = base.xyxy;
  out.dataUv = base.xyxy;
  if extended {
    out.uv = vec4f(base, tkUvAt(next));
    out.dataUv = vec4f(tkUvAt(next + 2u), tkUvAt(next + 4u));
    next += 6u;
  }
  if morph {
    let weight = rows[mat + 4u].w;
    position += tkPoint(next) * weight;
    normal += tkPoint(next + 3u) * weight;
  }
  out.local = position;
  out.world = model * vec4f(position, 1.0);
  out.normal = tkUnit(tkNormalMatrix(basis) * normal);
  out.winding = select(-1.0, 1.0, determinant(basis) >= 0.0);
  out.instance = transform;
  return out;
}

@vertex fn spatialVertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> SpatialOut {
  var out = tkTransform(vertex, instance);
  out.clip = tkClip(out.world);
  return out;
}

fn tkCutaway(mat: u32, world: vec3f, shadow: bool) -> bool {
  let circle = rows[mat + 6u];
  let edge = rows[mat + 7u];
  if circle.w <= 0.0 || (shadow && edge.w == 0.0) { return false; }
  let depth = dot(camera.eye.xyz - world, camera.back.xyz);
  if depth <= 0.0 || depth >= circle.z { return false; }
  let clip = tkClip(world);
  let pixel = (clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5) * camera.frame.xy;
  let radius = length(pixel - circle.xy) / circle.w;
  if radius >= 1.0 { return false; }
  let threshold = select(fract(52.982 * fract(dot(floor(pixel), vec2f(0.06711, 0.00584)))), 0.5, edge.z > 0.0);
  let removed = edge.y * (1.0 - smoothstep(1.0 - max(edge.x, 1e-6), 1.0, radius));
  return removed > threshold;
}

fn tkHorizon(depth: f32) -> f32 {
  if camera.up.w <= camera.right.w { return 1.0; }
  return 1.0 - smoothstep(camera.right.w, camera.up.w, depth);
}

fn tkTangentNormal(input: SpatialOut, n: vec3f, tangent: vec3f, face: f32) -> vec3f {
  let dx = dpdx(input.world);
  let dy = dpdy(input.world);
  let du = dpdx(input.uv.xy);
  let dv = dpdy(input.uv.xy);
  // WGSL row coordinates increase down the image. Match the authored tangent
  // frame and keep the normal's face direction separate from its UV axes.
  let a = cross(n, dy);
  let b = cross(dx, n);
  let t = a * du.x + b * dv.x;
  let s = a * du.y + b * dv.y;
  let scale = inverseSqrt(max(1e-16, max(dot(t, t), dot(s, s))));
  return tkUnit(n * tangent.z + (t * tangent.x + s * tangent.y) * (scale * face));
}
`;

const lighting = /* wgsl */ `
@group(1) @binding(9) var bakedSun: texture_2d_array<f32>;

const TK_PI = 3.14159265;

fn tkPanorama(ray: vec3f) -> vec2f {
  let d = tkUnit(ray);
  let x = d.x * camera.sky.x - d.z * camera.sky.y;
  let z = d.x * camera.sky.y + d.z * camera.sky.x;
  let angle = atan2(z, select(x, 1.0, abs(x) + abs(z) < 1e-6));
  return vec2f(0.5 + angle / (2.0 * TK_PI), 0.5 - asin(clamp(d.y, -1.0, 1.0)) / TK_PI);
}

fn tkSky(ray: vec3f) -> vec4f {
  if camera.sky.z < 0.0 { return vec4f(camera.clear.rgb * camera.clear.a, camera.clear.a); }
  let sky = textureSampleLevel(panorama, panoramaSampler, tkPanorama(ray), 0.0);
  return vec4f(sky.rgb * camera.sky.z, 1.0);
}

fn tkFog(world: vec3f, ray: vec3f) -> f32 {
  let fog = camera.fog;
  let distance = length(ray);
  let span = distance - fog.y;
  if fog.x <= 0.0 || span <= 0.0 { return 1.0; }
  let rise = ray.y * span / distance;
  let slope = abs(fog.w * rise);
  let ratio = select((1.0 - exp(-slope)) / max(slope, 1e-6), 1.0 - 0.5 * slope, slope < 1e-4);
  let optical = log(fog.x * span * ratio) - fog.w * (min(world.y, world.y - rise) - fog.z);
  return exp(-exp(min(optical, 4.0)));
}

// RG and BA are adjacent little-endian height samples. Compare each depth
// before interpolation, including the one-sample halo of a neighboring page.
fn tkBakedRow(p: vec2i, layer: i32, odd: bool, receiver: f32, unit: f32) -> vec2f {
  var pair = textureLoad(bakedSun, p, layer, 0);
  if odd {
    pair = vec4f(pair.ba, textureLoad(bakedSun, p + vec2i(1, 0), layer, 0).rg);
  }
  let bytes = round(pair * 255.0);
  let codes = bytes.rb + 256.0 * bytes.ga;
  let heights = (codes - vec2f(32768.0)) * unit;
  return select(vec2f(1.0), vec2f(0.0), (codes > vec2f(0.0)) & (heights > vec2f(receiver)));
}

fn tkBakedVisibility(world: vec3f, light: vec3f, size: f32, unit: f32) -> f32 {
  let q = (world.xz - world.y * light.xz / light.y) / size;
  let page = floor(q / 30.0);
  let side = i32(textureDimensions(bakedSun, 0).x);
  let directory = page + vec2f(f32(side / 2));
  if any(directory < vec2f(0.0)) || any(directory >= vec2f(f32(side))) { return 1.0; }
  let tile = vec3i(round(textureLoad(bakedSun, vec2i(directory), 0, 0).rgb * 255.0));
  if tile.z == 0 || tile.z >= i32(textureNumLayers(bakedSun)) ||
     tile.x >= side / 16 || tile.y >= side / 32 { return 1.0; }

  let texel = q - page * 30.0 + 0.5;
  let i = vec2i(floor(texel));
  let p = tile.xy * vec2i(16, 32) + vec2i(i.x / 2, i.y);
  let odd = (i.x & 1) != 0;
  let receiver = world.y + max(2.0 * unit, 0.75 * size);
  let a = tkBakedRow(p, tile.z, odd, receiver, unit);
  let b = tkBakedRow(p + vec2i(0, 1), tile.z, odd, receiver, unit);
  let f = fract(texel);
  return mix(mix(a.x, a.y, f.x), mix(b.x, b.y, f.x), f.y);
}

// Return raw visibility and its weight. A point outside the live frustum
// can still have a roof above it in the baked field.
fn tkLiveShadow(world: vec3f, normal: vec3f, depth: f32) -> vec2f {
  var weight = camera.back.w;
  if camera.sunLens.w > camera.fogColor.w {
    weight *= 1.0 - smoothstep(camera.fogColor.w, camera.sunLens.w, depth);
  }
  if weight <= 0.0 { return vec2f(1.0, 0.0); }
  let clip = tkSunClip(world + normal * camera.shadow.y);
  let uv = clip.xy * vec2f(0.5, -0.5) + 0.5;
  if any(uv <= vec2f(0.0)) || any(uv >= vec2f(1.0)) || clip.z <= 0.0 || clip.z >= 1.0 {
    return vec2f(1.0, 0.0);
  }
  let z = clip.z + camera.shadow.x;
  let d = 0.5 / camera.shadow.w;
  let visibility = 0.25 * (
    textureSampleCompareLevel(sunDepth, sunSampler, uv + vec2f(-d, -d), z)
    + textureSampleCompareLevel(sunDepth, sunSampler, uv + vec2f(d, -d), z)
    + textureSampleCompareLevel(sunDepth, sunSampler, uv + vec2f(-d, d), z)
    + textureSampleCompareLevel(sunDepth, sunSampler, uv + vec2f(d, d), z));
  return vec2f(visibility, weight);
}

fn tkFresnel(cosine: f32, f0: vec3f) -> vec3f {
  let f = 1.0 - saturate(cosine);
  return mix(f0, vec3f(1.0), f * f * f * f * f);
}

// GGX with height-correlated Smith visibility. Roughness is perceptual.
fn tkSpecular(nv: f32, nl: f32, nh: f32, roughness: f32) -> f32 {
  let a = max(0.045, roughness) * max(0.045, roughness);
  let a2 = a * a;
  let d = 1.0 - nh * nh * (1.0 - a2);
  let visible = nl * sqrt(nv * nv * (1.0 - a2) + a2) + nv * sqrt(nl * nl * (1.0 - a2) + a2);
  return 0.5 * a2 / max(TK_PI * d * d * visible, 1e-10);
}

fn tkLighting(world: vec3f, normal: vec3f, view: vec3f, albedo: vec3f, factors: vec4f,
              occlusion: f32, receives: bool, depth: f32) -> vec3f {
  let roughness = saturate(factors.x);
  let metal = saturate(factors.y);
  let f0 = mix(vec3f(0.04), albedo, metal);
  let diffuse = albedo * (1.0 - metal) / TK_PI;
  let nv = max(1e-4, dot(normal, view));
  var direct = vec3f(0.0);
  var indirect = vec3f(0.0);
  for (var i = 0u; i < (camera.viewFlags & 0x3fffffffu); i++) {
    let at = camera.lightOffset + i * 4u;
    let source = rows[at];
    let position = rows[at + 1u];
    let axis = rows[at + 2u];
    let extra = rows[at + 3u];
    let kind = u32(position.w);
    var irradiance = source.xyz * source.w;
    if kind < 2u {
      if kind == 1u {
        let weight = 0.5 * dot(normal, tkUnit(axis.xyz)) + 0.5;
        irradiance = mix(extra.rgb, source.rgb, weight) * source.w;
      }
      indirect += diffuse * irradiance;
      continue;
    }
    var light = tkUnit(axis.xyz);
    if kind >= 3u {
      let delta = position.xyz - world;
      let d2 = max(0.01, dot(delta, delta));
      light = delta * inverseSqrt(d2);
      irradiance /= d2;
      if axis.w > 0.0 {
        let ratio = d2 / (axis.w * axis.w);
        let falloff = saturate(1.0 - ratio * ratio);
        irradiance *= falloff * falloff;
      }
      if kind == 4u { irradiance *= smoothstep(extra.x, max(extra.x + 1e-6, extra.y), dot(light, tkUnit(axis.xyz))); }
    }
    let nl = saturate(dot(normal, light));
    if nl <= 0.0 { continue; }
    if receives && kind == 2u {
      var live = vec2f(1.0, 0.0);
      if camera.shadow.w > 0.0 && i == u32(camera.shadow.z) {
        live = tkLiveShadow(world, normal, depth);
      }
      var baked = 1.0;
      if extra.x > 0.0 && live.y < 1.0 {
        baked = tkBakedVisibility(world, light, extra.x, extra.y);
      }
      irradiance *= mix(baked, live.x, live.y);
    }
    let halfVector = tkUnit(light + view);
    let nh = saturate(dot(normal, halfVector));
    let lh = saturate(dot(light, halfVector));
    let f = tkFresnel(lh, f0);
    var response = diffuse * (1.0 - f) + f * tkSpecular(nv, nl, nh, roughness);
    if factors.z > 0.0 {
      let coat = factors.z * tkFresnel(lh, vec3f(0.04));
      response = response * (1.0 - coat) + coat * tkSpecular(nv, nl, nh, factors.w);
    }
    direct += response * irradiance * nl;
  }
  if camera.environment.x > 0.0 {
    let lod = f32(textureNumLevels(reflectionMap) - 1u);
    let spec = textureSampleLevel(reflectionMap, panoramaSampler, tkPanorama(reflect(-view, normal)), roughness * lod).rgb;
    let ambient = textureSampleLevel(reflectionMap, panoramaSampler, tkPanorama(normal), lod * 0.7).rgb;
    indirect += camera.environment.x * (ambient * diffuse + spec * tkFresnel(nv, f0) * (1.0 - roughness * 0.65));
  }
  return direct + indirect * occlusion;
}
`;

const fullscreen = /* wgsl */ `
@vertex fn shadowVertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> SpatialOut {
  var out = tkTransform(vertex, instance);
  out.clip = tkSunClip(out.world);
  return out;
}

@fragment fn shadowFragment(input: SpatialOut, @builtin(front_facing) front: bool) {
  let mat = u32(rows[input.instance + 3u].x);
  let alpha = textureSample(baseMap, baseSampler, input.uv.xy).a * input.tint.a;
  let face = select(-input.winding, input.winding, front);
  if face * rows[mat + 5u].x < 0.0 || alpha < rows[mat + 1u].w || tkCutaway(mat, input.world, true) { discard; }
}

struct SpatialScreen {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) associated: u32,
}

@vertex fn fullscreenVertex(@builtin(vertex_index) index: u32, @builtin(instance_index) associated: u32) -> SpatialScreen {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return SpatialScreen(vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0), uv, associated);
}

// Managed map() and detail() use bottom-up UVs and straight color. Convert
// decoded pages once, before hardware sRGB filtering or mip generation.
@fragment fn materialImageFragment(input: SpatialScreen) -> @location(0) vec4f {
  let pixel = vec2u(input.clip.xy);
  let source = vec2u(pixel.x, textureDimensions(baseMap).y - pixel.y - 1u);
  let c = textureLoad(baseMap, source, 0);
  if input.associated == 0u { return c; }
  return vec4f(c.rgb / max(1e-6, c.a), c.a);
}

@fragment fn skyFragment(input: SpatialScreen) -> SpatialColor {
  let xy = (input.uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0)) * camera.lens.xy;
  return SpatialColor(tkSky(tkBasis() * vec3f(xy * camera.eye.w, -1.0)), 0.0);
}

// Environment3D uses the same ACES reference rendering transform as the spatial device.
fn tkEnvironmentAces(rgb: vec3f) -> vec3f {
  let ap1 = mat3x3f(
    vec3f(0.59719, 0.07600, 0.02840),
    vec3f(0.35458, 0.90834, 0.13383),
    vec3f(0.04823, 0.01566, 0.83777)) * (rgb / 0.6);
  let fit = (ap1 * (ap1 + 0.0245786) - 0.000090537) / (ap1 * (0.983729 * ap1 + 0.432951) + 0.238081);
  return saturate(mat3x3f(
    vec3f(1.60475, -0.10208, -0.00327),
    vec3f(-0.53108, 1.10813, -0.07276),
    vec3f(-0.07367, -0.00605, 1.07602)) * fit);
}

// Match the shared HDR ColorAdjust pass, including its filmic white point
// and Benjamin Wrensch's polynomial approximation of Troy Sobotka's AgX.
fn tkFilmic(rgb: vec3f) -> vec3f {
  let c = rgb * 2.0;
  return (c * (0.22 * c + 0.03) + 0.002) / (c * (0.22 * c + 0.3) + 0.06) - 1.0 / 30.0;
}

fn tkAgX(rgb: vec3f) -> vec3f {
  let inset = mat3x3f(
    vec3f(0.842479062, 0.0423282423, 0.0423756549),
    vec3f(0.0784336, 0.878468636, 0.0784336),
    vec3f(0.0792237451, 0.0791661275, 0.879142974)) * rgb;
  let c = saturate((log2(max(inset, vec3f(1e-8))) + 12.47393) / 16.5);
  let c2 = c * c;
  let c4 = c2 * c2;
  let curve = 15.5 * c4 * c2 - 40.14 * c4 * c + 31.96 * c4 - 6.868 * c2 * c
    + 0.4298 * c2 + 0.1191 * c - 0.00232;
  let display = mat3x3f(
    vec3f(1.19687901, -0.0528968518, -0.0529716355),
    vec3f(-0.0980208811, 1.15190313, -0.0980434501),
    vec3f(-0.0990297441, -0.0989611768, 1.15107367)) * curve;
  return pow(max(display, vec3f(0.0)), vec3f(2.2));
}

fn tkToneMap(rgb: vec3f) -> vec3f {
  var c = rgb;
  if camera.environment.z > 0.0 { c = tkEnvironmentAces(c); }
  if (camera.viewFlags & 0x40000000u) == 0u { return saturate(c); }
  let at = camera.lightOffset + 4u * (camera.viewFlags & 0x3fffffffu);
  let grade = rows[at];
  c *= grade.x * rows[at + 1u].xyz;
  switch u32(grade.w) {
    case 1u: { c = c * (1.0 + c / 16.0) / (1.0 + c); }
    case 2u: {
      c *= 0.6;
      c = saturate((c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14));
    }
    case 3u: { c = max(tkFilmic(c) / tkFilmic(vec3f(4.0)), vec3f(0.0)); }
    case 4u: { c = tkAgX(c); }
    default: {}
  }
  c = (c - 0.21763764) * grade.y + 0.21763764;
  let luminance = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  return saturate(mix(vec3f(luminance), c, grade.z));
}

fn tkEdgeSample(p: vec2i, depth: f32, weight: f32) -> f32 {
  // Reversed depth. A foreground occluder must never receive a character rim.
  if any(p < vec2i(0)) || any(p >= vec2i(camera.frame)) { return 0.0; }
  if textureLoad(silhouette, p, 0).r == 0.0 { return 0.0; }
  return select(0.0, weight, textureLoad(opaqueDepth, p, 0) > depth);
}

fn tkEdgeShadow(uv: vec2f) -> f32 {
  if (camera.viewFlags & 0x80000000u) == 0u { return 0.0; }
  // Four bilinear footprints cover all twelve taps. Only pixels near the
  // silhouette need exact mask and depth comparisons.
  let texel = vec2f(1.0) / camera.frame;
  let nearby = textureSampleLevel(silhouette, sceneSampler, uv + vec2f( 1.5, 0.5) * texel, 0.0).r
             + textureSampleLevel(silhouette, sceneSampler, uv + vec2f(-0.5, 1.5) * texel, 0.0).r
             + textureSampleLevel(silhouette, sceneSampler, uv + vec2f(-1.5,-0.5) * texel, 0.0).r
             + textureSampleLevel(silhouette, sceneSampler, uv + vec2f( 0.5,-1.5) * texel, 0.0).r;
  if nearby == 0.0 { return 0.0; }
  let p = vec2i(uv * camera.frame);
  if textureLoad(silhouette, p, 0).r > 0.0 { return 0.0; }
  let depth = textureLoad(opaqueDepth, p, 0);
  let axes = array(vec2i(1, 0), vec2i(0, 1), vec2i(-1, 0), vec2i(0, -1));
  var weight = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let axis = axes[i];
    weight += tkEdgeSample(p + axis, depth, 0.17);
    weight += tkEdgeSample(p + axis + axes[(i + 1u) & 3u], depth, 0.11);
    weight += tkEdgeSample(p + axis * 2, depth, 0.085);
  }
  return min(0.57, weight);
}

@fragment fn compositeFragment(input: SpatialScreen) -> @location(0) vec4f {
  let linear = textureSampleLevel(opaqueColor, sceneSampler, input.uv, 0.0);
  let a = saturate(linear.a);
  let straight = max(linear.rgb, vec3f(0.0)) * (camera.environment.y / max(a, 1e-6));
  let mapped = tkToneMap(straight * (1.0 - tkEdgeShadow(input.uv)));
  if (camera.viewFlags & 0x40000000u) != 0u {
    return vec4f(pow(mapped, vec3f(1.0 / 2.2)) * a, a);
  }
  let srgb = select(1.055 * pow(mapped, vec3f(1.0 / 2.4)) - 0.055, 12.92 * mapped, mapped <= vec3f(0.0031308));
  return vec4f(srgb * a, a);
}
`;

function surface(shader?: SurfaceProgram): string {
  if (!shader)
    return /* wgsl */ `
  var result = textureSample(baseMap, baseSampler, input.uv.xy);
  if (flags & 16u) != 0u {
    // The shared sprite atlas is associated in sRGB byte space.
    let rgb = saturate(result.rgb / max(result.a, 1e-6));
    let linear = select(pow((rgb + 0.055) / 1.055, vec3f(2.4)), rgb / 12.92, rgb <= vec3f(0.04045));
    result = vec4f(linear, result.a);
  }
  let mr = textureSample(factorsMap, factorsSampler, input.dataUv.xy);
  factors = vec4f(factors.xy * mr.gb, factors.zw);
  let ao = textureSample(occlusionMap, occlusionSampler, input.dataUv.zw).r;
  occlusion = mix(1.0, ao, detail.y);
  let mapped = textureSample(normalMap, normalSampler, input.uv.xy).xyz * 2.0 - 1.0;
  let tangent = vec3f(mapped.xy * vec2f(detail.x, control.w), mapped.z);
  let perturbed = tkTangentNormal(input, normal, tangent, face);
  normal = select(normal, perturbed, detail.x != 0.0 || control.w != 0.0);
  emission *= textureSample(emissionMap, emissionSampler, input.uv.zw).rgb;`;
  const { spatial, channels } = shader;
  const args = [
    "input.local",
    "transpose(tkBasis()) * tkNormalMatrix(tkLinear(tkPose(input.instance)))",
    "normal * tkBasis()",
    "direction * tkBasis()",
    "input.clip.xy / camera.frame.xy",
    "camera.frame.xy",
    "control.z",
  ];
  if (spatial.depth) args.push("tkDepthGap(input.clip.xy, depth)");
  if (spatial.horizon) args.push("tkHorizon(depth)");
  if (spatial.color) args.push("opaqueColor", "sceneSampler");
  if (spatial.map) args.push("baseMap", "baseSampler");
  if (spatial.detail) args.push("detailMap", "detailSampler");
  if (spatial.layers) args.push("layersMap", "layersSampler");
  const selectors = { float: "x", vec2: "xy", vec3: "xyz", vec4: "xyzw" };
  for (const [i, [name, type]] of Object.entries(shader.uniforms).entries()) {
    if (typeof type !== "string")
      throw new Error(
        `[render-native] ${shader.sourceFile}: array uniform ${name} is invalid on a spatial surface`,
      );
    args.push(`rows[mat + ${12 + i}u].${selectors[type]}`);
  }
  const sample = (channel: number) =>
    `taktenSurface(input.uv.xy, ${channels?.length ? channel + ".0, " : ""}${args.join(", ")})`;
  const block = [`  var result = ${sample(0)};`];
  for (const [i, channel] of (channels ?? []).entries()) {
    const value = sample(i + 1);
    switch (channel) {
      case "emission":
        block.push(`  emission += max(vec3f(0.0), ${value}.rgb) * detail.z;`);
        break;
      case "materialFactors":
        block.push(`  factors = vec4f(saturate(${value}.xy), factors.zw);`);
        break;
      case "tangentNormal":
        block.push(`  normal = tkTangentNormal(input, normal, tkUnit(${value}.xyz), face);`);
        break;
    }
  }
  return block.join("\n");
}

/** Specialize managed surfaces while loading. Every frame reuses the compiled pipelines. */
export function spatialWgsl(shader?: SurfaceProgram): string {
  if (shader && !shader.wgsl)
    throw new Error(`[render-native] ${shader.sourceFile}: missing WGSL surface`);
  const unlit = shader?.lighting === "unlit";
  return (
    geometry +
    (unlit ? "" : lighting) +
    (shader?.wgsl ?? fullscreen) +
    /* wgsl */ `

@fragment fn spatialFragment(input: SpatialOut, @builtin(front_facing) front: bool) -> SpatialColor {
  let instance = rows[input.instance + 3u];
  let mat = u32(instance.x);
  let mask = f32((u32(instance.w) >> 1u) & 1u);
  let bright = rows[mat + 1u];
  var factors = rows[mat + 2u];
  let detail = rows[mat + 4u];
  let control = rows[mat + 5u];
  let flags = u32(control.y);
  let face = select(-input.winding, input.winding, front);
  let depth = dot(camera.eye.xyz - input.world, camera.back.xyz);
  let ray = select(-camera.back.xyz * depth, input.world - camera.eye.xyz, camera.eye.w > 0.0);
  let direction = tkUnit(-ray);
  var normal = tkUnit(input.normal) * face;
  var emission = bright.rgb * detail.z;
  var occlusion = 1.0;
  ${surface(shader)}
  let opacity = saturate(input.tint.a * result.a);
  if face * control.x < 0.0 || opacity < bright.a || tkCutaway(mat, input.world, false) { discard; }
  let blend = (flags & 4u) != 0u;
  let soft = rows[mat + 10u].y;
  var fade = 1.0;
  if soft > 0.0 { fade = smoothstep(0.0, soft, tkDepthGap(input.clip.xy, depth)); }
  let alpha = select(1.0, opacity * fade, blend);
  let associated = blend && (flags & 2u) != 0u;
  let source = input.tint.rgb * max(vec3f(0.0), result.rgb);
  ${
    unlit
      ? "return SpatialColor(vec4f(source * select(alpha, input.tint.a * fade, associated), alpha), mask);"
      : `
  // A managed PBR entry supplies associated texels. Built-ins use straight
  // texels and can carry associated color in the tint instead.
  let coverage = ${shader ? "result.a" : "input.tint.a"};
  let albedo = select(source, source / max(1e-6, coverage), associated);
  var radiance = albedo;
  if (flags & 1u) == 0u {
    radiance = tkLighting(input.world, normal, direction, albedo, factors, occlusion, (u32(instance.w) & 1u) != 0u, depth);
  }
  radiance += emission;
  let transmission = tkFog(input.world, ray);
  let horizon = tkHorizon(depth);
  if (flags & 8u) != 0u {
    radiance *= transmission * horizon;
  } else {
    radiance = mix(camera.fogColor.rgb, radiance, transmission);
    if horizon < 1.0 { radiance = mix(tkSky(ray).rgb, radiance, horizon); }
  }
  return SpatialColor(vec4f(radiance * alpha, alpha), mask);`
  }
}
`
  );
}
