import { expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { NodeIO, type GLTF } from "@gltf-transform/core";
import { ALL_EXTENSIONS, type InstancedMesh } from "@gltf-transform/extensions";
import { inflateSync } from "node:zlib";
import { readAstc, readModelDescriptor3D, validateModelSelection3D } from "@takten/assets";
import { inspectMediaArtifacts } from "@takten/build";
import { sha256Hex } from "@takten/tools-host";
import { Effect } from "effect";
import sharp from "sharp";

import { compileModel } from "../src/models/compile";
import { testProjects } from "./project";

const project = testProjects();
const plugin = { use: "@takten/media/models" };
const path = "models/props.glb";
const source = "assets/" + path;
const instance = "EXT_mesh_gpu_instancing";
const pixel = sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } });
const png = await pixel.png().toBuffer();
const jpg = await pixel.jpeg().toBuffer();

function fixture(change?: (json: GLTF.IGLTF, data: Buffer[]) => void) {
  // Assemble the test input directly so malformed indices and counts survive until import.
  const data = [
    [0, 0, 0, 1, 0, 0, 0, 1, 0],
    [0, 0, 0, 2, 0, 0, 4, 0, 0],
    [1, 1, 1, 2, 2, 2, 3, 3, 3],
    [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
    [0, 0, 1, 0, 0, 1],
    [0, 1],
    [0, 0, 0, 0, 0, 0, 0, 1, 0],
  ].map((values) => Buffer.from(new Float32Array(values).buffer));
  data.push(
    png,
    jpg,
    Buffer.alloc(12),
    Buffer.from(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]).buffer),
  );
  const binary: Buffer[] = [];
  let size = 0;
  const bufferViews = data.map((bytes) => {
    const byteOffset = size;
    const padding = Buffer.alloc((4 - (bytes.length % 4)) % 4);
    binary.push(bytes, padding);
    size += bytes.length + padding.length;
    return { buffer: 0, byteOffset, byteLength: bytes.length };
  });
  const attributes = { POSITION: 0, TEXCOORD_0: 4, TEXCOORD_1: 4 };
  const json: GLTF.IGLTF = {
    asset: { version: "2.0" },
    scene: 1,
    scenes: [{ name: "Other", nodes: [2] }, { nodes: [0, 1] }],
    buffers: [{ byteLength: size }],
    bufferViews,
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        type: "VEC3",
        count: 3,
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5126, type: "VEC3", count: 3 },
      { bufferView: 2, componentType: 5126, type: "VEC3", count: 3 },
      { bufferView: 3, componentType: 5126, type: "VEC4", count: 3 },
      { bufferView: 4, componentType: 5126, type: "VEC2", count: 3 },
      { bufferView: 5, componentType: 5126, type: "SCALAR", count: 2, min: [0], max: [1] },
      {
        bufferView: 6,
        componentType: 5126,
        type: "VEC3",
        count: 3,
        min: [0, 0, 0],
        max: [0, 1, 0],
      },
      { bufferView: 5, componentType: 5126, type: "SCALAR", count: 2 },
    ],
    extensionsUsed: [
      instance,
      "KHR_materials_unlit",
      "KHR_materials_clearcoat",
      "KHR_materials_emissive_strength",
      "KHR_texture_transform",
    ],
    extensionsRequired: [instance],
    nodes: [
      {
        name: "Prop",
        mesh: 0,
        extensions: { [instance]: { attributes: { TRANSLATION: 1, SCALE: 2, ROTATION: 3 } } },
      },
      { name: "Prop", mesh: 1 },
      { name: "Other" },
    ],
    meshes: [
      { primitives: [{ attributes, material: 0 }] },
      { primitives: [{ attributes, material: 1, targets: [{ POSITION: 6 }] }] },
    ],
    images: [
      { bufferView: 7, mimeType: "image/png" },
      { bufferView: 8, mimeType: "image/jpeg" },
    ],
    samplers: [{ wrapS: 33071 }],
    textures: [{ source: 0 }, { source: 0, sampler: 0 }, { source: 1 }],
    materials: [
      {
        name: "Paint",
        alphaMode: "MASK",
        extensions: { KHR_materials_unlit: {} },
        pbrMetallicRoughness: {
          baseColorTexture: {
            index: 0,
            extensions: { KHR_texture_transform: { offset: [0.2, 0.4] } },
          },
        },
      },
      {
        emissiveFactor: [1, 1, 1],
        emissiveTexture: { index: 2 },
        extensions: {
          KHR_materials_clearcoat: { clearcoatFactor: 0.8 },
          KHR_materials_emissive_strength: { emissiveStrength: 5 },
        },
        pbrMetallicRoughness: {
          metallicRoughnessTexture: {
            index: 0,
            texCoord: 1,
            extensions: { KHR_texture_transform: { scale: [0.3, 0.5] } },
          },
        },
        occlusionTexture: { index: 1 },
      },
    ],
    animations: [
      {
        samplers: [{ input: 5, output: 7 }],
        channels: [{ sampler: 0, target: { node: 1, path: "weights" } }],
      },
    ],
  };
  change?.(json, data);
  const text = Buffer.from(JSON.stringify(json));
  const header = (...values: number[]) => Buffer.from(new Uint32Array(values).buffer);
  const chunk = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 32)]);
  return Buffer.concat([
    header(0x46546c67, 2, 28 + chunk.length + size, chunk.length, 0x4e4f534a),
    chunk,
    header(size, 0x004e4942),
    ...binary,
  ]);
}

function skin(json: GLTF.IGLTF) {
  json.nodes!.push({ name: "Joint", children: [4] }, { name: "Joint" });
  json.scenes![1]!.nodes.push(3);
  json.skins = [{ skeleton: 3, joints: [3, 4] }];
  json.nodes![1]!.skin = 0;
  json.accessors!.push(
    { bufferView: 9, componentType: 5121, type: "VEC4", count: 3 },
    { bufferView: 10, componentType: 5126, type: "VEC4", count: 3 },
    { bufferView: 1, componentType: 5126, type: "VEC3", count: 2 },
  );
  const primitive = json.meshes![1]!.primitives[0]!;
  primitive.attributes = { ...primitive.attributes, JOINTS_0: 8, WEIGHTS_0: 9 };
  json.animations = [
    {
      name: "Move",
      samplers: [{ input: 5, output: 10 }],
      channels: [{ sampler: 0, target: { node: 4, path: "translation" } }],
    },
  ];
}

test("both scenes can target the same second joint and public aliases avoid authored names", async () => {
  const bytes = fixture((json) => {
    skin(json);
    json.scenes![0]!.name = "scene_1";
    json.scenes![0]!.nodes.push(1, 3);
  });
  const { assets, project: opened } = await project("joints", plugin, { [source]: bytes });
  const model = readModelDescriptor3D(path, await (await assets.read(opened, path))!.json());
  expect(model.scenes).toEqual(["scene_1", "scene_1_"]);
  expect(model.defaultScene).toBe("scene_1_");
  expect(model.nodeNames.slice(3)).toEqual(["Joint", "Joint"]);
  const json = model.gltf as unknown as GLTF.IGLTF;
  expect(json.nodes![3]!.name).not.toBe(json.nodes![4]!.name);
  expect(json.animations![0]!.channels[0]!.target.node).toBe(json.skins![0]!.joints[1]);
  validateModelSelection3D(path, model, { clip: "Move" });
  validateModelSelection3D(path, model, { scene: "scene_1", clip: "Move" });
});

function roots(json: GLTF.IGLTF, data: Buffer[]) {
  const plant = json.meshes![0]!.primitives[0]!;
  const heights = json.accessors!.length;
  json.accessors!.push({ bufferView: 9, componentType: 5126, type: "SCALAR", count: 3 });
  plant.attributes = { ...plant.attributes, _TAKTEN_FOLIAGE: heights };
  data[9]!.writeFloatLE(0.75, 8);
}

test("dev imports a complete generation with rigid props and an animated neighbor", async () => {
  const {
    assets,
    project: opened,
    root,
  } = await project("props", plugin, { [source]: fixture(roots) });
  expect(assets.kinds(opened).get("model3d")).toEqual([path]);
  const blob = await assets.read(opened, path);
  const model = readModelDescriptor3D(path, await blob!.json());
  expect(model.scenes).toEqual(["Other", "scene_1"]);
  expect(model.defaultScene).toBe("scene_1");
  expect(model.materials).toEqual(["Paint", "material_1"]);
  expect(model.clips).toEqual([{ name: "clip_0", duration: 1 }]);
  expect(model.bounds).toBeNull();
  validateModelSelection3D(path, model, { clip: "clip_0", material: "material_1", blend: true });
  expect(() => validateModelSelection3D(path, model, { clip: "clip_0", scene: "Other" })).toThrow(
    "outside scene",
  );
  expect(() => validateModelSelection3D(path, model, { material: "Paint", blend: true })).toThrow(
    /nodes\[0\].*Paint/,
  );
  const json = model.gltf as unknown as GLTF.IGLTF;
  expect(json.nodes![0]!.name).not.toBe(json.nodes![1]!.name);
  expect(json.animations![0]!.channels[0]!.target).toMatchObject({ node: 1, path: "weights" });
  expect(json.materials![0]!.extensions).toMatchObject({ KHR_materials_unlit: {} });
  expect(json.materials![1]!.extensions).toMatchObject({
    KHR_materials_clearcoat: { clearcoatFactor: 0.8 },
    KHR_materials_emissive_strength: { emissiveStrength: 5 },
  });
  const color = json.materials![0]!.pbrMetallicRoughness!.baseColorTexture!;
  const numeric = json.materials![1]!.pbrMetallicRoughness!.metallicRoughnessTexture!;
  expect(color.index).not.toBe(numeric.index);
  expect(json.textures![color.index]!.source).toEqual(json.textures![numeric.index]!.source);
  expect(color.extensions).toMatchObject({ KHR_texture_transform: { offset: [0.2, 0.4] } });
  expect(numeric).toMatchObject({
    texCoord: 1,
    extensions: { KHR_texture_transform: { scale: [0.3, 0.5] } },
  });
  const occlusion = json.materials![1]!.occlusionTexture!;
  expect(json.samplers![json.textures![occlusion.index]!.sampler!]!.wrapS).toBe(33071);
  expect(model.resources.map(({ uri }) => uri)).toEqual(["0.bin", "1.png", "2.jpg"]);
  const resources: Record<string, Uint8Array<ArrayBuffer>> = {};
  for (const part of model.resources) {
    resources[part.uri] = await (await assets.read(opened, part.path))!.bytes();
  }
  expect(resources["1.png"]).toEqual(new Uint8Array(png));
  expect(resources["2.jpg"]).toEqual(new Uint8Array(jpg));
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const doc = await io.readJSON({ json, resources });
  const plant = doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
  expect(plant.getAttribute("_TAKTEN_FOLIAGE")!.getArray()).toEqual(new Float32Array([0, 0, 0.75]));
  const batch = doc.getRoot().listNodes()[0]!.getExtension<InstancedMesh>(instance)!;
  expect(batch.getAttribute("TRANSLATION")!.getCount()).toBe(3);
  expect(batch.getAttribute("TRANSLATION")!.getElement<number[]>(2, [])).toEqual([4, 0, 0]);
  expect(batch.getAttribute("SCALE")!.getElement<number[]>(1, [])).toEqual([2, 2, 2]);
  expect(batch.getAttribute("ROTATION")!.getElement<number[]>(0, [])).toEqual([0, 0, 0, 1]);
  await rm(join(root, ".takten/cache/media"), { recursive: true });
  const out = join(root, "out");
  const { published } = await assets.publish(opened, "web", out, {
    hashNames: true,
    graphics3D: true,
  });
  const built = (key: string) => Bun.file(join(out, published.files[key]!));
  expect(await built(path).text()).toBe(await blob!.text());
  for (const part of model.resources)
    expect(await built(part.path).bytes()).toEqual(resources[part.uri]!);
});

test("physical glass and fabric preserve factors, transformed UVs and independent texture roles", async () => {
  const bytes = fixture((json, data) => {
    data[10]!.set(new Uint8Array(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]).buffer));
    json.meshes![1]!.primitives[0]!.attributes.NORMAL = json.accessors!.length;
    json.accessors!.push({ bufferView: 10, componentType: 5126, type: "VEC3", count: 3 });
    const map = { index: 1 };
    json.materials![1]!.normalTexture = map;
    const extensions = {
      KHR_materials_ior: { ior: 1.6 },
      KHR_materials_specular: {
        specularFactor: 0.7,
        specularTexture: map,
        specularColorTexture: map,
      },
      KHR_materials_sheen: { sheenColorTexture: map, sheenRoughnessTexture: map },
      KHR_materials_iridescence: {
        iridescenceFactor: 0.4,
        iridescenceTexture: map,
        iridescenceThicknessTexture: map,
      },
      KHR_materials_anisotropy: { anisotropyStrength: 0.5, anisotropyTexture: map },
      KHR_materials_transmission: { transmissionFactor: 0.6, transmissionTexture: map },
      KHR_materials_volume: {
        thicknessFactor: 0.2,
        attenuationDistance: 2,
        thicknessTexture: {
          index: 1,
          extensions: { KHR_texture_transform: { texCoord: 1, offset: [0.1, 0] } },
        },
      },
    };
    json.extensionsUsed!.push(...Object.keys(extensions));
    Object.assign(json.materials![1]!.extensions!, extensions);
  });
  const { descriptor } = await compileModel(path, bytes);
  const json = descriptor.gltf as unknown as GLTF.IGLTF;
  const extensions = json.materials![1]!.extensions!;
  expect(extensions).toMatchObject({
    KHR_materials_ior: { ior: 1.6 },
    KHR_materials_specular: { specularFactor: 0.7 },
    KHR_materials_iridescence: { iridescenceFactor: 0.4 },
    KHR_materials_anisotropy: { anisotropyStrength: 0.5 },
    KHR_materials_transmission: { transmissionFactor: 0.6 },
    KHR_materials_volume: {
      thicknessFactor: 0.2,
      attenuationDistance: 2,
      thicknessTexture: {
        extensions: { KHR_texture_transform: { texCoord: 1, offset: [0.1, 0] } },
      },
    },
  });
  const texture = (name: string, field: string) =>
    (extensions["KHR_materials_" + name] as Record<string, GLTF.ITextureInfo>)[field]!.index;
  const color = texture("specular", "specularColorTexture");
  const data = texture("specular", "specularTexture");
  expect(color).not.toBe(data);
  expect(json.textures![color]!.source).toBe(json.textures![data]!.source);
  expect(texture("sheen", "sheenColorTexture")).toBe(color);
  expect(texture("sheen", "sheenRoughnessTexture")).toBe(data);
  expect(texture("iridescence", "iridescenceTexture")).toBe(data);
  expect(texture("iridescence", "iridescenceThicknessTexture")).toBe(data);
  expect(texture("anisotropy", "anisotropyTexture")).toBe(data);
  expect(texture("transmission", "transmissionTexture")).toBe(data);
  expect(texture("volume", "thicknessTexture")).toBe(data);
});

test("invalid sources fail at the indexed binding before publishing", async () => {
  const { assets, project: opened, root } = await project("invalid", plugin, {});
  async function reject(change: NonNullable<Parameters<typeof fixture>[0]>, where: RegExp) {
    await Bun.write(join(root, source), fixture(change));
    await expect(assets.readImport(opened, path)).rejects.toThrow(where);
  }
  await reject((json) => (json.accessors![0]!.count = 4), /props\.glb.*accessors\/0/);
  await reject((json) => {
    json.meshes![0]!.primitives[0]!.attributes._TAKTEN_FOLIAGE = 4;
  }, /primitives\[0\].*_TAKTEN_FOLIAGE.*FLOAT SCALAR/);
  await reject((json, data) => {
    roots(json, data);
    data[9]!.writeFloatLE(-0.2, 4);
  }, /primitives\[0\].*_TAKTEN_FOLIAGE\[1\].*nonnegative/);
  await reject(
    (json) => json.extensionsUsed!.push("KHR_materials_dispersion"),
    /extensionsUsed\/5.*KHR_materials_dispersion/,
  );
  await reject((json) => {
    json.extensionsUsed!.push("KHR_materials_transmission");
    json.materials![1]!.extensions!.KHR_materials_transmission = { transmissionFactor: 1.01 };
  }, /\/materials\/1\/extensions\/KHR_materials_transmission\/transmissionFactor/);
  await reject((json) => {
    json.extensionsUsed!.push("KHR_materials_volume");
    json.materials![1]!.extensions!.KHR_materials_volume = {
      thicknessTexture: { index: 0, uri: "https://example.invalid/image.png" },
    };
  }, /\/materials\/1\/extensions\/KHR_materials_volume\/thicknessTexture\/uri/);
  await reject((json) => {
    json.extensionsUsed!.push("KHR_materials_specular");
    json.materials![1]!.extensions!.KHR_materials_specular = {
      specularColorTexture: { index: 0, extensions: { KHR_texture_transform: { texCoord: 2 } } },
    };
  }, /TEXCOORD_2/);
  await reject(
    (json) => delete json.meshes![1]!.primitives[0]!.attributes.TEXCOORD_1,
    /primitives\/0.*TEXCOORD_1/,
  );
  await reject((json) => (json.materials![1]!.name = "Paint"), /materials\[1\].*duplicate/);
  await reject((json) => (json.animations![0]!.name = "火".repeat(86)), /animations\[0\].*255/);
  await reject((json) => {
    json.animations![0]!.name = "Jump";
    json.animations!.push(json.animations![0]!);
  }, /animations\[1\].*Jump/);
  await reject((json) => (json.accessors![2]!.count = 1), /nodes\[0\].*SCALE.*count/);
  await reject((json) => (json.accessors![3]!.type = "VEC3"), /nodes\[0\].*ROTATION.*type/);
  await reject(
    (json) => (json.nodes![0]!.extensions![instance] = { attributes: { _ID: 1 } }),
    /nodes\[0\].*_ID/,
  );
  await reject(
    (json) => (json.nodes![0]!.extensions![instance] = { attributes: { TRANSLATION: 88 } }),
    /nodes\[0\].*TRANSLATION/,
  );
  await reject((_, data) => data[3]!.writeFloatLE(0, 12), /nodes\[0\].*ROTATION.*unit/);
  await reject((_, data) => data[2]!.writeFloatLE(0, 0), /nodes\[0\].*SCALE.*singular/);
  await reject((_, data) => data[2]!.writeFloatLE(-1, 0), /nodes\[0\].*SCALE.*reflected/);
  await reject((json) => (json.nodes![0]!.mesh = 1), /nodes\[0\].*targets/);
  await reject((json) => {
    skin(json);
    json.nodes![1]!.extensions = json.nodes![0]!.extensions;
  }, /nodes\[1\].*skin/);
  await reject(
    (json) => (json.materials![0]!.alphaMode = "BLEND"),
    /nodes\[0\].*materials\[0\].*BLEND/,
  );
  await reject((json) => (json.meshes![0]!.primitives[0]!.mode = 0), /primitives\[0\].mode/);
  await reject(
    (json) => delete json.meshes![0]!.primitives[0]!.attributes.POSITION,
    /primitives\/0.*POSITION/,
  );
  await reject((json) => {
    json.extensionsRequired!.push("KHR_materials_dispersion");
    json.extensionsUsed!.push("KHR_materials_dispersion");
  }, /extensionsUsed\/5.*KHR_materials_dispersion/);
  await reject((json) => {
    json.animations![0]!.channels[0]!.target.node = 0;
  }, /animations\/0.*morph/i);
});

test("integer colors and float positions upload separately in a core glTF model", async () => {
  const colors = [255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255];
  const bytes = fixture((json, data) => {
    data[9]!.set(colors);
    json.meshes![0]!.primitives[0]!.attributes.COLOR_0 = json.accessors!.length;
    json.accessors!.push({
      bufferView: 9,
      componentType: 5121,
      normalized: true,
      type: "VEC4",
      count: 3,
    });
  });
  const { assets, project: opened } = await project("colors", plugin, { [source]: bytes });
  const file = (await assets.readImport(opened, path))!;
  const model = readModelDescriptor3D(path, await file.content.json());
  const json = model.gltf as unknown as GLTF.IGLTF;
  const attributes = json.meshes![0]!.primitives[0]!.attributes;
  const color = json.accessors![attributes.COLOR_0!]!;
  const position = json.accessors![attributes.POSITION!]!;
  expect(color).toMatchObject({ componentType: 5121, normalized: true });
  expect(position.componentType).toBe(5126);
  expect(color.bufferView).not.toBe(position.bufferView);
  const view = json.bufferViews![color.bufferView!]!;
  const offset = (view.byteOffset ?? 0) + (color.byteOffset ?? 0);
  const binary = file.siblings![view.buffer]!.bytes;
  expect(Array.from(binary.slice(offset, offset + view.byteLength))).toEqual(colors);
});

test("quantized positions and normals retain their signed values and node scale", async () => {
  const bytes = fixture((json, data) => {
    json.extensionsUsed!.push("KHR_mesh_quantization");
    json.extensionsRequired!.push("KHR_mesh_quantization");
    json.nodes![0]!.scale = [2, 2, 2];
    json.bufferViews![0]!.byteStride = 8;
    json.accessors![0] = {
      bufferView: 0,
      componentType: 5122,
      normalized: true,
      type: "VEC3",
      count: 3,
      min: [-32767, 0, 0],
      max: [32767, 32767, 0],
    };
    data[0]!.set(
      Buffer.from(new Int16Array([-32767, 0, 0, 0, 32767, 0, 0, 0, 0, 32767, 0, 0]).buffer),
    );
    json.bufferViews![9]!.byteStride = 4;
    data[9]!.set([0, 0, 127, 0, 0, 0, 127, 0, 0, 0, 127, 0]);
    json.meshes![0]!.primitives[0]!.attributes.NORMAL = json.accessors!.length;
    json.accessors!.push({
      bufferView: 9,
      componentType: 5120,
      normalized: true,
      type: "VEC3",
      count: 3,
    });
  });
  const { assets, project: opened } = await project("quantized", plugin, { [source]: bytes });
  const file = (await assets.readImport(opened, path))!;
  const model = readModelDescriptor3D(path, await file.content.json());
  const json = model.gltf as unknown as GLTF.IGLTF;
  expect(json.extensionsRequired).toContain("KHR_mesh_quantization");
  const attributes = json.meshes![0]!.primitives[0]!.attributes;
  expect(json.accessors![attributes.NORMAL!]!.bufferView).not.toBe(
    json.accessors![attributes.POSITION!]!.bufferView,
  );
  const resources = Object.fromEntries(
    model.resources.map(({ uri }, i) => [uri, file.siblings![i]!.bytes.slice()]),
  );
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const document = await io.readJSON({ json, resources });
  const node = document.getRoot().listNodes()[0]!;
  const primitive = node.getMesh()!.listPrimitives()[0]!;
  const position = primitive.getAttribute("POSITION")!;
  const normal = primitive.getAttribute("NORMAL")!;
  expect(node.getScale()).toEqual([2, 2, 2]);
  expect(position.getArray()).toBeInstanceOf(Int16Array);
  expect(position.getElement<number[]>(0, [])).toEqual([-1, 0, 0]);
  expect(normal.getArray()).toBeInstanceOf(Int8Array);
  expect(normal.getElement<number[]>(2, [])).toEqual([0, 0, 1]);
});

test("a self-contained data URI and normalized integer rotations retain their meanings", async () => {
  const bytes = fixture((json, data) => {
    json.images![0] = { uri: "data:image/png;base64," + png.toString("base64") };
    json.accessors![3]!.componentType = 5120;
    json.accessors![3]!.normalized = true;
    data[3]!.set([0, 0, 0, 127, 0, 0, 127, 0, 0, 0, 0, 127]);
  });
  const { assets, project: opened } = await project("inline", plugin, { [source]: bytes });
  const model = readModelDescriptor3D(path, await (await assets.read(opened, path))!.json());
  const json = model.gltf as unknown as GLTF.IGLTF;
  const extension = json.nodes![0]!.extensions![instance] as { attributes: { ROTATION: number } };
  expect(json.accessors![extension.attributes.ROTATION]).toMatchObject({
    componentType: 5120,
    normalized: true,
    count: 3,
  });
  expect(await (await assets.read(opened, model.resources[1]!.path))!.bytes()).toEqual(
    new Uint8Array(png),
  );
});

test("external image and buffer URIs fail without a request", async () => {
  const { assets, project: opened, root } = await project("external", plugin, {});
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
  try {
    const uri = "https://example.invalid/image.png";
    await Bun.write(
      join(root, source),
      fixture((json) => (json.images![0] = { uri })),
    );
    await expect(assets.read(opened, path)).rejects.toThrow(/props\.glb.*images\/0\/uri/);
    await Bun.write(
      join(root, source),
      fixture((json) => (json.buffers![0]!.uri = "data.bin")),
    );
    await expect(assets.read(opened, path)).rejects.toThrow(/buffers\/0\/uri/);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("a cached model still checks the part, material and both clips during a build", async () => {
  const game = `import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { pixiRender } from "@takten/render-pixi";
import { cameraPlugin } from "@takten/camera";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = options => Effect.succeed(createApp(options).use(transformPlugin).use(assetsPlugin)
  .use(spritePlugin).use(cameraPlugin).use(graphics3D()).use(pixiRender()));`;

  const authoring = `import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform,camera,graphics);`;
  const stage = (slot: string, clip2: string, part = "handle", skin?: string) =>
    JSON.stringify({
      entities: {
        prop: {
          Transform3D: {},
          Model3D: { source: path, skin },
          Outline3D: { part },
          Surface3D: { slot, alphaMode: "blend" },
          ModelAnimation3D: { clip: "clip_0", clip2 },
        },
      },
    });
  const file = "scenes/main.scene";
  const { build, run, root } = await project("override", plugin, {
    [source]: fixture((json) => {
      json.meshes![0]!.primitives[0]!.extras = {
        taktenParts: [{ part: "handle", start: 0, count: 3 }],
      };
    }),
    "assets/skin.glb": fixture((json) => {
      json.meshes![0]!.primitives[0]!.extras = { taktenPart: "strap" };
    }),
    "src/main.ts": game,
    "src/authoring.ts": authoring,
    [file]: stage("material_1", ""),
  });
  const release = await Effect.runPromise(build.stage("web", join(root, "web")));
  expect(release.problems).toEqual([]);
  expect(release.modules.join("\n")).not.toMatch(/gltf-validator|@gltf-transform/);
  await Bun.write(join(root, file), stage("material_1", "", "strap", "skin.glb"));
  await run("web");
  await Bun.write(join(root, file), stage("material_1", "", "handle", "skin.glb"));
  await expect(run("web")).rejects.toThrow(/main\.scene.*prop.*Outline3D.part.*handle/);
  await Bun.write(join(root, file), stage("material_1", "", "missing"));
  await expect(run("web")).rejects.toThrow(/main\.scene.*prop.*Outline3D.part.*missing/);
  await Bun.write(join(root, file), stage("Paint", ""));
  await expect(run("web")).rejects.toThrow(/main\.scene.*prop.*Surface3D.*Paint/);
  await Bun.write(join(root, file), stage("material_1", "Invalid"));
  await expect(run("web")).rejects.toThrow(/main\.scene.*prop.*ModelAnimation3D.clip2.*Invalid/);
}, 60_000);

test("model colors get native mip variants while shared data bindings keep the original", async () => {
  const {
    assets,
    project: opened,
    root,
  } = await project("model-mips", plugin, {
    [source]: fixture(),
    "takten.json": JSON.stringify({
      name: "model-mips",
      plugins: [
        plugin,
        {
          use: "@takten/media/textures",
          config: { astc: [{ include: [path], mipmaps: true, block: "8x8" }] },
        },
      ],
    }),
  });
  const out = join(root, "out");
  const { published } = await assets.publish(opened, "wechat", out, { hashNames: false });
  const model = readModelDescriptor3D(
    path,
    await Bun.file(join(out, published.files[path]!)).json(),
  );
  const json = model.gltf as unknown as GLTF.IGLTF;
  const color = json.materials![0]!.pbrMetallicRoughness!.baseColorTexture!;
  const data = json.materials![1]!.pbrMetallicRoughness!.metallicRoughnessTexture!;
  const image = (info: GLTF.ITextureInfo) =>
    model.resources[json.buffers!.length + json.textures![info.index]!.source!]!.path;
  expect(published.compressed).toContain(image(color));
  expect(published.compressed).not.toContain(image(data));
  expect(published.files[image(color)]).toBeDefined();
  expect(published.files[image(color) + ".astc"]).toBeDefined();
  for (const target of ["wechat", "douyin", "web"] as const) {
    const dir = join(root, "audit-" + target);
    const { published, origins } = await assets.publish(opened, target, dir, {
      hashNames: target === "web",
    });
    const files = await Promise.all(
      Array.from(origins, async ([path, asset]) => {
        const bytes = await Bun.file(join(dir, path)).bytes();
        return { path, asset, bytes: bytes.length, sha256: sha256Hex(bytes) };
      }),
    );
    const { costs, estimates, issues } = await inspectMediaArtifacts(opened, target, dir, files);
    const images = costs.filter((file) => file.kind === "texture");
    expect(issues).toEqual([]);
    expect(images.filter((file) => file.variants.includes("astc"))).toHaveLength(2);
    expect(images.filter((file) => file.variants.includes("fallback"))).toHaveLength(2);
    expect(estimates.textures).toBe(3 * (16 + 5));
    const first = published.compressed![0]!;
    const missing = files.filter((file) => file.path !== published.files[first]);
    const orphan = await inspectMediaArtifacts(opened, target, dir, missing);
    expect(orphan.issues.map((issue) => issue.code)).toEqual(["UnsupportedVariant"]);
  }
});

test("two materials sharing roughness bake independent, reproducible numeric chains", async () => {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const model = await io.readBinary(fixture());
  const create = async (data: number[]) =>
    model
      .createTexture()
      .setMimeType("image/png")
      .setImage(
        await sharp(Buffer.from(data), { raw: { width: 2, height: 2, channels: 4 } })
          .png()
          .toBuffer(),
      );
  const flat = [128, 128, 255, 255];
  const rough = await create(Array(4).fill([64, 26, 190, 255]).flat());
  const normals = [
    await create(Array(4).fill(flat).flat()),
    await create([0, 128, 128, 255, 255, 128, 128, 255, 255, 128, 128, 255, 0, 128, 128, 255]),
  ];
  for (const [index, material] of model.getRoot().listMaterials().entries()) {
    material
      .setExtension("KHR_materials_unlit", null)
      .setNormalTexture(normals[index]!)
      .setMetallicRoughnessTexture(rough);
    material
      .getMetallicRoughnessTextureInfo()!
      .setTexCoord(0)
      .setExtension("KHR_texture_transform", null);
  }
  const bytes = await io.writeBinary(model);
  const bake = async (name: string) => {
    const {
      assets,
      project: opened,
      root,
    } = await project(name, plugin, {
      [source]: bytes,
      "takten.json": JSON.stringify({
        name,
        plugins: [
          plugin,
          {
            use: "@takten/media/textures",
            config: {
              astc: [{ include: [path], mipmaps: true, block: "8x8", normalVariance: true }],
            },
          },
        ],
      }),
    });
    const out = join(root, "out");
    const { published } = await assets.publish(opened, "wechat", out, { hashNames: true });
    const descriptor = readModelDescriptor3D(
      path,
      await Bun.file(join(out, published.files[path]!)).json(),
    );
    const json = descriptor.gltf as unknown as GLTF.IGLTF;
    const paths = json.materials!.map((material) => {
      const slot = material.pbrMetallicRoughness!.metallicRoughnessTexture!;
      const index = json.textures![slot.index]!.source!;
      return descriptor.resources[json.buffers!.length + index]!.path;
    });
    expect(new Set(paths).size).toBe(2);
    return Promise.all(
      paths.map(async (key) => {
        const bytes = await Bun.file(join(out, published.files[key + ".astc"]!)).bytes();
        const image = readAstc(inflateSync(bytes), key);
        expect(image.transfer).toBe("data");
        expect(image.blockWidth).toBe(4);
        expect(image.levels).toHaveLength(2);
        return image.levels;
      }),
    );
  };
  const first = await bake("rough-a");
  expect(first).toEqual(await bake("rough-b"));
  expect(first[0]![0]).toEqual(first[1]![0]);
  expect(first[0]![1]).not.toEqual(first[1]![1]);
});
