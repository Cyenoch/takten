import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import { BlendMode, surfaceHandle, Tonemap, view3D, type SurfaceProgram } from "@takten/render";
import { NativeBatchBuffer } from "./batch";
import { NativeSpatialGpu, type SpatialMaterial } from "./spatialGpu";
import { spatialWgsl } from "./spatial.wgsl";

const pose = affine3D.identity();
const view = view3D({
  pose,
  projection: { kind: "orthographic", height: 6, near: 1, far: 17 },
  viewport: { x: 0, y: 0, width: 320, height: 180 },
  clearColor: 0,
});
const sun = { kind: "directional", color: 0xff0000, intensity: 3, castShadow: true, pose } as const;
const indices = new Uint32Array([0, 1, 2]);
const triangle = { vertices: new Uint8Array(3 * 36), indices };

function device() {
  const programs: number[][] = [];
  const textures: number[][] = [];
  const released: number[] = [];
  const gpu = new NativeSpatialGpu(
    {
      lastError: () => 0,
      prepareSpatial(_host, id, _wgsl, modes) {
        programs.push([id, modes]);
        return 0;
      },
      uploadSpatialMesh: () => 0,
      destroySpatialMesh: (_host, id) => released.push(id),
      uploadTexture(_host, id, data, width, height, linear, source) {
        if (source?.kind !== "model") throw new Error("Expected a packed model texture");
        textures.push([id, data.byteLength, width, height, Number(linear), source.mipLevels]);
        return 0;
      },
      destroyTexture: (_host, id) => released.push(id),
      disposeSpatial: () => released.push(0),
    },
    1,
  );
  gpu.prepare();
  const batch = new NativeBatchBuffer(1, 1);
  return { gpu, batch, programs, textures, released };
}

// Decode the host ABI independently. Byte offsets address uniform blocks,
// row offsets address storage data, and first_instance counts 64-byte records.
function commands(batch: NativeBatchBuffer) {
  return Array.from({ length: batch.commandCount }, (_, i) =>
    Array.from(batch.commandsU32.subarray(i * 6, i * 6 + 6)),
  );
}

test("camera grades follow the light rows and flags stay local to the view", () => {
  const { gpu, batch } = device();
  const mesh = gpu.uploadMesh({ vertices: new Uint8Array(3 * 52), indices, skinned: true });
  const lighting = {
    lights: [{ ...sun, kind: "ambient" as const, color: 0x00ff00 }, sun],
    environment: {
      image: 5,
      intensity: 2,
      exposure: 1.5,
      toneMapping: "aces" as const,
      shadows: true,
    },
    sky: { image: 3, yaw: 0, intensity: 2 },
    grade: { exposure: 1, contrast: 1.25, saturation: 0.75, tonemap: Tonemap.AgX, tint: 0x8040ff },
    shadowResolution: 512,
  };
  gpu.beginView(batch, view, lighting, 0, 0, 640, 360);
  const bones = Float32Array.from({ length: 24 }, (_, i) => i + 1);
  const palette = gpu.palette(bones);
  const material = { alphaMode: "mask", alphaCutoff: 0.25 } as const;
  gpu.draw(mesh, pose, material, palette, true, false, false, true);
  gpu.draw(mesh, { ...pose, m03: 2 }, material, palette, true, true);
  gpu.endView();
  gpu.beginView(batch, view, { lights: [] }, 640, 0, 640, 360);
  gpu.draw(mesh, pose, material, palette);
  gpu.endView();

  expect(commands(batch)).toEqual([
    [7, 0, 0, 0, 640, 360],
    [8, mesh, 11, 2, 512, 8],
    [9, 0, 0, 0, 0, 0],
    [7, 1024, 640, 0, 640, 360],
    [8, mesh, 23, 1, 1280, 0],
    [9, 0, 0, 0, 0, 0],
  ]);
  const { uboData: data, uboWords: words } = batch;
  expect(data.slice(16, 20)).toEqual(new Float32Array([16 / 3, 3, 1, 17]));
  expect(words[35]).toBe(3);
  expect(data.slice(36, 39)).toEqual(new Float32Array([2, 1.5, 1]));
  expect(words[39]).toBe(5);
  expect(data.slice(40, 42)).toEqual(new Float32Array([640, 360]));
  expect(words[42]).toBe(16);
  expect(words[43]).toBe(0xc0000002);
  expect(data.slice(62, 68)).toEqual(new Float32Array([1, 512, 0, 1, 0, 3]));
  expect(data.slice(80, 84)).toEqual(new Float32Array([1, 0, 0, 3]));
  expect(data.slice(96, 100)).toEqual(new Float32Array([2, 1.25, 0.75, 4]));
  expect(data[100]).toBeCloseTo(0.21952, 5);
  expect(data[101]).toBeCloseTo(0.047776, 5);
  expect(data[102]).toBe(1);
  expect(data.slice(104, 128)).toEqual(bones);
  expect(data[135]).toBe(0.25);
  expect(data.slice(188, 192)).toEqual(new Float32Array([32, 26, 1, 2]));
  expect(data[195]).toBe(2);
  expect(data.slice(204, 208)).toEqual(new Float32Array([32, 26, 1, 1]));
  expect(words[256 + 43]).toBe(0);
  expect(data[256 + 63]).toBe(0);
  expect(data.slice(380, 384)).toEqual(new Float32Array([80, 26, 1, 1]));
});

test("a skinned crowd keeps its per-instance palettes and edge flags across frame growth", () => {
  const { gpu, batch } = device();
  const mesh = gpu.uploadMesh({ vertices: new Uint8Array(3 * 52), indices, skinned: true });
  gpu.beginView(batch, view, { lights: [] }, 0, 0, 320, 180);
  const bones = new Float32Array(64 * 12);
  const palettes = Array.from({ length: 32 }, (_, i) => {
    bones[3] = i + 1;
    return gpu.palette(bones);
  });
  const material = { color: 0xffffff };
  for (const [i, palette] of palettes.entries()) {
    gpu.draw(mesh, pose, material, palette, false, true, false, i === 31);
  }
  gpu.endView();

  expect(batch.commandCount).toBe(3);
  const draw = commands(batch)[1]!;
  const first = draw[2]!;
  expect(draw[3]).toBe(32);
  expect(batch.uboWords[43]).toBe(0x80000000);
  const data = batch.uboData;
  for (let i = 0; i < 32; i++) {
    const instance = (first + i) * 16;
    const palette = data[instance + 13]!;
    expect(data[palette * 4 + 3]).toBe(i + 1);
    expect(data[instance + 15]).toBe(i === 31 ? 3 : 1);
  }
});

const surface: SurfaceProgram = {
  name: "dissolve",
  sourceFile: "dissolve.shader.wgsl",
  sourceHash: "1",
  lighting: "unlit",
  reads: ["map", "detail", "layers", "opaqueColor", "depth"],
  spatial: {
    stage: "opaque",
    uv: true,
    normal: false,
    color: true,
    depth: true,
    map: true,
    detail: true,
    layers: true,
  },
  uniforms: { radius: "float", tint: "vec3" },
  fragment: "",
  wgsl: `fn taktenSurface(uv: vec2f, local: vec3f, basis: mat3x3f, normal: vec3f,
    direction: vec3f, pixel: vec2f, frame: vec2f, time: f32, gap: f32,
    scene: texture_2d<f32>, sceneFilter: sampler, base: texture_2d<f32>, baseFilter: sampler,
    detail: texture_2d<f32>, detailFilter: sampler, layers: texture_2d_array<f32>, layerFilter: sampler,
    radius: f32, tint: vec3f) -> vec4f {
    let mask = textureSample(detail, detailFilter, uv).r * textureSample(layers, layerFilter, uv, 0).r;
    return mix(textureSample(scene, sceneFilter, pixel), textureSample(base, baseFilter, uv) * vec4f(tint, 1),
      smoothstep(0, radius, gap) * mask);
  }`,
};

test("surface preparation respects declared modes and packs managed texture and uniform rows", () => {
  const { gpu, batch, programs } = device();
  expect(() => gpu.prepare([{ shader: surface, modes: [] }])).toThrow("invalid surface modes");
  expect(() => gpu.prepare([{ shader: surface, modes: ["opaque"] }])).toThrow(
    "invalid surface modes",
  );
  gpu.prepare([{ shader: surface, modes: ["normal", "add"] }]);
  const sameProgram = { ...surface };
  gpu.prepare([surface, sameProgram]);
  expect(() => gpu.prepare([{ shader: sameProgram, modes: ["multiply"] }])).toThrow(
    "declare all modes",
  );
  const handle = surfaceHandle(surface);
  expect(programs).toEqual([
    [0, 127],
    [handle, 6],
  ]);

  const mesh = gpu.uploadMesh(triangle);
  gpu.beginView(batch, view, { lights: [] }, 0, 0, 320, 180);
  const material: SpatialMaterial = {
    program: {
      shader: sameProgram,
      time: 12,
      map: 7,
      detail: 9,
      layers: 11,
      uniforms: { radius: 5, tint: [1, 0.25, 0.5] },
    },
    alphaMode: "blend",
    blend: BlendMode.Add,
  };
  expect(() => gpu.draw(mesh, pose, { ...material, blend: BlendMode.Screen })).toThrow(
    "missing pipeline",
  );
  gpu.draw(mesh, pose, material, 0, false, false, false, true);
  gpu.endView();
  expect(commands(batch)[1]).toEqual([8, mesh, 8, 1, 256, 98]);
  expect(batch.uboWords[43]).toBe(0);
  expect(batch.uboWords.slice(96, 105)).toEqual(
    new Uint32Array([7, 0, 0, 0, 0, 9, 11, 0x600000, handle]),
  );
  expect(batch.uboData[86]).toBe(12);
  expect(batch.uboData[112]).toBe(5);
  expect(batch.uboData.slice(116, 119)).toEqual(new Float32Array([1, 0.25, 0.5]));
  expect(batch.uboData[143]).toBe(0);
});

test("surface generation identifies invalid program input before contacting a GPU", () => {
  expect(() => spatialWgsl({ ...surface, wgsl: undefined })).toThrow(
    "dissolve.shader.wgsl: missing WGSL",
  );
  expect(() =>
    spatialWgsl({ ...surface, uniforms: { weights: { type: "vec4[]", length: 3 } } }),
  ).toThrow("array uniform weights");
});

test("streamed geometry has a vertex-aligned origin and a view-local index range", () => {
  const { gpu, batch } = device();
  const vertices = Uint8Array.from({ length: 108 }, (_, i) => i);
  const stream = () => gpu.dynamic(vertices, indices);
  expect(stream).toThrow("outside a spatial view");
  gpu.beginView(batch, view, { lights: [] }, 0, 0, 320, 180);
  expect(() => gpu.dynamic(vertices.subarray(1), indices)).toThrow("36-byte vertices");
  expect(() => gpu.dynamic(vertices, indices.subarray(1))).toThrow("indexed triangles");
  const mesh = stream();
  gpu.draw(mesh, pose, { alphaMode: "blend", softDepthRange: 1.25 });
  gpu.endView();
  expect(mesh).toBe(0x80000000 + 99);
  expect(batch.uboBytes.slice(288, 396)).toEqual(vertices);
  expect(batch.uboWords.slice(99, 104)).toEqual(new Uint32Array([8, 3, 0, 1, 2]));
  expect(commands(batch)[1]).toEqual([8, mesh, 11, 1, 512, 65]);
  expect(batch.uboData[128 + 41]).toBe(1.25);
  gpu.beginView(batch, view, { lights: [] }, 0, 0, 320, 180);
  expect(() => gpu.draw(mesh, pose, {})).toThrow("unknown mesh");
  gpu.endView();
});

test("only contiguous instances sharing geometry, material and render passes coalesce", () => {
  const { gpu, batch } = device();
  const a = gpu.uploadMesh(triangle);
  const b = gpu.uploadMesh(triangle);
  const red = { color: 0xff0000 };
  const blue = { color: 0x0000ff };
  gpu.beginView(batch, view, { lights: [sun] }, 0, 0, 320, 180);
  gpu.draw(a, pose, red);
  gpu.draw(a, pose, red);
  gpu.palette(new Float32Array(12));
  gpu.draw(a, pose, red);
  gpu.draw(b, pose, red);
  gpu.draw(b, pose, blue);
  gpu.draw(b, pose, blue, 0, true);
  gpu.draw(b, pose, blue, 0, true, false, true, true);
  gpu.endView();
  expect(commands(batch).slice(1, -1)).toEqual([
    [8, a, 11, 2, 512, 0],
    [8, a, 14, 1, 512, 0],
    [8, b, 15, 1, 512, 0],
    [8, b, 19, 1, 1024, 0],
    [8, b, 20, 1, 1024, 8],
    [8, b, 21, 1, 1024, 24],
  ]);
  expect(batch.uboWords[43]).toBe(1);
  expect(batch.drawCalls).toBe(9);
  expect(batch.spatialIndices).toBe(30);
});

test("model mip sampling, associated sprite pages and borrowed texture handles stay distinct", () => {
  const { gpu, batch, textures } = device();
  const mesh = gpu.uploadMesh(triangle);
  const model = gpu.uploadTexture(new Uint8Array(12), 2, 1, {
    linear: false,
    mipLevels: 2,
    wrapU: "repeat",
    wrapV: "mirror",
  });
  expect(textures).toEqual([[0x80000000, 12, 2, 1, 0, 2]]);
  gpu.beginView(batch, view, { lights: [] }, 0, 0, 320, 180);
  gpu.draw(mesh, pose, {
    kind: "basic",
    texture: 27,
    texturePremultiplied: true,
    normalMap: model,
    normalScale: 2,
    normalScaleY: -2,
    emissiveMap: 28,
    metallicRoughnessMap: 29,
    occlusionMap: model,
    wrapU: "mirror",
    wrapV: "repeat",
    cutaway: {
      x: 25,
      y: 19,
      depth: 10,
      radius: 3,
      feather: 0.25,
      amount: 1,
      clip: true,
      shadow: false,
    },
  });
  gpu.endView();
  const data = batch.uboData;
  expect(data[64 + 16]).toBe(2);
  expect(data[64 + 21]).toBe(17);
  expect(data[64 + 23]).toBe(-2);
  expect(data.slice(88, 96)).toEqual(new Float32Array([25, 19, 10, 3, 0.25, 1, 1, 0]));
  // Low to high: shared wrap 6, model wrap 9, shared 6 + 6, model 9, raw associated page.
  expect(batch.uboWords.slice(96, 104)).toEqual(
    new Uint32Array([27, model, 28, 29, model, 0, 0, 0x196696]),
  );
});

test("explicit release and scope disposal release each owned resource once", () => {
  const { gpu, batch, released } = device();
  const mesh = gpu.uploadMesh(triangle);
  const skinned = gpu.uploadMesh({ ...triangle, vertices: new Uint8Array(3 * 52), skinned: true });
  const first = gpu.uploadTexture(new Uint8Array(4), 1, 1);
  const other = gpu.uploadTexture(new Uint8Array(4), 1, 1);
  gpu.destroyTexture(27);
  gpu.destroyTexture(first);
  gpu.destroyTexture(first);
  gpu.destroyMesh(mesh);
  gpu.destroyMesh(mesh);
  gpu.beginView(batch, view, { lights: [] }, 0, 0, 320, 180);
  expect(() => gpu.draw(mesh, pose, {})).toThrow("unknown mesh");
  expect(() => gpu.draw(skinned, pose, {})).toThrow("missing palette");
  gpu.dispose();
  gpu.dispose();
  expect(released).toEqual([first, mesh, other, 0]);
  expect(() => gpu.uploadMesh(triangle)).toThrow("prepare spatial pipelines");
  gpu.prepare();
  batch.reset();
  gpu.beginView(batch, view, { lights: [] }, 0, 0, 320, 180);
  expect(() => gpu.draw(skinned, pose, {})).toThrow("unknown mesh");
  gpu.endView();
  gpu.dispose();
});
