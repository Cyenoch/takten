import { expect, test } from "bun:test";

import {
  modelParts3D,
  modelPrimitive3D,
  prepareOutfit3D,
  readModelDescriptor3D,
  validateModelSelection3D,
} from "./index";

const path = "models/prop.glb";
const descriptor = {
  version: 1,
  gltf: {
    asset: { version: "2.0" },
    scenes: [{ name: "Main", nodes: [0] }, { name: "Empty" }],
    nodes: [{ name: "node_0", mesh: 0 }],
    meshes: [{ primitives: [{ material: 0 }] }],
    materials: [{ name: "Shell" }],
    buffers: [{ uri: "0.bin", byteLength: 16 }],
    bufferViews: [{ buffer: 0, byteLength: 16 }],
  },
  resources: [{ uri: "0.bin", path: path + ".parts/abcd/0.bin" }],
  scenes: ["Main", "Empty"],
  defaultScene: "Main",
  materials: ["Shell"],
  clips: [],
  nodeNames: ["Prop"],
  bounds: null,
};

test("a helmet covers hair and a coat selects the fitted pack straps without hiding untagged faces", () => {
  const coat = 1,
    pack = 2,
    helmet = 0x80000000;
  const ranges = [
    { part: "hair", start: 3, count: 3, coveredBy: helmet },
    { part: "helmet", start: 6, count: 3, requires: helmet },
    { part: "webbing", start: 9, count: 3, requires: pack, coveredBy: coat },
    { part: "webbing", start: 12, count: 3, requires: pack | coat },
  ];
  const read = (skin: number | undefined, taktenParts: unknown[]) =>
    readModelDescriptor3D(path, {
      ...descriptor,
      gltf: {
        ...descriptor.gltf,
        nodes: [{ name: "body", mesh: 0, skin }],
        skins: [{ joints: [0] }],
        accessors: [{ count: 18, type: "SCALAR", componentType: 5123 }],
        meshes: [{ primitives: [{ indices: 0, extras: { taktenParts } }] }],
      },
    });
  const model = read(0, ranges);
  const parts = modelParts3D(model, 0, 0)!;
  const indices = Uint16Array.from({ length: 18 }, (_, i) => i);
  const outfit = prepareOutfit3D(parts, indices, (elements, visible) => ({ elements, visible }))!;
  expect([...outfit.select(0).elements]).toEqual([0, 1, 2, 3, 4, 5, 15, 16, 17]);
  expect([...outfit.select(pack).elements]).toEqual([0, 1, 2, 3, 4, 5, 9, 10, 11, 15, 16, 17]);
  const fitted = outfit.select(helmet + coat + pack);
  expect([...fitted.elements]).toEqual([0, 1, 2, 6, 7, 8, 12, 13, 14, 15, 16, 17]);
  expect(fitted.visible).toMatchObject([
    { part: "helmet", start: 3 },
    { part: "webbing", start: 6 },
  ]);
  expect(outfit.select(helmet + coat + pack)).toBe(fitted);
  expect(() => validateModelSelection3D(path, model, { outfit: 4 })).toThrow("Model3D.outfit");
  expect(() => validateModelSelection3D(path, model, { outfit: 2 ** 32 })).toThrow(
    "Model3D.outfit",
  );
  expect(() => read(0, [{ ...ranges[0], coveredBy: 15 }])).toThrow("flags");
  expect(() => read(undefined, ranges)).toThrow("skin");
  expect(() => read(0, [{ ...ranges[0], requires: helmet }])).toThrow("coveredBy");
  expect(() => read(0, [{ ...ranges[0], requires: -1 }])).toThrow("requires");
});

test("several selections can share the same hidden view without losing their distinct fitted parts", () => {
  const parts = [
    { part: "straps", start: 0, count: 3, requires: 3, coveredBy: 4 },
    { part: "straps", start: 3, count: 3, requires: 7 },
  ];
  const source = new Uint8Array([0, 1, 2, 3, 4, 5]);
  const views = prepareOutfit3D(parts, source, (indices) => indices)!;
  expect(views.select(0)).toBe(views.select(5));
  expect([...views.select(3)]).toEqual([0, 1, 2]);
  expect([...views.select(7)]).toEqual([3, 4, 5]);
  expect([...source]).toEqual([0, 1, 2, 3, 4, 5]);
});

test("the model reader confines every binding to the published generation", () => {
  const read = (value: unknown) => readModelDescriptor3D(path, value);
  const model = read(descriptor);
  validateModelSelection3D(path, model, { scene: "", material: "Shell" });
  expect(() =>
    validateModelSelection3D(path, model, { scene: "Empty", material: "Shell" }),
  ).toThrow("Shell");
  expect(() => validateModelSelection3D(path, model, { scene: "Missing" })).toThrow("Missing");
  expect(() => read({ ...descriptor, version: 2 })).toThrow("version");
  for (const resource of ["elsewhere.bin", path + ".parts/../0.bin", path + ".parts/abcd/1.bin"]) {
    expect(() => read({ ...descriptor, resources: [{ uri: "0.bin", path: resource }] })).toThrow(
      "resources[0]",
    );
  }
  expect(() => read({ ...descriptor, resources: [] })).toThrow("resources");
  expect(() =>
    read({
      ...descriptor,
      gltf: { ...descriptor.gltf, images: [{ uri: "1.png" }] },
      resources: [...descriptor.resources, { uri: "1.png", path: path + ".parts/ef12/1.png" }],
    }),
  ).toThrow("resources[1].path");
  expect(() =>
    read({ ...descriptor, gltf: { ...descriptor.gltf, textures: [{ source: 0 }] } }),
  ).toThrow("textures[0].source");
  expect(() =>
    read({
      ...descriptor,
      gltf: { ...descriptor.gltf, bufferViews: [{ buffer: 0, byteOffset: 1, byteLength: 16 }] },
    }),
  ).toThrow("bufferViews[0]");
});

test("device geometry excludes motion bytes and padding and charges each interleaved upload once", () => {
  const model = readModelDescriptor3D(path, {
    ...descriptor,
    gltf: {
      ...descriptor.gltf,
      buffers: [{ uri: "0.bin", byteLength: 120 }],
      bufferViews: [
        { buffer: 0, byteLength: 96, byteStride: 16 },
        { buffer: 0, byteOffset: 96, byteLength: 24 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, type: "VEC3", count: 3 },
        { bufferView: 0, componentType: 5126, type: "SCALAR", count: 3, byteOffset: 12 },
        { bufferView: 0, componentType: 5126, type: "VEC3", count: 3, byteOffset: 48 },
        { bufferView: 1, componentType: 5123, type: "SCALAR", count: 3 },
        { bufferView: 1, componentType: 5126, type: "SCALAR", count: 4, byteOffset: 8 },
      ],
      meshes: [
        {
          primitives: [
            {
              indices: 3,
              attributes: { POSITION: 0, _TAKTEN_FOLIAGE: 1 },
              targets: [{ POSITION: 2 }],
            },
            { indices: 3, attributes: { POSITION: 0 } },
          ],
        },
      ],
    },
  });
  expect(model.decodedBufferBytes).toBe(102);
});

test("meshopt keeps the virtual fallback out of the resource closure and validates sizes before I/O", () => {
  const name = "EXT_meshopt_compression";
  const compressed = {
    buffer: 0,
    byteOffset: 2,
    byteLength: 14,
    mode: "ATTRIBUTES",
    count: 6,
    byteStride: 8,
  };
  const model = (extension: object = {}, header: object = {}) =>
    readModelDescriptor3D(path, {
      ...descriptor,
      ...header,
      gltf: {
        ...descriptor.gltf,
        extensionsUsed: [name],
        extensionsRequired: [name],
        buffers: [
          ...descriptor.gltf.buffers,
          { byteLength: 48, extensions: { [name]: { fallback: true } } },
        ],
        bufferViews: [
          {
            buffer: 1,
            byteLength: 48,
            byteStride: 8,
            target: 34962,
            extensions: { [name]: { ...compressed, ...extension } },
          },
        ],
        accessors: [
          { bufferView: 0, count: 6, type: "VEC3", componentType: 5122, normalized: true },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      },
    });
  expect(model()).toMatchObject({
    bufferBytes: 16,
    decodedBufferBytes: 48,
    resources: descriptor.resources,
  });
  for (const extra of [
    { buffer: 1 },
    { byteOffset: 3 },
    { byteLength: 20 },
    { byteStride: 6 },
    { count: 5 },
    { mode: "QUADS" },
    { mode: "TRIANGLES" },
    { filter: "bad" },
    { uri: "http://example.invalid" },
  ])
    expect(() => model(extra)).toThrow(/bufferViews\[0\].*EXT_meshopt_compression/);
  for (const key of ["bufferBytes", "decodedBufferBytes", "meshoptDecodedBytes"])
    expect(() => model({}, { [key]: 1 })).toThrow(key);
});

function taggedModel(extras: Record<string, unknown>) {
  return readModelDescriptor3D(path, {
    ...descriptor,
    gltf: {
      ...descriptor.gltf,
      nodes: [
        {
          name: "node_0",
          mesh: 0,
          extras: { taktenPart: "base" },
          extensions: { EXT_mesh_gpu_instancing: {} },
        },
      ],
      meshes: [
        {
          primitives: [
            { indices: 0, extras },
            { attributes: { POSITION: 1 } },
            { indices: 0, extras: { taktenPart: "rim" } },
          ],
        },
      ],
      accessors: [
        { count: 12, type: "SCALAR", componentType: 5123 },
        { count: 6, type: "VEC3", componentType: 5126 },
      ],
    },
  });
}

test("merged parts keep their mesh-local identity across descriptor delivery", () => {
  const taktenParts = [
    { part: "把手", start: 0, count: 3 },
    { part: "把手", start: 6, count: 6 },
  ];
  const model = taggedModel({ taktenParts });
  expect(modelParts3D(model, 0, 0)).toEqual(taktenParts);
  expect(modelParts3D(model, 0, 1)).toEqual([{ part: "base", start: 0, count: 6 }]);
  expect(modelParts3D(model, 0, 2)).toEqual([{ part: "rim", start: 0, count: 12 }]);
  expect(modelPrimitive3D(model, 0, undefined, 2)).toBe(2);
  expect(modelPrimitive3D(model, 0, 1)).toBe(1);
  expect(() => modelPrimitive3D(model, 0, undefined, 3)).toThrow("primitive");
  const delivered = readModelDescriptor3D(path, JSON.parse(JSON.stringify(model)));
  validateModelSelection3D(path, delivered, { part: "把手" });
  expect(() => validateModelSelection3D(path, delivered, { scene: "Empty", part: "把手" })).toThrow(
    /prop.glb.*Outline3D.part.*把手.*Empty/,
  );
  expect(() => validateModelSelection3D(path, delivered, { part: "missing" })).toThrow(
    /Outline3D.part.*missing/,
  );
});

test("revalidating edited metadata checks the new ranges", () => {
  const range = { part: "handle", start: 0, count: 6 };
  const model = taggedModel({ taktenParts: [range] });
  range.count = 5;
  expect(() => readModelDescriptor3D(path, model)).toThrow("taktenParts[0].count");
});

test("invalid part metadata identifies the asset, primitive and field", () => {
  const first = { part: "handle", start: 0, count: 6 };
  for (const [extras, field] of [
    [{ taktenPart: " " }, "taktenPart"],
    [{ taktenPart: "壶".repeat(86) }, "taktenPart"],
    [{ taktenParts: [] }, "taktenParts"],
    [{ taktenParts: [first], taktenPart: "whole" }, "taktenParts"],
    [{ taktenParts: [first, { ...first, start: 3 }] }, "taktenParts[1].start"],
    [{ taktenParts: [{ ...first, start: 2 }] }, "taktenParts[0].start"],
    [{ taktenParts: [{ ...first, count: 2 }] }, "taktenParts[0].count"],
    [{ taktenParts: [{ ...first, start: 9 }] }, "taktenParts[0].count"],
  ] as const) {
    expect(() => taggedModel(extras)).toThrow(
      path + " gltf.meshes[0].primitives[0].extras." + field,
    );
  }
});
