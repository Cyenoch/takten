import { DataReader, readModelDescriptor3D } from "@takten/assets";
import { Texture } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { ImportedFile } from "./assets";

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
  return { descriptor, gltf, loader, resource };
}
