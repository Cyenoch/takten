import {
  DataReader,
  modelInput3D,
  modelPrimitive3D,
  readModelDescriptor3D,
  type ModelDescriptor3D,
} from "@takten/assets";
import { InstancedMesh, Texture, type Mesh, type Object3D } from "three";
import { GLTFLoader, type GLTFParser } from "three/addons/loaders/GLTFLoader.js";
import type { ImportedFile } from "./assets";

export function modelBindings(descriptor: ModelDescriptor3D, parser: GLTFParser) {
  const nodeIndex = (obj: Object3D): number => {
    for (let current: Object3D | null = obj; current; current = current.parent) {
      const node = parser.associations.get(current)?.nodes;
      if (node !== undefined) return node;
    }
    throw new Error("missing glTF node for " + obj.name);
  };
  const primitiveIndex = (mesh: Mesh, node: number) =>
    modelPrimitive3D(
      descriptor,
      node,
      parser.associations.get(mesh)?.primitives,
      mesh instanceof InstancedMesh ? mesh.parent?.children.indexOf(mesh) : undefined,
    );
  return { nodeIndex, primitiveIndex };
}

/** Resolve only the buffers of the validated delivery. Texture bindings retain their
 * glTF index across Three's UV and sampler clones without decoding images in a DOM. */
export async function openModelGeometry(path: string, file: ImportedFile) {
  const descriptor = readModelDescriptor3D(path, await file.content.json());
  const gltf = new DataReader(descriptor.gltf, path);
  const files = new Map(file.siblings?.map(({ path, bytes }) => [path, bytes]));
  const resource = (index: number) => {
    const key = descriptor.resources[index]!.path;
    const bytes = files.get(key);
    if (!bytes) throw new Error(path + ": missing " + key);
    return bytes;
  };
  const loader = new GLTFLoader();
  loader.register(() => ({
    name: "TAKTEN_geometry",
    async loadBufferView(index) {
      const view = gltf.at("bufferViews").item(index);
      const bytes = resource(view.at("buffer").integer());
      const start = view.optional("byteOffset", (field) => field.integer(), 0);
      return new Uint8Array(bytes.subarray(start, start + view.at("byteLength").integer())).buffer;
    },
    async loadTexture(index) {
      const texture = new Texture();
      texture.userData.index = index;
      texture.flipY = false;
      return texture;
    },
  }));
  const binary = descriptor.meshoptDecodedBytes ? resource(0) : undefined;
  if (binary) {
    const { MeshoptDecoder } = await import("three/addons/libs/meshopt_decoder.module.js");
    await MeshoptDecoder.ready;
    loader.setMeshoptDecoder(MeshoptDecoder);
  }
  const parse = (input: Readonly<Record<string, unknown>>) =>
    loader.parseAsync(modelInput3D(input, binary), "");
  return { descriptor, gltf, parse, resource };
}
