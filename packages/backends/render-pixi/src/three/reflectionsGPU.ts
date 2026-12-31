import { NoBlending, type CubeTexture } from "three";
import { NodeMaterial, QuadMesh, type Node, type WebGPURenderer } from "three/webgpu";
import {
  Fn,
  screenCoordinate,
  uniform,
  uniformCubeTexture,
  uniformTexture,
  wgslFn,
} from "three/tsl";
import { ReflectionUniforms, resolveBlend, type ReflectionPipeline } from "./reflections";
import { nearestGPU, reflectionGeometryGPU, traceRayGPU } from "./reflectionTrace";

export function reflectionsGPU(renderer: WebGPURenderer): ReflectionPipeline {
  const surface = `
fn tkMetal(packedFactor: f32) -> f32 {
  return f32(i32(round(packedFactor * 255.0)) & 127) / 127.0;
}
${reflectionGeometryGPU}`;

  const trace = `
fn tkReflection(coord: vec2f, depthMap: texture_depth_2d, surfaces: texture_2d<f32>,
    odd: texture_2d<f32>, even: texture_2d<f32>, opaque: texture_2d<f32>, opaqueSampler: sampler,
    proj: mat4x4f, inv: mat4x4f,
    settings: vec4f, environment: vec4f) -> vec4f {
  let size = textureDimensions(depthMap);
  let pixel = vec2i(coord) * 2;
  let factors = textureLoad(surfaces, pixel, 0);
  let depth = textureLoad(depthMap, pixel, 0);
  let roughness = factors.b;
  let clear = 1.0 - environment.z;
  if (roughness >= settings.x || depth == clear) { return vec4f(0.0); }
  let uv = (vec2f(pixel) + 0.5) / vec2f(size);
  let p = tkView(uv, depth, inv);
  if (-p.z >= settings.y) { return vec4f(0.0); }
  let n = tkDecodeNormal(factors.rg);
  let incident = select(vec3f(0.0, 0.0, -1.0), normalize(p), proj[3][3] == 0.0);
  let facing = -dot(incident, n);
  if (facing <= 0.0) { return vec4f(0.0); }
  let ray = reflect(incident, n);
  return tkTraceRay(uv, depth, p, ray, facing, roughness, depthMap, surfaces, odd, even,
    opaque, opaqueSampler, proj, inv, settings, environment.z);
}
${nearestGPU}
${traceRayGPU}
${surface}`;

  const resolve = `
fn tkResolve(coord: vec2f, depthMap: texture_depth_2d, surfaces: texture_2d<f32>,
    hits: texture_2d<f32>, inv: mat4x4f, settings: vec4f, environment: vec4f,
    sky: texture_cube<f32>, skySampler: sampler, world: mat3x3f, opaque: texture_2d<f32>) -> vec4f {
  let size = vec2i(textureDimensions(depthMap));
  let pixel = vec2i(coord);
  let factors = textureLoad(surfaces, pixel, 0);
  let depth = textureLoad(depthMap, pixel, 0);
  let clear = 1.0 - environment.z;
  if (factors.b >= settings.x || depth == clear) { return vec4f(0.0); }
  let p = tkView(coord / vec2f(size), depth, inv);
  if (-p.z >= settings.y) { return vec4f(0.0); }
  let n = tkDecodeNormal(factors.rg);
  let samplePos = vec2f(pixel) * 0.5;
  let nearest = vec2i(floor(samplePos + 0.5));
  let blur = smoothstep(0.06, 0.25, factors.b);
  var sum = vec4f(0.0);
  var weights = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let tap = nearest + vec2i(x, y);
      let offset = vec2f(tap) - samplePos;
      let linear = max(1.0 - abs(offset), vec2f(0.0));
      let tent = max(1.0 - dot(offset, offset) / 2.25, 0.0);
      let weight = mix(linear.x * linear.y, tent, blur);
      if (weight == 0.0) { continue; }
      let cell = clamp(tap, vec2i(0), (size - 1) / 2);
      let source = cell * 2;
      let raw = textureLoad(depthMap, source, 0);
      if (raw == clear) { continue; }
      let other = textureLoad(surfaces, source, 0);
      let point = tkView((vec2f(source) + 0.5) / vec2f(size), raw, inv);
      let gap = abs(dot(n, point - p));
      let material = abs(factors.b - other.b) + abs(tkMetal(factors.a) - tkMetal(other.a));
      let w = weight
        * smoothstep(0.85, 1.0, dot(n, tkDecodeNormal(other.rg)))
        * (1.0 - smoothstep(0.0, settings.z, gap))
        * (1.0 - smoothstep(0.05, 0.35, material));
      sum += textureLoad(hits, cell, 0) * w;
      weights += w;
    }
  }
  if (sum.a <= 0.0) { return vec4f(0.0); }
  let hit = sum / max(weights, 0.001);
  let incident = select(vec3f(0.0, 0.0, -1.0), normalize(p), environment.w == 0.0);
  let facing = clamp(-dot(incident, n), 0.0, 1.0);
  let roughness = factors.b;
  let metal = tkMetal(factors.a);
  let base = textureLoad(opaque, pixel, 0).rgb;
  var conductor = vec3f(0.9);
  var ibl = vec3f(0.0);
  if (environment.x > 0.0) {
    let lod = roughness * (2.0 - roughness) * environment.y;
    let dir = normalize(mix(reflect(incident, n), n, pow(roughness, 4.0)));
    ibl = textureSampleLevel(sky, skySampler, world * dir, lod).rgb * environment.x;
    conductor = min(conductor, base / max(ibl, vec3f(0.04)));
  }
  let f0 = mix(vec3f(0.04), conductor, metal);
  let f90 = max(f0, vec3f(1.0 - roughness));
  let fresnel = mix(f0, f90, pow(1.0 - facing, 5.0)) * (1.0 - roughness * roughness);
  let specular = min(ibl * fresnel, base * mix(fresnel, vec3f(1.0), metal));
  let gloss = 1.0 - smoothstep(0.4, 1.0, roughness / settings.x);
  let correction = (hit.rgb * fresnel - specular * hit.a) * gloss;
  return vec4f(correction, 0.0);
}
${surface}`;

  const uniforms = new ReflectionUniforms();
  const pass = (name: string, fragment: Node) => {
    const material = new NodeMaterial();
    material.name = name;
    material.depthWrite = material.depthTest = false;
    material.blending = NoBlending;
    material.fragmentNode = fragment;
    return material;
  };
  const depthMap = uniformTexture();
  const surfaces = uniformTexture();
  const odd = uniformTexture();
  const even = uniformTexture();
  const hits = uniformTexture();
  const opaque = uniformTexture();
  const sky = uniformCubeTexture();
  const empty = sky.value;
  const common = {
    coord: screenCoordinate,
    depthMap,
    surfaces,
    inv: uniform(uniforms.inverse),
    settings: uniform(uniforms.trace),
    environment: uniform(uniforms.environment),
  };
  const marchRay = wgslFn<Record<string, Node>>(trace);
  const march = pass(
    "SSRTrace",
    Fn((builder) => {
      builder.addSamplerNode(opaque);
      return marchRay({
        ...common,
        odd,
        even,
        opaque,
        opaqueSampler: opaque,
        proj: uniform(uniforms.project),
      }) as Node<"vec4">;
    })(),
  );
  const filter = wgslFn<Record<string, Node>>(resolve);
  const add = Object.assign(
    pass(
      "SSRResolve",
      Fn((builder) => {
        builder.addSamplerNode(sky);
        return filter({
          ...common,
          hits,
          opaque,
          sky,
          skySampler: sky,
          world: uniform(uniforms.world),
        }) as Node<"vec4">;
      })(),
    ),
    resolveBlend,
  );
  const quad = new QuadMesh(march);
  return {
    uniforms,
    trace(target, depth, surface, color) {
      depthMap.value = surface.depthTexture!;
      surfaces.value = surface.texture;
      odd.value = depth.levels[0]!.target.texture;
      even.value = depth.levels[1]?.target.texture ?? odd.value;
      opaque.value = color;
      renderer.setRenderTarget(target);
      quad.material = march;
      quad.render(renderer);
    },
    resolve(target, surface, trace, color, map) {
      opaque.value = color;
      sky.value = (map as CubeTexture | null) ?? empty;
      depthMap.value = surface.depthTexture!;
      surfaces.value = surface.texture;
      hits.value = trace;
      const { autoClear } = renderer;
      try {
        renderer.autoClear = false;
        renderer.setRenderTarget(target);
        quad.material = add;
        quad.render(renderer);
      } finally {
        renderer.autoClear = autoClear;
      }
    },
    dispose() {
      for (const material of [march, add]) material.dispose();
    },
  };
}
