import {
  ColorUtils,
  Document,
  NodeIO,
  type Node,
  type Skin,
  type GLTF,
  type TypedArray,
} from "@gltf-transform/core";
import { KHRMaterialsEmissiveStrength } from "@gltf-transform/extensions";
import { composePageRgba, maxRectsPacker, sharpImageBackend } from "@takten/atlas/plugin";
import { affine3D, type Affine3D } from "@takten/math";
import { VoxelLimitError, type VoxelMesh } from "@takten/voxel/mesh";
import { gltfAffine } from "./gltfGeometry";
import { measureVoxelGlb } from "./voxelCost";
import type { VoxelBinding } from "./voxelRig";

async function atlas(mesh: VoxelMesh) {
  const pages = maxRectsPacker.pack(mesh.charts, {
    maxWidth: 2048,
    maxHeight: 2048,
    padding: 0,
    extrude: 1,
    powerOfTwo: false,
    heuristic: "best-short-side",
  });
  if (pages.length !== 1) throw new VoxelLimitError("texture pages", pages.length, 1);
  const { width, height, rects } = pages[0]!;
  const byId = new Map(rects.map((r) => [r.id, r]));
  const placements = mesh.charts.map((chart) => byId.get(chart.id)!);
  function encode(palette?: number[][]) {
    const charts = mesh.charts.map((chart, index) => {
      if (!palette) return { ...placements[index]!, data: chart.data };
      const data = new Uint8Array(chart.data.length);
      for (const [i, role] of chart.finishes!.entries()) data.set(palette[role]!, 4 * i);
      return { ...placements[index]!, data };
    });
    return sharpImageBackend.encode(composePageRgba(width, height, charts, 1), width, height, {
      format: "png",
      lossless: true,
      quality: 100,
      palette: false,
    });
  }
  const used = new Set<number>();
  for (const chart of mesh.charts)
    if (chart.finishes) for (const id of chart.finishes) used.add(id);
  const finishes = Array.from(used, (id) => mesh.materials[id]!);
  const packed = finishes.some((m) => m.roughness !== 1 || m.metalness !== 0);
  const strength = Math.max(
    0,
    ...finishes.filter((m) => m.emissive !== "#000000").map((m) => m.emissiveIntensity),
  );
  const png = await encode();
  const metallicRoughness = packed
    ? await encode(
        mesh.materials.map((m) => [
          255,
          Math.round(m.roughness * 255),
          Math.round(m.metalness * 255),
          255,
        ]),
      )
    : undefined;
  // One shared glTF strength scales the atlas. Attenuate each swatch in linear light.
  const emission =
    strength > 0
      ? await encode(
          mesh.materials.map((m) => {
            const linear = ColorUtils.hexToFactor(
              Number.parseInt(m.emissive.slice(1), 16),
              [0, 0, 0],
            );
            const scaled = linear.map(
              (value) => value * (m.emissiveIntensity / Math.max(1, strength)),
            );
            const rgb = ColorUtils.convertLinearToSRGB(scaled, scaled);
            return [...rgb.map((value) => Math.round(value * 255)), 255];
          }),
        )
      : undefined;
  const uvs = new Float32Array(mesh.uvs.length);
  for (const patch of mesh.patches) {
    const rect = placements[patch.chart]!;
    for (let i = patch.firstVertex; i < patch.firstVertex + patch.vertexCount; i++) {
      uvs[i * 2] = (rect.x + mesh.uvs[i * 2]! * rect.width) / width;
      uvs[i * 2 + 1] = (rect.y + mesh.uvs[i * 2 + 1]! * rect.height) / height;
    }
  }
  return { png, metallicRoughness, emission, strength, uvs, width, height };
}

function rebase(values: Float32Array, inverse: Affine3D) {
  const p = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < values.length; i += 3) {
    p.x = values[i]!;
    p.y = values[i + 1]!;
    p.z = values[i + 2]!;
    affine3D.transformPoint(p, inverse, p);
    values[i] = p.x;
    values[i + 1] = p.y;
    values[i + 2] = p.z;
  }
}

// A valid grid can still collapse in float32 after subtracting a distant rigid pivot.
function checkWinding(
  id: string,
  positions: Float32Array,
  normals: Float32Array,
  indices: Uint16Array | Uint32Array,
) {
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]! * 3,
      b = indices[i + 1]! * 3,
      c = indices[i + 2]! * 3;
    const ux = positions[b]! - positions[a]!,
      uy = positions[b + 1]! - positions[a + 1]!,
      uz = positions[b + 2]! - positions[a + 2]!;
    const vx = positions[c]! - positions[a]!,
      vy = positions[c + 1]! - positions[a + 1]!,
      vz = positions[c + 2]! - positions[a + 2]!;
    const area =
      (uy * vz - uz * vy) * normals[a]! +
      (uz * vx - ux * vz) * normals[a + 1]! +
      (ux * vy - uy * vx) * normals[a + 2]!;
    if (!Number.isFinite(area) || area <= 0)
      throw new Error(`rig.joints.${id}.pivot: collapsed or inverted float32 triangle ${i / 3}`);
  }
}

function matrix(m: Affine3D) {
  return [
    m.m00,
    m.m10,
    m.m20,
    0,
    m.m01,
    m.m11,
    m.m21,
    0,
    m.m02,
    m.m12,
    m.m22,
    0,
    m.m03,
    m.m13,
    m.m23,
    1,
  ];
}

// Validate stored float32 positions in model space. A whole part can shift
// without collapsing a triangle, including with a single full-weight joint.
function checkRest(
  original: Float32Array,
  stored: Float32Array,
  nodes: readonly Node[],
  binding?: { skin: Skin; slots: Uint8Array },
) {
  const tolerance = 0.0001;
  const inverse = binding?.skin.getInverseBindMatrices();
  const transforms = nodes.map((node, slot) => {
    const world = gltfAffine(node.getWorldMatrix());
    return inverse
      ? affine3D.multiply(world, world, gltfAffine(inverse.getElement(slot, [] as number[])))
      : world;
  });
  const restored = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < stored.length; i += 3) {
    const slot = binding ? binding.slots[(i / 3) * 4]! : 0;
    const x = original[i]!,
      y = original[i + 1]!,
      z = original[i + 2]!;
    affine3D.transformPoint(restored, transforms[slot]!, {
      x: stored[i]!,
      y: stored[i + 1]!,
      z: stored[i + 2]!,
    });
    const error = Math.hypot(restored.x - x, restored.y - y, restored.z - z);
    if (!Number.isFinite(error) || error > tolerance) {
      const field = inverse ? "inverse bind" : "local position";
      throw new Error(
        `rig.joints.${nodes[slot]!.getName()}.pivot: float32 ${field} moves rest vertex ${i / 3} [${x}, ${y}, ${z}] by ${error} m (limit ${tolerance} m)`,
      );
    }
  }
}

export async function encodeVoxel(mesh: VoxelMesh, rig?: VoxelBinding) {
  const { png, metallicRoughness, emission, strength, uvs, width, height } = await atlas(mesh);
  const doc = new Document();
  const scene = doc.createScene("Model");
  doc.getRoot().setDefaultScene(scene);
  const buffer = doc.createBuffer();
  const accessor = (type: GLTF.AccessorType, data: TypedArray) =>
    doc.createAccessor("", buffer).setType(type).setArray(data);
  const texture = (bytes: Uint8Array) =>
    doc.createTexture().setMimeType("image/png").setImage(bytes);
  const material = doc
    .createMaterial("Surface")
    .setMetallicFactor(metallicRoughness ? 1 : 0)
    .setRoughnessFactor(1)
    .setBaseColorTexture(texture(png));
  if (metallicRoughness) material.setMetallicRoughnessTexture(texture(metallicRoughness));
  if (emission) {
    material.setEmissiveTexture(texture(emission)).setEmissiveFactor([1, 1, 1]);
    if (strength > 1) {
      const extension = doc.createExtension(KHRMaterialsEmissiveStrength);
      material.setExtension(
        KHRMaterialsEmissiveStrength.EXTENSION_NAME,
        extension.createEmissiveStrength().setEmissiveStrength(strength),
      );
    }
  }
  for (const info of [
    material.getBaseColorTextureInfo(),
    material.getMetallicRoughnessTextureInfo(),
    material.getEmissiveTextureInfo(),
  ])
    info?.setMinFilter(9728).setMagFilter(9728).setWrapS(33071).setWrapT(33071);
  const nodes = new Map<string, Node>();
  for (const joint of rig?.joints ?? []) {
    const node = doc
      .createNode(joint.id)
      .setRotation(joint.local.rotation)
      .setTranslation(joint.local.translation);
    nodes.set(joint.id, node);
    const parent = joint.parent ? nodes.get(joint.parent)! : scene;
    parent.addChild(node);
  }
  const skinned = rig?.kind === "skeleton";
  const joints = skinned ? new Uint8Array(mesh.vertices * 4) : undefined;
  const weights = skinned ? new Uint8Array(mesh.vertices * 4) : undefined;
  if (joints && weights) {
    for (const patch of mesh.patches) {
      for (let i = patch.firstVertex; i < patch.firstVertex + patch.vertexCount; i++) {
        joints[i * 4] = patch.partition - 1;
        weights[i * 4] = 255;
      }
    }
  }
  let first = 0;
  while (first < mesh.patches.length) {
    const patch = mesh.patches[first]!;
    let last = first + 1;
    while (
      last < mesh.patches.length &&
      (skinned || mesh.patches[last]!.partition === patch.partition)
    )
      last++;
    const start = patch.firstVertex,
      end = mesh.patches[last]?.firstVertex ?? mesh.vertices;
    const positions = mesh.positions.slice(start * 3, end * 3);
    const normals = mesh.normals.slice(start * 3, end * 3);
    const range = mesh.indices.subarray(
      patch.firstIndex,
      mesh.patches[last]?.firstIndex ?? mesh.indices.length,
    );
    const indices =
      end - start <= 65535 ? new Uint16Array(range.length) : new Uint32Array(range.length);
    for (let i = 0; i < range.length; i++) indices[i] = range[i]! - start;
    const joint = rig?.kind === "parts" ? rig.joints[patch.partition - 1] : undefined;
    const node = joint ? nodes.get(joint.id)! : doc.createNode();
    if (joint) {
      rebase(positions, joint.inverse);
      rebase(normals, { ...joint.inverse, m03: 0, m13: 0, m23: 0 });
      checkWinding(joint.id, positions, normals, indices);
      checkRest(mesh.positions.subarray(start * 3, end * 3), positions, [node]);
    } else scene.addChild(node);
    const primitive = doc
      .createPrimitive()
      .setMaterial(material)
      .setIndices(accessor("SCALAR", indices))
      .setAttribute("POSITION", accessor("VEC3", positions))
      .setAttribute("NORMAL", accessor("VEC3", normals))
      .setAttribute("TEXCOORD_0", accessor("VEC2", uvs.subarray(start * 2, end * 2)));
    if (mesh.colors)
      primitive.setAttribute(
        "COLOR_0",
        accessor("VEC4", mesh.colors.subarray(start * 4, end * 4)).setNormalized(true),
      );
    if (skinned) {
      const skin = doc.createSkin().setSkeleton(nodes.get(rig.joints[0]!.id)!);
      for (const { id } of rig.joints) skin.addJoint(nodes.get(id)!);
      const matrices = new Float32Array(rig.joints.flatMap((j) => matrix(j.inverse)));
      skin.setInverseBindMatrices(accessor("MAT4", matrices));
      checkRest(mesh.positions, positions, skin.listJoints(), { skin, slots: joints! });
      node.setSkin(skin);
      primitive.setAttribute("JOINTS_0", accessor("VEC4", joints!));
      primitive.setAttribute("WEIGHTS_0", accessor("VEC4", weights!).setNormalized(true));
    }
    node.setMesh(doc.createMesh().addPrimitive(primitive));
    first = last;
  }
  const bytes = await new NodeIO()
    .registerExtensions([KHRMaterialsEmissiveStrength])
    .writeBinary(doc);
  const cost = await measureVoxelGlb(bytes, doc.getRoot());
  if (
    cost.triangles !== mesh.triangles ||
    cost.vertices !== mesh.vertices ||
    cost.textureWidth !== width ||
    cost.textureHeight !== height ||
    cost.pngBytes !==
      png.byteLength + (metallicRoughness?.byteLength ?? 0) + (emission?.byteLength ?? 0) ||
    cost.inverseBindBytes !== (skinned ? rig.joints.length * 64 : 0) ||
    cost.vertexBytes !== mesh.vertices * ((skinned ? 40 : 32) + (mesh.colors ? 4 : 0))
  ) {
    throw new Error("Voxel GLB geometry, binding or texture readback mismatch");
  }
  return {
    bytes,
    cost: {
      ...cost,
      rectangles: mesh.patches.length,
      charts: mesh.charts.length,
      faces: mesh.faces,
      contactFaces: mesh.contactFaces,
      nonManifoldVertices: mesh.nonManifoldVertices,
      inferredFaces: mesh.inferredFaces,
      changedSurfaceColors: mesh.changedSurfaceColors,
    },
    owners: mesh.owners,
  };
}
