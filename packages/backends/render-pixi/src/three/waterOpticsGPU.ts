import { LessEqualCompare, type Texture } from "three";
import type { Node, NodeMaterial } from "three/webgpu";
import {
  Fn,
  cameraProjectionMatrix,
  cameraViewMatrix,
  cameraWorldMatrix,
  float,
  modelWorldMatrix,
  positionGeometry,
  screenCoordinate,
  uniform,
  uniformTexture,
  vec2,
  vec3,
  vec4,
  wgsl,
  wgslFn,
} from "three/tsl";
import { fallbackDepthTexture } from "./depth";
import { gerstnerShader, rippleGradient, waterFields } from "./waterFields";
import type { PlaneUniforms, WaveUniforms } from "./water";
import { nearestGPU, reflectionGeometryGPU, traceRayGPU } from "./reflectionTrace";
import { causticVisibility } from "./waterShadows";

declare const ENGINE_SPATIAL_SSR: boolean | undefined;
const nearest = wgsl(nearestGPU);
const traceWater =
  typeof ENGINE_SPATIAL_SSR === "undefined" || ENGINE_SPATIAL_SSR
    ? wgslFn<Record<string, Node>>(
        `
fn tkWaterHit(pixel: vec2f, surface: f32, p: vec3f, ray: vec3f, facing: f32, roughness: f32,
    depthMap: texture_depth_2d, surfaces: texture_2d<f32>, odd: texture_2d<f32>, even: texture_2d<f32>,
    opaque: texture_2d<f32>, opaqueSampler: sampler, proj: mat4x4f, inv: mat4x4f,
    settings: vec4f, reversed: f32, planar: f32) -> vec4f {
  if (planar > 0.0 || settings.x <= roughness || -p.z >= settings.y) { return vec4f(0.0); }
  let uv = pixel / vec2f(textureDimensions(depthMap));
  return tkTraceRay(uv, surface, p, ray, facing, roughness, depthMap, surfaces, odd, even,
    opaque, opaqueSampler, proj, inv, settings, reversed);
}
${reflectionGeometryGPU}
${traceRayGPU}`,
        [nearest],
      )
    : undefined;

const gerstner = wgslFn<Record<string, Node>>(gerstnerShader("wgsl"));
const gradient = wgslFn<Record<string, Node>>(rippleGradient("wgsl"));

export function waterVertexGPU(p: Node<"vec2">, field: WaveUniforms) {
  const wave = gerstner({
    p,
    waves: uniform(field.waves),
    phases: uniform(field.phase),
  }) as Node<"mat3">;
  return {
    offset: wave.mul(vec3(1, 0, 0)),
    normal: wave.mul(vec3(0, 1, 0)),
    jacobian: wave.mul(vec3(0, 0, 1)).x,
  };
}

const refractBed = wgslFn<Record<string, Node>>(
  `
fn tkRefractBed(pixel: vec2f, position: vec3f, water: vec3f, shift: vec2f, surface: f32,
    jacobian: f32, wake: f32, opaque: texture_2d<f32>, opaqueSampler: sampler, depthMap: texture_depth_2d,
    odd: texture_2d<f32>, even: texture_2d<f32>, levels: f32, padding: f32,
    atlas: texture_depth_2d, comparison: sampler_comparison, shadow: vec4f, tiles: mat4x4f,
    slices: mat4x4f, a: mat4x4f, b: mat4x4f, c: mat4x4f, d: mat4x4f,
    inv: mat4x4f, worldMatrix: mat4x4f, basis: mat3x3f, optics: vec4f, foamParams: vec4f,
    absorption: vec3f, scatter: vec3f, sun: vec3f, radiance: vec3f, reversed: f32) -> vec4f {
  let size = vec2i(textureDimensions(depthMap));
  let screen = pixel / vec2f(size);
  let clear = 1.0 - reversed;
  var raw = textureLoad(depthMap, vec2i(pixel), 0);
  let gap = select(max(0.0, position.z - tkWaterView(screen, raw, inv).z), 1.0, raw == clear);
  var uv = screen + shift * min(gap, 1.0);
  if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0)) ||
      tkBlocked(depthMap, odd, even, uv, size, surface, 0.0, reversed, levels, padding)) {
    uv = screen;
  } else {
    let candidate = textureLoad(depthMap, vec2i(uv * vec2f(size)), 0);
    let hit = (worldMatrix * vec4f(tkWaterView(uv, candidate, inv), 1.0)).xyz;
    let height = dot(hit - water, basis[1]);
    if (candidate != clear && height * dot(worldMatrix[3].xyz - water, basis[1]) > 0.0) {
      uv = screen;
    } else {
      raw = candidate;
    }
  }
  let point = tkWaterView(uv, raw, inv);
  let hasBed = raw != clear;
  let depth = select(1e6, max(0.0, position.z - point.z), hasBed);
  var lod = select(0.0, min(optics.w, optics.y * depth), hasBed);
  while (lod > 0.0 && tkBlocked(depthMap, odd, even, uv, size, surface, lod, reversed, levels, padding)) {
    lod = ceil(lod) - 1.0;
  }
  var bed = textureSampleLevel(opaque, opaqueSampler, uv, lod).rgb;
  let world = (worldMatrix * vec4f(point, 1.0)).xyz;
  let crossNormal = cross(dpdy(world), dpdx(world));
  let n = crossNormal / max(length(crossNormal), 1e-8);
  let facing = max(0.0, dot(sun, n));
  let altitude = dot(sun, basis[1]);
  if (hasBed && altitude > 0.0 && foamParams.z > 0.0 && any(radiance > vec3f(0.0))) {
    let travel = max(0.0, dot(water - world, basis[1])) / max(altitude, 0.01);
    let projected = ((world + travel * sun) * basis).xz;
    let light = tkCaustic(projected, optics.z) * foamParams.z * exp(-depth * foamParams.w);
    let visible = tkSunlight(world, n, -point.z, 1.0 - 2.0 * reversed, atlas, comparison,
      shadow, tiles, slices, a, b, c, d);
    bed += bed * radiance * (light * facing * altitude * visible);
  }
  let through = select(vec3f(0.0), exp(-depth * absorption), hasBed);
  let body = mix(scatter, bed, through);
  let crest = 1.0 - smoothstep(0.2, 0.55, jacobian);
  let foam = tkFoam((water * basis).xz, optics.z, depth, foamParams, max(crest, wake));
  return vec4f(body, foam);
}

fn tkWaterView(uv: vec2f, raw: f32, inv: mat4x4f) -> vec3f {
  let p = inv * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), raw, 1.0);
  return p.xyz / max(p.w, 1e-7);
}

fn tkBlocked(depth: texture_depth_2d, odd: texture_2d<f32>, even: texture_2d<f32>, uv: vec2f,
    size: vec2i, surface: f32, lod: f32, reversed: f32, levels: f32, padding: f32) -> bool {
  let mip = u32(ceil(lod));
  let level = select(min(mip + 1u, u32(levels)), 0u, mip == 0u);
  let count = max(size >> vec2u(level), vec2i(1));
  let footprint = 2.75 / vec2f(max(size >> vec2u(mip), vec2i(1)));
  let radius = select(footprint, 0.5 / vec2f(size), mip == 0u) + padding / vec2f(size);
  let lo = max(vec2i(floor((uv - radius) * vec2f(count))), vec2i(0));
  let hi = min(vec2i(floor((uv + radius) * vec2f(count))), count - 1);
  for (var y = lo.y; y <= hi.y; y++) {
    for (var x = lo.x; x <= hi.x; x++) {
      let raw = tkNearest(vec2i(x,y), i32(level), depth, odd, even);
      if (select((raw < surface), (raw > surface), reversed > 0.0)) { return true; }
    }
  }
  return false;
}
${causticVisibility("wgsl")}
${waterFields("wgsl")}`,
  [nearest],
);

export function sampled(inputs: PlaneUniforms, read: () => Texture | undefined, initial?: Texture) {
  const node = uniformTexture(initial);
  const empty = node.value;
  inputs.textures.push(() => {
    node.value = read() ?? empty;
  });
  return node;
}

export function waterOpticsGPU(material: NodeMaterial, inputs: PlaneUniforms) {
  const field = inputs.water!;
  const reversed = uniform(inputs.environment).w;
  const basis = uniform(field.basis);
  const base = modelWorldMatrix.mul(vec4(positionGeometry, 1)).xyz;
  const wave = waterVertexGPU(basis.transpose().mul(base).xz, field);
  const displaced = base.add(basis.mul(wave.offset));
  const world = displaced.toVarying();
  const localNormal = wave.normal.toVarying();
  const jacobian = wave.jacobian.toVarying();
  const position = cameraViewMatrix.mul(vec4(displaced, 1)).xyz;
  const point = position.toVarying();
  material.vertexNode = cameraProjectionMatrix.mul(vec4(position, 1));
  const projected = cameraProjectionMatrix.mul(vec4(point, 1));
  const surface = projected.z.div(projected.w);
  const optics = uniform(field.optics);
  const detail = uniform(field.detail);
  const p = basis.transpose().mul(world).xz;
  const ripple = (map: ReturnType<typeof sampled>, uv: Node<"vec2">) =>
    map.sample(uv).rg.mul(2).sub(1);
  const broad = ripple(
    sampled(inputs, () => field.map),
    p.mul(0.43).add(vec2(0.031, -0.017).mul(optics.z)),
  );
  const fine = ripple(
    sampled(inputs, () => field.second),
    p.mul(1.27).add(vec2(-0.023, 0.041).mul(optics.z)),
  );
  const image = sampled(inputs, () => field.ripple);
  const wake = Fn((builder) => {
    builder.addSamplerNode(image);
    return gradient({ p, domain: uniform(field.domain), image, s: image }) as Node<"vec3">;
  })();
  const slope = broad.mul(detail.x).add(fine.mul(detail.y)).add(wake.xy);
  const local = localNormal.add(vec3(slope.x, 0, slope.y));
  const normal = cameraViewMatrix.mul(vec4(basis.mul(local), 0)).xyz.normalize();
  const perspective = cameraProjectionMatrix.mul(vec4(0, 0, 0, 1)).w.equal(0);
  const incident = perspective.select(point.normalize(), vec3(0, 0, -1));
  const shift = normal.xy.mul(vec2(1, -1)).mul(optics.x);
  const opaque = sampled(inputs, () => field.opaque);
  const depthMap = sampled(inputs, () => field.depth, fallbackDepthTexture(material)).setSampler(
    false,
  );
  const odd = sampled(inputs, () => field.odd).setSampler(false);
  const even = sampled(inputs, () => field.even).setSampler(false);
  const settings = uniform(field.trace);
  const { shadows } = field;
  const fallback = fallbackDepthTexture(material);
  fallback.compareFunction = LessEqualCompare;
  const atlas = sampled(inputs, () => shadows.texture, fallback);
  const common = {
    pixel: screenCoordinate,
    surface,
    depthMap,
    odd,
    even,
    opaque,
    opaqueSampler: opaque,
    inv: uniform(field.inverse),
    reversed,
  };
  const bed = Fn((builder) => {
    builder.addSamplerNode(opaque);
    builder.addSamplerNode(atlas);
    return refractBed({
      atlas,
      comparison: atlas,
      shadow: uniform(shadows.settings),
      tiles: uniform(shadows.tiles),
      slices: uniform(shadows.slices),
      a: uniform(shadows.matrices[0]!),
      b: uniform(shadows.matrices[1]!),
      c: uniform(shadows.matrices[2]!),
      d: uniform(shadows.matrices[3]!),
      ...common,
      position: point,
      water: world,
      shift,
      jacobian,
      wake: wake.z,
      worldMatrix: cameraWorldMatrix,
      levels: settings.w,
      padding: detail.z,
      basis,
      optics,
      foamParams: uniform(field.foam),
      absorption: uniform(field.absorption),
      scatter: uniform(field.scatter),
      sun: uniform(field.sun),
      radiance: uniform(field.radiance),
    }) as Node<"vec4">;
  })();
  const cosine = incident.dot(normal).abs().clamp();
  const fresnel = float(0.02).add(cosine.oneMinus().pow(5).mul(0.98));
  const ray = incident.reflect(normal);
  const hit = (planar: Node<"float">) =>
    traceWater?.({
      ...common,
      p: point,
      ray,
      facing: cosine,
      roughness: uniform(inputs.environment).z,
      surfaces: sampled(inputs, () => field.surface).setSampler(false),
      proj: cameraProjectionMatrix,
      settings,
      planar,
    }) as Node<"vec4"> | undefined;
  const up = cameraViewMatrix.mul(vec4(basis.mul(vec3(0, 1, 0)), 0)).xyz;
  const distortion = normal.sub(up).xy.mul(optics.x).negate();
  return { point, world, bed, fresnel, hit, ray, distortion };
}
