import {
  detailVisibleWGSL,
  foliageOffsetWGSL,
  IndoorSky3D,
  weatherSurfaceSize,
  weatherSurfaceWGSL,
} from "@takten/graphics3d";
import type { SurfaceProgram } from "@takten/render";
import { TONE_WGSL } from "@takten/render/optics";
import { spatialDisplayWGSL } from "./spatialPost.wgsl";
import { outlineWGSL } from "./spatialOutlines.wgsl";
import { probeWGSL } from "./spatialProbes";
import { decalPageWGSL, decalProjectionWGSL } from "./spatialDecals.wgsl";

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
@group(0) @binding(1) var<storage, read> rows: array<vec4u>;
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

// Preserve every bit of integer masks, including patterns that encode a float NaN.
fn tkRow(index: u32) -> vec4f {
  return bitcast<vec4f>(rows[index]);
}

fn tkSurfaceInputs(mat: u32) -> vec4u {
  let at = rows[mat + 11u].z;
  if at == 0u { return vec4u(0u); }
  return rows[at];
}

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
  return transpose(mat3x4f(tkRow(index), tkRow(index + 1u), tkRow(index + 2u)));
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
  // glTF allows an arbitrary joint index in a zero-weight lane. Keep all
  // reads inside the palette even when adjacent rows hold integer masks.
  let at = vec4u(palette) + select(vec4u(0u), joints, weights > vec4f(0.0)) * 3u;
  return tkPose(at.x) * weights.x + tkPose(at.y) * weights.y
       + tkPose(at.z) * weights.z + tkPose(at.w) * weights.w;
}

fn tkViewClip(p: vec3f) -> vec4f {
  let depth = -p.z;
  let near = camera.lens.z;
  let far = camera.lens.w;
  let perspective = camera.eye.w > 0.0;
  let z = (far - depth) * select(1.0, near, perspective) / (far - near);
  return vec4f(p.xy / camera.lens.xy, z, select(1.0, depth, perspective));
}

fn tkScreenUv(viewPosition: vec3f) -> vec2f {
  let clip = tkViewClip(viewPosition);
  return clip.xy / select(clip.w, 1.0, abs(clip.w) < 1e-7) * vec2f(0.5, -0.5) + 0.5;
}

fn tkDepth(z: f32) -> f32 {
  let near = camera.lens.z;
  let far = camera.lens.w;
  return select(far - z * (far - near), near * far / (near + z * (far - near)), camera.eye.w > 0.0);
}

fn tkDepthFitForView() -> vec4f {
  let near = camera.lens.z;
  let far = camera.lens.w;
  return select(vec4f(near - far, far, 0.0, 1.0), vec4f(0.0, near * far, far - near, near), camera.eye.w > 0.0);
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

fn tkLocalClip(world: vec3f, right: vec4f, up: vec4f, forward: vec4f, lens: vec4f) -> vec4f {
  let p = vec4f(world, 1.0);
  let depth = dot(p, forward);
  let z = (depth - lens.y) * (lens.z / (lens.z - lens.y));
  return vec4f(vec2f(dot(p, right), dot(p, up)) * lens.x, z, depth);
}

struct SpatialColor {
  @location(0) radiance: vec4f,
  @location(1) mask: f32,
}

struct SpatialOut {
  @builtin(position) @invariant clip: vec4f,
  @location(0) world: vec3f,
  @location(1) local: vec3f,
  @location(2) normal: vec3f,
  @location(3) uv: vec4f,
  @location(4) dataUv: vec4f,
  @location(5) tint: vec4f,
  @location(6) @interpolate(flat) instance: u32,
  @location(7) @interpolate(flat) winding: f32,
  @location(8) viewPosition: vec3f,
  @location(9) @interpolate(flat) detailCoverage: f32,
  @location(10) @interpolate(flat) outline: u32,
  @location(11) displacement: vec3f,
}

${detailVisibleWGSL}
${foliageOffsetWGSL}

// Each frame row packs eight RG8 contact samples in increasing X, then Z.
fn tkBendTexel(first: u32, x: u32, z: u32) -> vec2f {
  let index = z * 256u + x;
  let word = rows[first + (index >> 3u)][(index >> 1u) & 3u];
  let pair = word >> ((index & 1u) * 16u);
  return vec2f(vec2u(pair & 255u, (pair >> 8u) & 255u));
}

fn tkBend(field: vec4u, world: vec2f) -> vec2f {
  let first = field.z;
  if first == 0u { return vec2f(0.0); }
  let uv = (world - bitcast<vec2f>(field.xy)) / 48.0;
  if any(uv <= vec2f(0.0)) || any(uv >= vec2f(1.0)) { return vec2f(0.0); }
  // Match a clamp-to-edge bilinear sample at texel centers.
  let p = clamp(uv * 256.0 - 0.5, vec2f(0.0), vec2f(255.0));
  // The uploaded strip includes one neutral neighbor at each cropped edge.
  let firstZ = field.w & 65535u;
  let count = field.w >> 16u;
  let z = u32(p.y);
  if z < firstZ || z >= firstZ + count { return vec2f(0.0); }
  let lo = vec2u(u32(p.x), z - firstZ);
  let hi = min(lo + 1u, vec2u(255u, count - 1u));
  let t = fract(p);
  let a = mix(tkBendTexel(first, lo.x, lo.y), tkBendTexel(first, hi.x, lo.y), t.x);
  let b = mix(tkBendTexel(first, lo.x, hi.y), tkBendTexel(first, hi.x, hi.y), t.x);
  return (mix(a, b, t.y) - 128.0) / 127.0;
}

fn tkTransform(vertex: u32, instance: u32) -> SpatialOut {
  let transform = instance * 4u;
  let info = tkRow(transform + 3u);
  let mat = u32(info.x);
  let layoutBits = u32(info.z);
  let skin = (layoutBits & 1u) != 0u;
  let extended = (layoutBits & 2u) != 0u;
  let morph = (layoutBits & 4u) != 0u;
  let foliageHeight = (layoutBits & 8u) != 0u;
  let floatAlpha = (layoutBits & 16u) != 0u;
  let stride = 9u + select(0u, 4u, skin) + select(0u, 6u, extended) +
      select(0u, 6u, morph) + select(0u, 1u, foliageHeight) + select(0u, 1u, floatAlpha);
  let start = vertex * stride;
  let model = tkPose(transform);
  var basis = tkLinear(model);
  let source = tkPoint(start);
  var position = source;
  var normal = tkPoint(start + 3u);
  let uv = tkUvAt(start + 6u);
  var out: SpatialOut;
  let vertexTint = unpack4x8unorm(vertices[start + 8u]);
  out.tint = vec4f(vertexTint.rgb * tkRow(mat).rgb, vertexTint.a);
  if floatAlpha { out.tint.a = bitcast<f32>(vertices[start + stride - 1u]); }
  var next = start + 9u;
  if skin {
    let bones = tkSkin(next, u32(info.y));
    position = bones * vec4f(position, 1.0);
    basis = basis * tkLinear(bones);
    next += 4u;
  }
  let sampling = tkRow(mat + 3u);
  let base = uv * sampling.xy + sampling.zw;
  out.uv = base.xyxy;
  out.dataUv = base.xyxy;
  if (u32(tkRow(mat + 5u).y) & 32u) != 0u {
    let frame = tkRow(mat + 12u).z;
    let corner = u32(uv.y);
    let local = vec2f(f32(corner & 1u), f32(corner >> 1u));
    out.dataUv = vec4f(select(uv, local, frame < 0.0), select(frame, uv.x, frame < 0.0), 0.0);
  }
  if extended {
    out.uv = vec4f(base, tkUvAt(next));
    out.dataUv = vec4f(tkUvAt(next + 2u), tkUvAt(next + 4u));
    next += 6u;
  }
  if morph {
    let weight = tkRow(mat + 4u).w;
    position += tkPoint(next) * weight;
    normal += tkPoint(next + 3u) * weight;
  }
  out.local = position;
  out.world = model * vec4f(position, 1.0);
  out.normal = tkUnit(tkNormalMatrix(basis) * normal);
  out.winding = select(-1.0, 1.0, determinant(basis) >= 0.0);
  out.instance = transform;
  // Instance origins are camera-relative before float32 conversion. The world
  // matrix remains available to lights, depth caches and custom surfaces.
  let origins = rows[mat + 11u].xy;
  var relative = out.world - camera.eye.xyz;
  if origins.x != 0u {
    let origin = tkRow(origins.x + instance - origins.y);
    out.displacement = tkLinear(model) * position;
    relative = out.displacement + origin.xyz;
    out.detailCoverage = origin.w;
  }
  let foliage = tkSurfaceInputs(mat).w;
  if foliage != 0u {
    let motion = tkRow(foliage);
    let mask = tkRow(foliage + 1u);
    let wind = tkRow(foliage + 2u);
    let bend = tkBend(rows[foliage + 3u], out.world.xz);
    var localY = source.y;
    if foliageHeight {
      localY = bitcast<f32>(vertices[start + stride - 1u - u32(floatAlpha)]) + motion.x;
    }
    let offset = tkFoliageOffset(out.world, localY, uv, wind, motion, mask, bend, camera.eye.xyz);
    out.world += offset;
    out.displacement += offset;
    relative += offset;
  }
  out.viewPosition = relative * tkBasis();
  return out;
}

fn tkCameraVertex(vertex: u32, instance: u32) -> SpatialOut {
  var out = tkTransform(vertex, instance);
  out.clip = tkViewClip(out.viewPosition);
  return out;
}

@vertex fn spatialVertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> SpatialOut {
  return tkCameraVertex(vertex, instance);
}

@vertex fn outlineVertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) span: u32) -> SpatialOut {
  let selection = rows[span];
  var out = tkCameraVertex(vertex, selection.x);
  out.outline = selection.y;
  return out;
}

fn tkCutaway(mat: u32, viewPosition: vec3f, shadow: bool) -> bool {
  let circle = tkRow(mat + 6u);
  let edge = tkRow(mat + 7u);
  if circle.w <= 0.0 || (shadow && edge.w == 0.0) { return false; }
  let depth = -viewPosition.z;
  if depth <= 0.0 || depth >= circle.z { return false; }
  let pixel = tkScreenUv(viewPosition) * camera.frame.xy;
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

fn tkDecodeImage(result: vec4f, flags: u32) -> vec4f {
  if (flags & 16u) == 0u { return result; }
  // Sprite pages are associated in sRGB byte space. Decode each cell before mixing.
  let rgb = saturate(result.rgb / max(result.a, 1e-6));
  let linear = select(pow((rgb + 0.055) / 1.055, vec3f(2.4)), rgb / 12.92, rgb <= vec3f(0.04045));
  return vec4f(linear, result.a);
}

fn tkSheetCell(frame: f32, grid: vec2f, uv: vec2f, sampling: vec4f, flags: u32) -> vec4f {
  let cell = vec2f(frame % grid.x, grid.y - 1.0 - floor(frame / grid.x));
  let scale = sampling.xy / grid;
  let inset = min(vec2f(0.5), 0.5 / (abs(scale) * vec2f(textureDimensions(baseMap, 0))));
  let p = sampling.zw + (cell + clamp(uv, inset, 1.0 - inset)) * scale;
  return tkDecodeImage(textureSampleLevel(baseMap, baseSampler, p, 0.0), flags);
}

// Anchor stochastic cutouts to local space at the projected texel scale.
fn tkAlphaThreshold(position:vec3f, flags:u32, cutoff:f32)->f32 {
  let footprint=max(length(dpdx(position)),length(dpdy(position)));
  if (flags & 64u)==0u {return cutoff;}
  let cell=floor(position*exp2(floor(log2(20.0/max(footprint,1e-8)))));
  return max(1e-6,fract(52.982*fract(dot(cell,vec3f(0.06711,0.00584,0.037)))));
}

fn tkOpacity(sampleAlpha: f32, vertexAlpha: f32, mat: u32) -> f32 {
  // Round the product of texture and interpolated vertex coverage first.
  // Color, outlines and shadow maps must agree even at the exact mask cutoff.
  let coverage = saturate(sampleAlpha) * vertexAlpha;
  return coverage * tkRow(mat).a;
}

fn tkTangentNormal(input: SpatialOut, n: vec3f, tangent: vec3f, face: f32) -> vec3f {
  let dx = tkBasis() * dpdx(input.viewPosition);
  let dy = tkBasis() * dpdy(input.viewPosition);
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
@group(1) @binding(10) var pointDepth: texture_depth_2d_array;
@group(1) @binding(11) var spotDepth: texture_depth_2d_array;

const TK_PI = 3.14159265;

${probeWGSL}
${weatherSurfaceWGSL}

fn tkIndoorSky(at: u32, point: vec3f, dx: vec3f, dy: vec3f) -> f32 {
  var sky = 1.0;
  let count = u32(tkRow(at).x);
  for (var i = 0u; i < count; i++) {
    let base = at + 1u + i * ${IndoorSky3D.roomRows}u;
    let local = tkPose(base);
    let p = local * vec4f(point, 1.0);
    let room = tkRow(base + 3u);
    let width = abs(local * vec4f(dx, 0.0)) + abs(local * vec4f(dy, 0.0));
    let edge = min(width * 0.5, vec3f(${IndoorSky3D.maxPixelRadius}));
    if any(abs(p) > room.xyz + edge) { continue; }
    let openings = vec2u(tkRow(base + 4u).xy);
    var nearest = 1.0;
    for (var j = openings.x; j < openings.y; j += 2u) {
      let aperture = tkRow(at + j);
      let delta = max(abs(p - aperture.xyz) - tkRow(at + j + 1u).xyz, vec3f(0.0)) * aperture.w;
      nearest = min(nearest, dot(delta, delta));
    }
    sky = min(sky, mix(1.0, room.w, smoothstep(0.0, 1.0, sqrt(nearest))));
  }
  return sky;
}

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

fn tkCubeFace(ray: vec3f) -> u32 {
  let d = abs(ray);
  if d.x >= d.y && d.x >= d.z { return select(0u, 1u, ray.x < 0.0); }
  if d.y >= d.z { return select(2u, 3u, ray.y < 0.0); }
  return select(4u, 5u, ray.z < 0.0);
}

fn tkFilterDepth(map: texture_depth_2d_array, uv: vec2f, layer: i32, z: f32) -> f32 {
  // Every projection has a two-texel guard. A tap at a cube edge sees the
  // neighboring directions projected by this face and cannot cross layers.
  let d = 0.5 / f32(textureDimensions(map).x);
  return 0.25 * (
    textureSampleCompareLevel(map, sunSampler, uv + vec2f(-d, -d), layer, z)
    + textureSampleCompareLevel(map, sunSampler, uv + vec2f(d, -d), layer, z)
    + textureSampleCompareLevel(map, sunSampler, uv + vec2f(-d, d), layer, z)
    + textureSampleCompareLevel(map, sunSampler, uv + vec2f(d, d), layer, z));
}

fn tkLocalVisibility(world: vec3f, normal: vec3f, emitter: vec3f, point: bool, shadow: f32) -> f32 {
  let info = tkRow(u32(abs(shadow)));
  let receiver = world + normal * info.w;
  let face = select(0u, tkCubeFace(receiver - emitter), point);
  let at = u32(info.x) + face * 16u;
  let lens = tkRow(at + 3u);
  let clip = tkLocalClip(receiver, tkRow(at), tkRow(at + 1u), tkRow(at + 2u), lens);
  let required = shadow < 0.0;
  // Normal bias can move the receiver outside the projection even inside the light cone.
  let covered = clip.w > lens.y && clip.w < lens.z && all(abs(clip.xy) <= vec2f(clip.w));
  if !covered { return select(1.0, 0.0, required); }
  let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
  let z = clip.z / clip.w + info.z;
  let layer = i32(info.y) + i32(face);
  var visibility: f32;
  if point {
    visibility = tkFilterDepth(pointDepth, uv, layer, z);
  } else {
    visibility = tkFilterDepth(spotDepth, uv, layer, z);
  }
  return mix(1.0, visibility, select(camera.back.w, 1.0, required));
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

fn tkMask(at: u32) -> u32 {
  return rows[at >> 2u][at & 3u];
}

struct TkSurface {
  world: vec3f, normal: vec3f, view: vec3f, diffuse: vec3f, f0: vec3f,
  nv: f32, roughness: f32, coat: f32, coatRoughness: f32, receives: bool,
}

fn tkResponse(s: TkSurface, light: vec3f, nl: f32, irradiance: vec3f) -> vec3f {
  let halfVector = tkUnit(light + s.view);
  let nh = saturate(dot(s.normal, halfVector));
  let lh = saturate(dot(light, halfVector));
  let f = tkFresnel(lh, s.f0);
  var response = s.diffuse * (1.0 - f) + f * tkSpecular(s.nv, nl, nh, s.roughness);
  if s.coat > 0.0 {
    let coat = s.coat * tkFresnel(lh, vec3f(0.04));
    response = response * (1.0 - coat) + coat * tkSpecular(s.nv, nl, nh, s.coatRoughness);
  }
  return response * irradiance * nl;
}

fn tkLocalDirect(s: TkSurface, at: u32) -> vec3f {
  let position = tkRow(at + 1u);
  let axis = tkRow(at + 2u);
  let delta = position.xyz - s.world;
  let d2 = dot(delta, delta);
  var attenuation = 1.0;
  if axis.w > 0.0 {
    let range2 = axis.w * axis.w;
    if d2 >= range2 { return vec3f(0.0); }
    let ratio = d2 / range2;
    let falloff = saturate(1.0 - ratio * ratio);
    attenuation = falloff * falloff;
  }
  let light = tkUnit(delta);
  let nl = saturate(dot(s.normal, light));
  if nl <= 0.0 { return vec3f(0.0); }
  let extra = tkRow(at + 3u);
  let point = position.w == 3.0;
  if !point {
    // Squared chord length retains the penumbra when both cosines round to 1.
    let separation = light - axis.xyz;
    let cone = dot(separation, separation);
    if cone >= extra.x && cone != 0.0 { return vec3f(0.0); }
    if extra.y < extra.x { attenuation *= 1.0 - smoothstep(extra.y, extra.x, cone); }
  }
  if s.receives && extra.z != 0.0 {
    attenuation *= tkLocalVisibility(s.world, s.normal, position.xyz, point, extra.z);
  }
  let source = tkRow(at);
  let irradiance = source.xyz * (source.w * attenuation / max(0.01, d2));
  return tkResponse(s, light, nl, irradiance);
}

fn tkLighting(world: vec3f, normal: vec3f, view: vec3f, albedo: vec3f, factors: vec4f,
              occlusion: f32, receives: bool, depth: f32,
              instance: u32, displacement: vec3f, geometric: vec3f, skyPoint: vec3f, skyDx: vec3f, skyDy: vec3f) -> vec3f {
  let roughness = saturate(factors.x);
  let metal = saturate(factors.y);
  let f0 = mix(vec3f(0.04), albedo, metal);
  let diffuse = albedo * (1.0 - metal) / TK_PI;
  let nv = max(1e-4, dot(normal, view));
  var direct = vec3f(0.0);
  var indirect = vec3f(0.0);
  let count = camera.viewFlags & 0x07ffffffu;
  var directCount = count;
  var words = 0u;
  var xyMask = 0u;
  var zMask = 0u;
  var volumes = vec2u(0u);
  if (camera.viewFlags & 0x20000000u) != 0u {
    let lightingHeader = camera.lightOffset + count * 4u + select(0u, 2u, (camera.viewFlags & 0x40000000u) != 0u);
    let grid = tkRow(lightingHeader);
    volumes = vec2u(tkRow(lightingHeader + 1u).xy);
    words = u32(grid.y);
    if words > 0u {
      directCount = u32(grid.x);
      let perspective = camera.eye.w > 0.0;
      let p = (world - camera.eye.xyz) * tkBasis();
      let ndc = p.xy / (camera.lens.xy * select(1.0, depth, perspective));
      let tile = vec2u(clamp(floor((ndc + 1.0) * vec2f(8.0, 4.5)), vec2f(0.0), vec2f(15.0, 8.0)));
      let d = select(depth, log2(max(depth, camera.lens.z)), perspective);
      let slice = u32(clamp(floor(d * grid.z + grid.w), 0.0, 23.0));
      let base = (lightingHeader + 2u) * 4u;
      xyMask = base + (tile.y * 16u + tile.x) * words;
      zMask = base + (144u + slice) * words;
    }
  }
  let s = TkSurface(world, normal, view, diffuse, f0, nv, roughness, factors.z, factors.w, receives);
  // Globals precede every local emitter. A direct view needs no extra header.
  var i = 0u;
  for (; i < directCount; i++) {
    let at = camera.lightOffset + i * 4u;
    let kind = tkRow(at + 1u).w;
    if kind >= 3.0 { break; }
    let source = tkRow(at);
    let axis = tkRow(at + 2u);
    let extra = tkRow(at + 3u);
    var irradiance = source.xyz * source.w;
    if kind < 2.0 {
      if kind == 1.0 {
        let weight = 0.5 * dot(normal, tkUnit(axis.xyz)) + 0.5;
        irradiance = mix(extra.rgb, source.rgb, weight) * source.w;
      }
      indirect += diffuse * irradiance;
      continue;
    }
    let light = tkUnit(axis.xyz);
    let nl = saturate(dot(normal, light));
    if nl <= 0.0 { continue; }
    if receives {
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
    direct += tkResponse(s, light, nl, irradiance);
  }
  // Preserve accumulation order. The dense path advances one contiguous row
  // group, while sparse views skip whole empty words before enumerating bits.
  for (; i < directCount; i++) {
    direct += tkLocalDirect(s, camera.lightOffset + i * 4u);
  }
  for (var word = 0u; word < words; word++) {
    var candidates = tkMask(xyMask + word) & tkMask(zMask + word);
    while candidates != 0u {
      let index = directCount + word * 32u + firstTrailingBit(candidates);
      direct += tkLocalDirect(s, camera.lightOffset + index * 4u);
      candidates &= candidates - 1u;
    }
  }
  if camera.environment.x > 0.0 {
    let lod = f32(textureNumLevels(reflectionMap) - 1u);
    let spec = textureSampleLevel(reflectionMap, panoramaSampler, tkPanorama(reflect(-view, normal)), roughness * lod).rgb;
    let ambient = textureSampleLevel(reflectionMap, panoramaSampler, tkPanorama(normal), lod * 0.7).rgb;
    indirect += camera.environment.x * (ambient * diffuse + spec * tkFresnel(nv, f0) * (1.0 - roughness * 0.65));
  }
  if volumes.x != 0u { indirect *= tkIndoorSky(volumes.x, skyPoint, skyDx, skyDy); }
  if volumes.y != 0u { indirect += diffuse * tkProbeIrradiance(volumes.y, instance, displacement, normal, tkBasis() * geometric); }
  return direct + indirect * occlusion;
}
`;

const shadowVertices = /* wgsl */ `
@vertex fn shadowVertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> SpatialOut {
  var out = tkTransform(vertex, instance);
  out.clip = tkSunClip(out.world);
  return out;
}

@vertex fn localShadowVertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> SpatialOut {
  var out = tkTransform(vertex, instance);
  out.clip = tkLocalClip(out.world, camera.sunRight, camera.sunUp, camera.sunForward, camera.sunLens);
  return out;
}
`;

const fullscreen = /* wgsl */ `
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

${TONE_WGSL}
fn tkEnvironmentNeutral(rgb: vec3f) -> vec3f {
  let black = min(rgb.r, min(rgb.g, rgb.b));
  let color = rgb - select(0.04, black - 6.25 * black * black, black < 0.08);
  let peak = max(color.r, max(color.g, color.b));
  if peak < 0.76 { return color; }
  let shoulder = 1.0 - 0.0576 / (peak - 0.52);
  let chroma = 1.0 / (1.0 + 0.15 * (peak - shoulder));
  return mix(vec3f(shoulder), color * (shoulder / peak), chroma);
}

// The environment operator works in Rec. 2020 primaries. The 2.2 power is part of
// the AgX look before converting back to linear sRGB, ahead of the display transfer.
fn tkEnvironmentAgX(rgb: vec3f) -> vec3f {
  let rec2020 = mat3x3f(vec3f(0.6274, 0.0691, 0.0164), vec3f(0.3293, 0.9195, 0.0880),
                      vec3f(0.0433, 0.0113, 0.8956)) * rgb;
  let inset = mat3x3f(vec3f(0.85662715, 0.13731897, 0.11189821), vec3f(0.09512124, 0.76124199, 0.07679942),
                      vec3f(0.04825161, 0.10143904, 0.81130237));
  let outset = mat3x3f(vec3f(1.12710058, -0.14132976, -0.14132976), vec3f(-0.11060664, 1.15782370, -0.11060664),
                       vec3f(-0.01649394, -0.01649394, 1.25193641));
  let look = outset * tkAgXContrast(inset * rec2020);
  let linear = pow(max(look, vec3f(0.0)), vec3f(2.2));
  return saturate(mat3x3f(vec3f(1.6605, -0.1246, -0.0182), vec3f(-0.5876, 1.1329, -0.1006),
                          vec3f(-0.0728, -0.0083, 1.1187)) * linear);
}
${spatialDisplayWGSL}
@group(1) @binding(16) var tkGlow: texture_2d<f32>;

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
  let uv = input.uv;
  let scene = textureSampleLevel(opaqueColor, sceneSampler, uv, 0.0);
  var radiance = scene.rgb * (1.0 - tkEdgeShadow(uv));
  var alpha = saturate(scene.a);
  var exposure = camera.environment.y;
  var curve = 0.0;
  var grade = 0u;
  var post = 0u;
  var display = 8u;
  if (camera.viewFlags & 0x40000000u) != 0u {
    grade = camera.lightOffset + 4u * (camera.viewFlags & 0x07ffffffu);
    exposure = tkRow(grade).x;
    curve = tkRow(grade).w;
    post = rows[grade + 1u].w;
    display = 9u;
    if post != 0u {
      display = rows[post + 12u].x;
      let bloom = tkRow(post + 6u);
      if bloom.a > 0.0 {
        let glow = textureSampleLevel(tkGlow, sceneSampler, uv, 0.0).rgb * bloom.rgb * bloom.a;
        radiance += glow;
        alpha = saturate(max(alpha, max(glow.r, max(glow.g, glow.b))));
      }
    }
  }
  let straight = max(radiance, vec3f(0.0)) * (exposure / max(alpha, 1e-6));
  var mapped = straight;
  if camera.environment.z == 1.0 { mapped = tkEnvironmentAces(straight); }
  else if camera.environment.z == 2.0 { mapped = tkEnvironmentNeutral(straight); }
  else if camera.environment.z == 3.0 { mapped = tkEnvironmentAgX(straight); }
  else { mapped = tkTone(straight, curve); }
  let outlined = tkOutline(uv, vec4f(mapped * alpha, alpha), input.associated);
  return tkDisplay(outlined, uv, grade, post, display);
}
`;

function surface(shader?: SurfaceProgram, shadow = false): string {
  if (!shader)
    return /* wgsl */ `
  let mapDx = dpdx(input.uv.xy);
  let mapDy = dpdy(input.uv.xy);
  var result: vec4f;
  if (flags & 32u) != 0u {
    let sheet = tkRow(mat + 12u);
    let cursor = clamp(input.dataUv.z, 0.0, sheet.x * sheet.y - 1.0);
    let first = floor(cursor);
    let sampling = tkRow(mat + 3u);
    result = tkSheetCell(first, sheet.xy, input.dataUv.xy, sampling, flags);
    if sheet.w > 0.0 && cursor > first {
      let next = tkSheetCell(first + 1.0, sheet.xy, input.dataUv.xy, sampling, flags);
      result = mix(result, next, fract(cursor));
    }
  } else {
    result = tkDecodeImage(textureSampleGrad(baseMap, baseSampler, input.uv.xy, mapDx, mapDy), flags);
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
  // Authored normals use the display camera even in a light's depth pass.
  // Double-sided materials retain the vertex normal on both faces.
  const normal =
    shader.lighting === "pbr"
      ? "tkUnit(input.normal) * select(1.0, -1.0, control.x < 0.0)"
      : "tkUnit(input.normal)";
  const args = [
    "input.local",
    "transpose(tkBasis()) * tkNormalMatrix(tkLinear(tkPose(input.instance)))",
    normal + " * tkBasis()",
    "direction * tkBasis()",
    shadow ? "pixel" : "input.clip.xy / camera.frame.xy",
    "camera.frame.xy",
    "control.z",
  ];
  if (spatial.depth) args.push("tkDepthGap(input.clip.xy, depth)");
  if (spatial.tint) args.push("input.tint.rgb");
  if (spatial.depthSamples) args.push("opaqueDepth", "tkDepthFitForView()", "depth");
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
    args.push(`tkRow(mat + ${12 + i}u).${selectors[type]}`);
  }
  const sample = (channel: number) =>
    `taktenSurface(input.uv.xy, ${channels?.length ? channel + ".0, " : ""}${args.join(", ")})`;
  if (shadow) {
    const block = [`let alpha = tkOpacity(${sample(0)}.a, input.tint.a, mat);`];
    if (spatial.discards !== false) {
      // An auxiliary channel may discard the entire fragment.
      for (let i = 0; i < (channels?.length ?? 0); i++) block.push(`_ = ${sample(i + 1)};`);
    }
    return block.join("\n  ");
  }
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

const viewRay = /* wgsl */ `
  let depth = -input.viewPosition.z;
  let ray = select(-camera.back.xyz * depth, tkBasis() * input.viewPosition, camera.eye.w > 0.0);
  let direction = select(camera.back.xyz, tkUnit(-ray), camera.eye.w > 0.0);`;

const cameraCoverage = /* wgsl */ `
  let threshold=tkAlphaThreshold(input.local,u32(control.y),bright.a);
  if face * control.x < 0.0 || opacity < threshold || tkCutaway(mat, input.viewPosition, false) ||
     !tkDetailVisible(input.clip.xy, input.detailCoverage) { discard; }`;

function coverageFragments(shader?: SurfaceProgram) {
  // A refractive surface needs completed opaque attachments. Only opaque and
  // masked programs evaluate a custom coverage function in the depth pass.
  const alpha =
    shader && !shader.spatial.color && !shader.spatial.depth
      ? surface(shader, true)
      : "let alpha = tkOpacity(textureSample(baseMap, baseSampler, input.uv.xy).a, input.tint.a, mat);";
  return /* wgsl */ `
@fragment fn outlineFragment(input: SpatialOut, @builtin(front_facing) front: bool) -> @location(0) u32 {
  let mat = u32(tkRow(input.instance + 3u).x);
  let control = tkRow(mat + 5u);
  let bright = tkRow(mat + 1u);
  let face = select(-input.winding, input.winding, front);
  ${viewRay}
  let pixel = input.clip.xy / camera.frame;
  ${alpha}
  let opacity = alpha;
  ${cameraCoverage}
  return (input.outline << 16u) | 0x7f7fu;
}

@fragment fn shadowFragment(input: SpatialOut, @builtin(front_facing) front: bool) {
  let mat = u32(tkRow(input.instance + 3u).x);
  let control = tkRow(mat + 5u);
  // Match Three's default shadow side: the exit face of a closed solid.
  let shadowSide = -control.x;
  let face = select(-input.winding, input.winding, front);
  ${viewRay}
  let pixel = tkScreenUv(input.viewPosition);
  ${alpha}
  let threshold=tkAlphaThreshold(input.local,u32(control.y),tkRow(mat+1u).w);
  if face * shadowSide < 0.0 || alpha < threshold || tkCutaway(mat, input.viewPosition, true) ||
     !tkDetailVisible(input.clip.xy, input.detailCoverage) { discard; }
}
`;
}

/** Specialize managed surfaces while loading. Every frame reuses the compiled pipelines. */
export function spatialWgsl(shader?: SurfaceProgram): string {
  if (shader && !shader.wgsl)
    throw new Error(`[render-native] ${shader.sourceFile}: missing WGSL surface`);
  const unlit = shader?.lighting === "unlit";
  return (
    geometry +
    (unlit ? "" : lighting + decalProjectionWGSL) +
    (shader?.wgsl ?? fullscreen + outlineWGSL + decalPageWGSL) +
    shadowVertices +
    coverageFragments(shader) +
    /* wgsl */ `

@fragment fn spatialFragment(input: SpatialOut, @builtin(front_facing) front: bool) -> SpatialColor {
  let instance = tkRow(input.instance + 3u);
  let mat = u32(instance.x);
  let mask = f32((u32(instance.w) >> 1u) & 1u);
  let bright = tkRow(mat + 1u);
  var factors = tkRow(mat + 2u);
  let detail = tkRow(mat + 4u);
  let control = tkRow(mat + 5u);
  let flags = u32(control.y);
  let face = select(-input.winding, input.winding, front);
  ${viewRay}
  // Raster rows increase downward. Contact follows the face toward the eye,
  // even on a smooth, mirrored, double-sided or normal-mapped receiver.
  let dx = dpdx(input.viewPosition);
  let dy = dpdy(input.viewPosition);
  let geometric = normalize(cross(dy, dx));
  var normal = tkUnit(input.normal) * face;
  ${
    unlit
      ? ""
      : `
  // Capture derivatives before discards and divergent light/volume lookups.
  let skyPoint = input.viewPosition + (normal * tkBasis()) * ${IndoorSky3D.surfaceOffset};
  let skyDx = dpdx(skyPoint);
  let skyDy = dpdy(skyPoint);`
  }
  var emission = bright.rgb * detail.z;
  var occlusion = 1.0;
  ${surface(shader)}
  let opacity = tkOpacity(result.a, input.tint.a, mat);
  ${cameraCoverage}
  var source = ${shader?.spatial.tint ? "" : "input.tint.rgb * "}max(vec3f(0.0), result.rgb);
  ${
    unlit
      ? ""
      : `
  let inputs = tkSurfaceInputs(mat);
  if inputs.z != 0u && (flags & 5u) == 0u {
    let grid = tkRow(inputs.z);
    let climate = tkRow(inputs.z + 1u);
    let offset = floor((input.world.xz - grid.xy) * grid.z + vec2f(0.5));
    let coord = vec2u(clamp(offset, vec2f(0.0), vec2f(${weatherSurfaceSize - 1}.0)));
    let id = coord.x + ${weatherSurfaceSize}u * coord.y;
    let cell = tkRow(inputs.z + 2u + id / 4u)[id % 4u];
    let response = tkWeather(input.world, tkUnit(input.normal).y * face, factors.x, factors.y, grid, climate, cell);
    source = mix(source * response.x, vec3f(0.76, 0.84, 0.91), response.w);
    factors.x = response.y;
    factors.y = response.z;
  }
  if inputs.y != 0u {
    let basis = tkBasis();
    tkProjectDecals(inputs.xy, basis * input.viewPosition, basis * dx, basis * dy, basis * geometric, &source, &normal);
  }`
  }
  // A diagnostic replay reuses the normal and coverage of this exact material.
  if (camera.viewFlags & 0x10000000u) != 0u {
    let bits = ${shader ? 9 : 1}u | ((u32(instance.w) & 1u) << 1u) | ${unlit ? "4u" : "((flags & 1u) << 2u)"};
    if (camera.viewFlags & 0x08000000u) != 0u {
      // Geometry-only replay. RG encodes the world face direction. Split
      // positive float32 depth into exact 11- and 12-bit integers and an exponent.
      let axis = tkBasis() * geometric;
      let n = axis / dot(abs(axis), vec3f(1.0));
      let fold = (1.0 - abs(n.yx)) * select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0));
      let oct = select(n.xy, fold, n.z < 0.0);
      let d = bitcast<u32>(depth);
      return SpatialColor(vec4f(oct, f32((d >> 12u) & 2047u), f32(d & 4095u) - 2048.0), f32(d >> 23u) / 255.0);
    }
    return SpatialColor(vec4f(normal, depth), f32(bits) / 255.0);
  }
  let blend = (flags & 4u) != 0u;
  let soft = tkRow(mat + 10u).y;
  var fade = 1.0;
  if soft > 0.0 { fade = smoothstep(0.0, soft, tkDepthGap(input.clip.xy, depth)); }
  let alpha = select(1.0, opacity * fade, blend);
  let associated = blend && (flags & 2u) != 0u;
  ${
    unlit
      ? "return SpatialColor(vec4f(source * select(alpha, input.tint.a * tkRow(mat).a * fade, associated), alpha), mask);"
      : `
  // A managed PBR entry supplies associated texels. Built-ins use straight
  // texels and can carry associated color in the tint instead.
  let coverage = ${shader ? "saturate(result.a)" : "input.tint.a * tkRow(mat).a"};
  let albedo = select(source, source / max(1e-6, coverage), associated);
  var radiance = albedo;
  if (flags & 1u) == 0u {
    radiance = tkLighting(input.world, normal, direction, albedo, factors, occlusion,
                          (u32(instance.w) & 1u) != 0u, depth, input.instance, input.displacement, geometric,
                          skyPoint, skyDx, skyDy);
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
