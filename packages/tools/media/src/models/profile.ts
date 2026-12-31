// Consumers of the model tools do not include the validator's ambient types.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./validator.d.ts" />
import type { GLTF, JSONDocument, NodeIO, Root } from "@gltf-transform/core";
import {
  EXTMeshGPUInstancing,
  EXTMeshoptCompression,
  KHRMaterialsAnisotropy,
  KHRMaterialsClearcoat,
  KHRMaterialsEmissiveStrength,
  KHRMaterialsIOR,
  KHRMaterialsIridescence,
  KHRMaterialsSheen,
  KHRMaterialsSpecular,
  KHRMaterialsTransmission,
  KHRMaterialsUnlit,
  KHRMaterialsVolume,
  KHRMeshQuantization,
  KHRTextureTransform,
} from "@gltf-transform/extensions";
import {
  DataReader,
  MODEL_MATERIAL_TEXTURES,
  MODEL_SELECTOR_BYTES,
  modelBuffers3D,
  modelColorTexture,
} from "@takten/assets";

import { validateBytes } from "gltf-validator";
import { unpartition } from "@gltf-transform/functions";

export async function validateModelBytes(
  bytes: Uint8Array,
  resources?: JSONDocument["resources"],
  phase: "source" | "delivery" = "delivery",
) {
  const { issues } = await validateBytes(bytes, {
    format: resources ? "gltf" : "glb",
    maxIssues: 128,
    // Anisotropy and clearcoat can arrive without a base normal map. The
    // compiler generates their tangent space before strict output validation.
    ignoredIssues:
      phase === "source" ? ["UNUSED_OBJECT", "MESH_PRIMITIVE_NO_TANGENT_SPACE"] : ["UNUSED_OBJECT"],
    ...(resources && {
      externalResourceFunction: async (uri: string) => {
        if (!Object.hasOwn(resources, uri)) throw new Error(`unknown generated resource "${uri}"`);
        return resources[uri]!;
      },
    }),
  });
  const errors = issues.messages.filter((message) => message.severity === 0);
  if (errors.length) {
    throw new Error(
      errors
        .slice(0, 8)
        .map(({ pointer, offset, message }) => `${pointer ?? "byte " + (offset ?? 0)}: ${message}`)
        .join("\n"),
    );
  }
  if (issues.truncated) throw new Error("validation incomplete after 128 issues");
}

export const extensions = [
  EXTMeshGPUInstancing,
  EXTMeshoptCompression,
  KHRMaterialsAnisotropy,
  KHRMaterialsClearcoat,
  KHRMaterialsEmissiveStrength,
  KHRMaterialsIOR,
  KHRMaterialsIridescence,
  KHRMaterialsSheen,
  KHRMaterialsSpecular,
  KHRMaterialsTransmission,
  KHRMaterialsUnlit,
  KHRMaterialsVolume,
  KHRMeshQuantization,
  KHRTextureTransform,
];

const instancing = EXTMeshGPUInstancing.EXTENSION_NAME;

/** Decode on import. The delivery target chooses its own encoding after editing. */
export async function readModelDocument(io: NodeIO, input: JSONDocument) {
  const compressed = input.json.extensionsUsed?.includes(EXTMeshoptCompression.EXTENSION_NAME);
  if (compressed) {
    modelBuffers3D(new DataReader(input.json, "glTF"));
    const { MeshoptDecoder } = await import("meshoptimizer/decoder");
    await MeshoptDecoder.ready;
    io.registerDependencies({ "meshopt.decoder": MeshoptDecoder });
  }
  const document = await io.readJSON(input);
  if (compressed) document.createExtension(EXTMeshoptCompression).dispose();
  // A self-contained source may combine an embedded BIN with data URIs.
  // GLTFLoader's in-memory GLB accepts one physical binary chunk.
  if (document.getRoot().listBuffers().length > 1) await document.transform(unpartition());
  return document;
}

export function selectors(
  items: GLTF.IChildRootProperty[],
  field: string,
  prefix: string,
): string[] {
  const used = new Set<string>();
  for (const [i, { name }] of items.entries()) {
    if (!name) continue;
    if (used.has(name)) throw new Error(`${field}[${i}].name: duplicate selector "${name}"`);
    if (Buffer.byteLength(name) > MODEL_SELECTOR_BYTES || Buffer.from(name).toString() !== name) {
      throw new Error(`${field}[${i}].name: expected at most ${MODEL_SELECTOR_BYTES} UTF-8 bytes`);
    }
    used.add(name);
  }
  return items.map(({ name }, index) => {
    if (name) return name;
    let alias = `${prefix}_${index}`;
    while (used.has(alias)) alias += "_";
    used.add(alias);
    return alias;
  });
}

export function textures(material: GLTF.IMaterial) {
  const pbr = material.pbrMetallicRoughness;
  const slots: Record<string, GLTF.ITextureInfo | undefined> = {
    baseColorTexture: pbr?.baseColorTexture,
    emissiveTexture: material.emissiveTexture,
    normalTexture: material.normalTexture,
    occlusionTexture: material.occlusionTexture,
    metallicRoughnessTexture: pbr?.metallicRoughnessTexture,
  };
  for (const [name, fields] of Object.entries(MODEL_MATERIAL_TEXTURES)) {
    const extension = material.extensions?.[name] as Record<string, GLTF.ITextureInfo> | undefined;
    if (extension) for (const field of fields) slots[field] = extension[field];
  }
  return slots;
}

/** glTF Transform shares a binding by image and sampler. Three also stores the color space on it. */
export function splitTextureRoles(json: GLTF.IGLTF) {
  const colors = new Set<number>();
  const data = new Set<GLTF.ITextureInfo>();
  for (const material of json.materials ?? []) {
    for (const [field, info] of Object.entries(textures(material))) {
      if (!info) continue;
      if (modelColorTexture(field)) colors.add(info.index);
      else data.add(info);
    }
  }
  const copies = new Map<number, number>();
  for (const info of data) {
    if (!colors.has(info.index)) continue;
    const source = info.index;
    const index = copies.get(source) ?? json.textures!.push({ ...json.textures![source]! }) - 1;
    copies.set(source, index);
    info.index = index;
  }
}

// The validator reports extra properties in extension payloads as warnings.
// An extension must never introduce another asset, even inside a texture binding.
function checkExtensionUris(value: unknown, pointer = "", inExtension = false) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "extras") continue;
    if (key === "uri" && inExtension)
      throw new Error(`${pointer}/uri: external extension resource`);
    if (child && typeof child === "object") {
      const segment = key.replaceAll("~", "~0").replaceAll("/", "~1");
      checkExtensionUris(child, pointer + "/" + segment, inExtension || key === "extensions");
    }
  }
}

export function checkProfile(json: GLTF.IGLTF) {
  const foliage = new Map<number, string>();
  if (json.asset.version !== "2.0") throw new Error("asset.version: expected glTF 2.0");
  if (!json.scenes?.length) throw new Error("scenes: expected at least one scene");
  for (const [i, extension] of (json.extensionsUsed ?? []).entries()) {
    if (!extensions.some((item) => item.EXTENSION_NAME === extension)) {
      throw new Error(`/extensionsUsed/${i}: unsupported extension ${extension}`);
    }
  }
  if (json.cameras?.length) throw new Error("cameras[0]: use Camera3D for views");
  checkExtensionUris(json);
  for (const [i, mesh] of (json.meshes ?? []).entries()) {
    for (const [j, primitive] of mesh.primitives.entries()) {
      const field = `meshes[${i}].primitives[${j}]`;
      if ((primitive.mode ?? 4) !== 4) throw new Error(`${field}.mode: expected triangles`);
      if (primitive.attributes.POSITION === undefined)
        throw new Error(`${field}.attributes.POSITION: missing positions`);
      for (const key of Object.keys(primitive.attributes)) {
        if (key === "_TAKTEN_FOLIAGE") {
          const index = primitive.attributes[key]!;
          const height = json.accessors![index]!;
          const location = `${field}.attributes.${key}`;
          if (height.type !== "SCALAR" || height.componentType !== 5126 || height.normalized)
            throw new Error(location + ": expected non-normalized FLOAT SCALAR heights");
          if (height.count !== json.accessors![primitive.attributes.POSITION]!.count)
            throw new Error(location + ": expected one height per position");
          foliage.set(index, location);
          continue;
        }
        if (
          ![
            "POSITION",
            "NORMAL",
            "TANGENT",
            "TEXCOORD_0",
            "TEXCOORD_1",
            "COLOR_0",
            "JOINTS_0",
            "WEIGHTS_0",
          ].includes(key)
        ) {
          throw new Error(`${field}.attributes.${key}: unsupported vertex attribute`);
        }
      }
      if (primitive.material === undefined) continue;
      const material = json.materials![primitive.material]!;
      for (const [slot, info] of Object.entries(textures(material))) {
        if (!info) continue;
        const transform = info.extensions?.KHR_texture_transform as
          { texCoord?: number } | undefined;
        const uv = transform?.texCoord ?? info.texCoord ?? 0;
        if (uv > 1 || primitive.attributes[`TEXCOORD_${uv}`] === undefined) {
          throw new Error(`${field}.material: ${slot} requires TEXCOORD_${uv}`);
        }
      }
    }
  }
  // The glTF validator checks neither instancing transforms nor plant root heights.
  const checkInstances = checkInstanceBindings(json);
  return (root: Root) => {
    checkInstances(root);
    if (!foliage.size) return;
    const accessors = root.listAccessors();
    for (const [index, location] of foliage) {
      const array = accessors[index]!.getArray()!;
      for (let i = 0; i < array.length; i++) {
        if (!(array[i]! >= 0 && Number.isFinite(array[i])))
          throw new Error(
            `${location}[${i}]: expected a finite nonnegative height in local metres`,
          );
      }
    }
  };
}

function checkInstanceBindings(json: GLTF.IGLTF) {
  const checks: { field: string; semantic: string; index: number }[] = [];
  for (const [id, node] of (json.nodes ?? []).entries()) {
    const extension = node.extensions?.[instancing];
    if (extension === undefined) continue;
    const where = `nodes[${id}]`;
    const attributes = new DataReader(extension, where + ".extensions." + instancing)
      .only("attributes")
      .at("attributes")
      .only("TRANSLATION", "ROTATION", "SCALE");
    if (node.mesh === undefined) throw new Error(`${where}.mesh: missing instanced mesh`);
    if (node.skin !== undefined) throw new Error(`${where}.skin: instanced meshes must be rigid`);
    for (const [index, primitive] of json.meshes![node.mesh]!.primitives.entries()) {
      const field = `${where}.mesh meshes[${node.mesh}].primitives[${index}]`;
      if (primitive.targets) throw new Error(`${field}.targets: instanced morphs are unsupported`);
      if (
        primitive.material !== undefined &&
        json.materials![primitive.material]!.alphaMode === "BLEND"
      ) {
        throw new Error(
          `${field}.material: materials[${primitive.material}].alphaMode cannot be BLEND`,
        );
      }
    }
    let count: number | undefined;
    for (const semantic of ["TRANSLATION", "ROTATION", "SCALE"]) {
      if (!attributes.has(semantic)) continue;
      const ref = attributes.at(semantic);
      const index = ref.integer(0, (json.accessors?.length ?? 0) - 1);
      const accessor = json.accessors![index]!;
      const rotation = semantic === "ROTATION";
      const float = accessor.componentType === 5126 && !accessor.normalized;
      const signed = [5120, 5122].includes(accessor.componentType) && accessor.normalized;
      if (accessor.type !== (rotation ? "VEC4" : "VEC3") || !(float || (rotation && signed))) {
        ref.fail(`invalid type or normalization in accessors[${index}]`);
      }
      count ??= accessor.count;
      if (accessor.count !== count)
        ref.fail(`accessors[${index}].count must be ${count}, got ${accessor.count}`);
      checks.push({ field: where + "." + semantic, semantic, index });
    }
    if (count === undefined) attributes.fail("expected at least one instance attribute");
  }
  return (root: Root) => {
    const accessors = root.listAccessors();
    for (const { field, semantic, index } of checks) {
      const accessor = accessors[index]!;
      const value: number[] = [];
      for (let i = 0; i < accessor.getCount(); i++) {
        accessor.getElement(i, value);
        const location = `${field}[${i}]`;
        if (!value.every(Number.isFinite)) throw new Error(`${location}: non-finite transform`);
        if (semantic === "SCALE" && value[0]! * value[1]! * value[2]! <= 0) {
          throw new Error(`${location}: singular or reflected instance`);
        }
        if (semantic === "ROTATION") {
          const tolerance = accessor.getComponentType() === 5120 ? 1 / 127 : 0.0001;
          if (Math.abs(Math.hypot(...value) - 1) > tolerance)
            throw new Error(`${location}: expected a unit quaternion`);
        }
      }
    }
  };
}
