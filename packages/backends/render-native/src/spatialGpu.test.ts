import { expect, test } from "bun:test";
import { weatherSurfaceRows } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { BlendMode, surfaceHandle, Tonemap, view3D } from "@takten/render";
import { NativeBatchBuffer } from "./batch";
import { SpatialDraws } from "./spatialDraws";
import { NativeSpatialGpu, type SpatialMaterial } from "./spatialGpu";
import { spatialWgsl } from "./spatial.wgsl";
import { dissolve as surface } from "./testing/spatialShaders";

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
      prepareSpatialPost: () => 0,
      prepareSpatial(_host, id, _wgsl, modes) {
        programs.push([id, modes]);
        return 0;
      },
      uploadSpatialMesh: () => 0,
      uploadSpatialIndices: (_host, _id, _source, indices) => (indices.length === 3 ? 0 : -1),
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

test("a rejected camera pass frees the complete partial renderer before retry", () => {
  let live = false;
  let reject = true;
  let releases = 0;
  const gpu = new NativeSpatialGpu(
    {
      lastError: () => 0,
      prepareSpatial() {
        if (live) throw new Error("renderer still live");
        live = true;
        return 0;
      },
      prepareSpatialPost(_host, _id, _source, tables) {
        return reject && tables ? -1 : 0;
      },
      disposeSpatial() {
        live = false;
        releases++;
      },
      uploadSpatialMesh: () => 0,
      destroySpatialMesh: () => {},
      uploadTexture: () => 0,
      destroyTexture: () => {},
    },
    1,
    "auto",
  );
  expect(() => gpu.prepare()).toThrow(/prepare spatial weights/);
  expect(live).toBe(false);
  expect(gpu.textureBytes).toBe(0);
  reject = false;
  gpu.prepare();
  expect(gpu.textureBytes).toBe(160 * 80 * 2 + 64 * 16);
  gpu.dispose();
  gpu.dispose();
  expect(releases).toBe(2);
  expect(gpu.textureBytes).toBe(0);
});

test("indexed views share one vertex allocation even after the source mesh retires", () => {
  const { gpu, batch, released } = device();
  const vertices = new Uint8Array(4 * 52);
  const source = gpu.uploadMesh({ vertices, indices, skinned: true });
  const other = gpu.uploadIndices(source, new Uint32Array([1, 2, 3]));
  expect(gpu.geometryBytes).toBe(vertices.byteLength + 24);
  expect(gpu.uploadedBytes).toBe(gpu.geometryBytes);
  expect(() => gpu.uploadIndices(source, new Uint32Array([0, 1]))).toThrow("upload indices");
  expect(gpu.geometryBytes).toBe(vertices.byteLength + 24);
  gpu.destroyMesh(source);
  expect(() => gpu.uploadIndices(source, indices)).toThrow("unknown mesh");
  expect(gpu.geometryBytes).toBe(vertices.byteLength + 12);
  gpu.beginView(batch, view, { lights: [] }, 0, 0, 320, 180);
  expect(() => gpu.draw(other, pose, {})).toThrow("palette");
  gpu.draw(other, pose, {}, gpu.palette(new Float32Array(12)));
  gpu.endView();
  expect(commands(batch)[1]![1]).toBe(other);
  gpu.destroyMesh(other);
  gpu.destroyMesh(other);
  expect(gpu.geometryBytes).toBe(0);
  expect(released).toEqual([source, other]);
});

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
      toneMapping: "neutral" as const,
      shadows: true,
    },
    sky: { image: 3, yaw: 0, intensity: 2 },
    shadowResolution: 512,
  };
  gpu.beginView(batch, view, lighting, 0, 0, 640, 360, 1, {
    grade: {
      kind: "color",
      enabled: true,
      minQuality: 0,
      order: 30,
      lut: 0,
      lutStrength: 1,
      exposure: 1,
      contrast: 1.25,
      saturation: 0.75,
      tonemap: Tonemap.AgX,
      tint: 0x8040ff,
    },
  });
  const bones = Float32Array.from({ length: 24 }, (_, i) => i + 1);
  const palette = gpu.palette(bones);
  const material = { alphaMode: "mask", alphaCutoff: 0.25 } as const;
  gpu.draw(mesh, pose, material, palette, 8, false, true);
  gpu.draw(mesh, { ...pose, m03: 2 }, material, palette, 8, true);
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
  expect(data.slice(36, 39)).toEqual(new Float32Array([2, 1.5, 0]));
  expect(words[39]).toBe(5);
  expect(data.slice(40, 42)).toEqual(new Float32Array([640, 360]));
  expect(words[42]).toBe(16);
  expect(words[43]).toBe(0xc0000002);
  expect(data.slice(62, 68)).toEqual(new Float32Array([1, 512, 0, 1, 0, 3]));
  expect(data.slice(80, 84)).toEqual(new Float32Array([1, 0, 0, 3]));
  expect(data.slice(96, 100)).toEqual(new Float32Array([3, 1.25, 0.75, 4]));
  expect(data[100]).toBeCloseTo(0.215861, 5);
  expect(data[101]).toBeCloseTo(0.051269, 5);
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

test("surface inputs share one material across instances and stay local to a camera", () => {
  const { gpu, batch } = device();
  const mesh = gpu.uploadMesh(triangle);
  const weather = Float32Array.from({ length: weatherSurfaceRows * 4 }, (_, i) => i - 8);
  gpu.beginView(batch, view, { lights: [], weather }, 0, 0, 320, 180);
  const foliage = batch.reserveFrameData(4, 4) / 4;
  const first = batch.reserveFrameData(8, 4) / 4;
  const material = { foliage, decals: { first, count: 2 } };
  gpu.draw(mesh, pose, material);
  gpu.draw(mesh, pose, material);
  gpu.endView();
  gpu.beginView(batch, view, { lights: [] }, 0, 0, 320, 180);
  gpu.draw(mesh, pose, {});
  gpu.endView();
  const draws = commands(batch).filter(([kind]) => kind === 8);
  expect(draws.map((draw) => draw[3])).toEqual([2, 1]);
  const [firstMaterial, secondMaterial] = draws.map((draw) => draw[4]! / 4);
  const offset = batch.uboWords[firstMaterial! + 46]! * 4;
  const start = batch.uboWords[offset + 2]! * 4;
  expect(batch.uboData.slice(start, start + weather.length)).toEqual(weather);
  expect(batch.uboWords.slice(offset, offset + 2)).toEqual(new Uint32Array([first, 2]));
  expect(batch.uboWords[offset + 3]).toBe(foliage);
  expect(batch.uboWords[secondMaterial! + 46]).toBe(0);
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
    gpu.draw(mesh, pose, material, palette, 0, true, i === 31);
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
  gpu.draw(mesh, pose, material, 0, 0, false, true);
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

test("probe sampling keeps submillimetre offsets for adjacent, skipped and skinned submissions", () => {
  const { gpu, batch } = device();
  const mesh = gpu.uploadMesh(triangle);
  const skinned = gpu.uploadMesh({ vertices: new Uint8Array(3 * 52), indices, skinned: true });
  const camera = { ...view, pose: { ...pose, m03: 256.2 } };
  const probes = { handle: 1, rows: new Float32Array(36) };
  probes.rows[0] = 1;
  gpu.beginView(batch, camera, { lights: [], probes }, 0, 0, 320, 180);
  const draws = new SpatialDraws();
  const white = { color: 0xffffff };
  for (const x of [0.04995, 0.05005]) draws.add(mesh, { ...pose, m03: 256 + x }, white, 1);
  draws.add(mesh, pose, { texture: 7 }, 1);
  draws.add(skinned, { ...pose, m03: 256.05 }, white, 1, new Float32Array(12));
  draws.submit(gpu, new Map(), true, (id) => id !== 7);
  gpu.endView();
  const submitted = commands(batch).filter(([kind]) => kind === 8);
  expect(submitted.map((command) => command[3])).toEqual([2, 1]);
  const samples: number[] = [];
  for (const command of submitted) {
    const material = command[4]! / 4;
    const start = batch.uboWords[material + 44]!;
    const base = batch.uboWords[material + 45]!;
    for (let i = 0; i < command[3]!; i++) {
      const instance = command[2]! + i;
      const x = batch.uboData[(start + instance - base) * 4]!;
      samples.push(Math.fround(x + Math.fround(0.2)));
      const residual = batch.uboWords[material + 47]!;
      const origin = batch.uboData[instance * 16 + 3]!;
      const low = batch.uboData[4 * (residual + instance - base)]!;
      expect(Math.floor(origin / 4) * 4 + 2 + low - 256).toBeCloseTo(samples.at(-1)!, 6);
    }
  }
  expect(samples[0]).toBeCloseTo(0.04995, 6);
  expect(samples[1]).toBeCloseTo(0.05005, 6);
  expect(samples[2]).toBeCloseTo(0.05, 6);
  gpu.dispose();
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
  gpu.draw(b, pose, blue, 0, 8);
  gpu.draw(b, pose, blue, 0, 24, false, true);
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
