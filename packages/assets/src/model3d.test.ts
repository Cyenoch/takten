import { expect, test } from "bun:test";

import { readModelDescriptor3D, validateModelSelection3D } from "./index";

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
