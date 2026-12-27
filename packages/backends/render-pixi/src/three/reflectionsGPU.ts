import { FloatType, NoBlending, type CubeTexture } from "three";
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

function reducer(depth: boolean) {
  return wgslFn<Record<string, Node>>(`
fn tkReduce(pixel: vec2f, image: ${depth ? "texture_depth_2d" : "texture_2d<f32>"}, lod: i32,
            reversed: f32) -> vec4f {
  let size = vec2i(textureDimensions(image, lod));
  let base = vec2i(pixel) * 2;
  let span = min(size, vec2i(2) + (size & vec2i(1)));
  var nearest = 1.0 - reversed;
  for (var y = 0; y < span.y; y++) {
    for (var x = 0; x < span.x; x++) {
      let d = textureLoad(image, base + vec2i(x, y), lod)${depth ? "" : ".r"};
      nearest = select(min(nearest, d), max(nearest, d), reversed > 0.0);
    }
  }
  return vec4f(nearest, 0.0, 0.0, 1.0);
}`);
}

export function reflectionsGPU(renderer: WebGPURenderer): ReflectionPipeline {
  const surface = `
fn tkMetal(packedFactor: f32) -> f32 {
  return f32(i32(round(packedFactor * 255.0)) & 127) / 127.0;
}
fn tkNormal(rg: vec2f) -> vec3f {
  let f = rg * 2.0 - 1.0;
  let z = 1.0 - abs(f.x) - abs(f.y);
  let xy = f - select(vec2f(-1.0), vec2f(1.0), f >= vec2f(0.0)) * max(-z, 0.0);
  return normalize(vec3f(xy, z));
}
fn tkView(uv: vec2f, raw: f32, inv: mat4x4f) -> vec3f {
  let p = inv * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, raw, 1.0);
  return p.xyz / p.w;
}`;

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
  let n = tkNormal(factors.rg);
  let incident = select(vec3f(0.0, 0.0, -1.0), normalize(p), proj[3][3] == 0.0);
  let facing = -dot(incident, n);
  if (facing <= 0.0) { return vec4f(0.0); }
  let ray = reflect(incident, n);
  var extent = settings.y;
  if (ray.z > 0.0) {
    let nearZ = tkView(vec2f(0.5), environment.z, inv).z;
    extent = min(extent, (nearZ - p.z) / ray.z);
  }
  let clip = proj * vec4f(p + extent * ray, 1.0);
  let ndc = clip.xyz / clip.w;
  let end = vec3f(ndc.xy * vec2f(0.5, -0.5) + 0.5, ndc.z);
  let start = vec3f(uv, depth);
  let delta = end - start;
  let span = abs(delta.xy * vec2f(size));
  let lengthPx = max(span.x, span.y);
  if (lengthPx < 1.5) { return vec4f(0.0); }
  var t = 1.5 / lengthPx;
  var level = 0;
  var parentExit = 0.0;
  for (var iteration = 0; iteration < 32; iteration++) {
    let q = start + delta * t;
    if (t >= 1.0 || any(q < vec3f(0.0)) || any(q >= vec3f(1.0))) { break; }
    let count = max(size >> vec2u(u32(level)), vec2u(1));
    let cell = vec2i(q.xy * vec2f(count));
    let boundary = (vec2f(cell) + step(vec2f(0.0), delta.xy)) / vec2f(count);
    let exitT = select(vec2f(1.0), abs(boundary - uv) / max(abs(delta.xy), vec2f(1e-12)),
        abs(delta.xy) > vec2f(1e-12));
    let next = clamp(min(exitT.x, exitT.y), t, 1.0);
    var nearest: f32;
    if (level == 0) {
      nearest = textureLoad(depthMap, cell, 0);
    } else if ((level & 1) != 0) {
      nearest = textureLoad(odd, cell, level - 1).r;
    } else {
      nearest = textureLoad(even, cell, level - 2).r;
    }
    let farEnd = depth + delta.z * next;
    let inFront = select((q.z < nearest), (q.z > nearest), environment.z > 0.0);
    if (inFront && select((farEnd < nearest), (farEnd > nearest), environment.z > 0.0)) {
      // Stay at the finer level until the ray leaves the cell that forced refinement.
      if (next >= parentExit) { level = min(level + 1, i32(settings.w)); }
    } else if (level > 0) {
      if (inFront && abs(delta.z) > 1e-10) { t = clamp((nearest - depth) / delta.z, t, next); }
      parentExit = next;
      level--;
      continue;
    } else if (nearest != clear) {
      var at = t;
      if (abs(delta.z) > 1e-10) { at = clamp((nearest - depth) / delta.z, t, next); }
      let hit = start + delta * at;
      let point = tkView(hit.xy, nearest, inv);
      let gap = abs(point.z - tkView(hit.xy, hit.z, inv).z);
      let alignment = -dot(ray, tkNormal(textureLoad(surfaces, cell, 0).rg));
      if (gap <= settings.z && alignment > 0.0) {
        let border = min(min(hit.xy, 1.0 - hit.xy), min(uv, 1.0 - uv));
        let confidence = smoothstep(0.0, 0.08, min(border.x, border.y))
          * smoothstep(0.02, 0.16, min(facing, alignment))
          * (1.0 - smoothstep(0.75, 1.0, max(-p.z, distance(point, p)) / settings.y))
          * (1.0 - smoothstep(0.5, 1.0, gap / settings.z));
        let footprint = max(1.0, at * lengthPx * roughness * roughness);
        let lod = min(log2(footprint), roughness * settings.w);
        let incoming = textureSampleLevel(opaque, opaqueSampler, hit.xy, lod).rgb;
        return vec4f(incoming * confidence, confidence);
      }
    }
    t = next + 0.005 / lengthPx;
  }
  return vec4f(0.0);
}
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
  let n = tkNormal(factors.rg);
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
        * smoothstep(0.85, 1.0, dot(n, tkNormal(other.rg)))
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
  const image = uniformTexture();
  const odd = uniformTexture();
  const even = uniformTexture();
  const hits = uniformTexture();
  const opaque = uniformTexture();
  const sky = uniformCubeTexture();
  const empty = sky.value;
  const lod = uniform(0, "int");
  const reversed = uniform(0);
  const common = {
    coord: screenCoordinate,
    depthMap,
    surfaces,
    inv: uniform(uniforms.inverse),
    settings: uniform(uniforms.trace),
    environment: uniform(uniforms.environment),
  };
  const first = pass(
    "HiZDepth",
    reducer(true)({ pixel: screenCoordinate, image: depthMap, lod, reversed }),
  );
  const rest = pass("HiZ", reducer(false)({ pixel: screenCoordinate, image, lod, reversed }));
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
  const quad = new QuadMesh(first);
  return {
    type: FloatType,
    uniforms,
    reduce(source, sourceLevel, target, level, reverse) {
      lod.value = sourceLevel;
      reversed.value = Number(reverse);
      if ("isDepthTexture" in source) {
        depthMap.value = source;
        quad.material = first;
      } else {
        image.value = source;
        quad.material = rest;
      }
      renderer.setRenderTarget(target, 0, level);
      quad.render(renderer);
    },
    trace(targets, surface, color) {
      depthMap.value = surface.depthTexture!;
      surfaces.value = surface.texture;
      odd.value = targets.depth.levels[0]!.target.texture;
      even.value = targets.depth.levels[1]?.target.texture ?? odd.value;
      opaque.value = color;
      renderer.setRenderTarget(targets.trace);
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
      for (const material of [first, rest, march, add]) material.dispose();
    },
  };
}
