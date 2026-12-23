import type { Node } from "@gltf-transform/core";
import type { InstancedMesh } from "@gltf-transform/extensions";
import type { CollisionRecipe } from "@takten/build/collision";
import { affine3D, type Affine3D } from "@takten/math";
import { evaluateVoxel } from "@takten/voxel";
import { meshVoxelSurface } from "@takten/voxel/mesh";
import { openModel } from "../models/compile";
import { voxelSource } from "../models/deliver";
import type { Check } from "./bake";

type Spatial = Exclude<CollisionRecipe, { kind: "mask" }>;

function basis(values: readonly number[]): Affine3D {
  return {
    m00: values[0]!,
    m01: values[1]!,
    m02: values[2]!,
    m03: values[3]!,
    m10: values[4]!,
    m11: values[5]!,
    m12: values[6]!,
    m13: values[7]!,
    m20: values[8]!,
    m21: values[9]!,
    m22: values[10]!,
    m23: values[11]!,
  };
}

function instance(group: InstancedMesh, index: number) {
  const [x, y, z] = group.getAttribute("TRANSLATION")?.getElement(index, []) ?? [0, 0, 0];
  const [qx, qy, qz, qw] = group.getAttribute("ROTATION")?.getElement(index, []) ?? [0, 0, 0, 1];
  const [scaleX, scaleY, scaleZ] = group.getAttribute("SCALE")?.getElement(index, []) ?? [1, 1, 1];
  return affine3D.fromTRS(
    affine3D.identity(),
    affine3D.normalizeRotation({
      x: x!,
      y: y!,
      z: z!,
      qx: qx!,
      qy: qy!,
      qz: qz!,
      qw: qw!,
      scaleX: scaleX!,
      scaleY: scaleY!,
      scaleZ: scaleZ!,
    }),
  );
}

function selectedNodes(members: Node[], selected?: readonly string[]) {
  if (!selected) return members;
  const paths = new Map<Node, string>();
  for (const node of members) {
    const parent = node.getParentNode();
    paths.set(node, (parent ? paths.get(parent) + "/" : "") + node.getName());
  }
  const selectedSet = new Set<Node>();
  for (const key of selected) {
    const matches = members.filter((node) => node.getName() === key || paths.get(node) === key);
    if (matches.length !== 1)
      throw new Error(
        `nodes: "${key}" matched ${matches.length} nodes. Select a unique ancestry path.`,
      );
    matches[0]!.traverse((node) => selectedSet.add(node));
  }
  return members.filter((node) => selectedSet.has(node));
}

export async function spatialMesh(recipe: Spatial, bytes: Uint8Array, check: Check) {
  const mapping = recipe.transform ? basis(recipe.transform) : affine3D.identity();
  const vertices: number[] = [];
  const indices: number[] = [];
  const sources: string[] = [];
  function append(
    where: string,
    matrix: Affine3D,
    count: number,
    position: (i: number) => number[],
    length: number,
    index: (i: number) => number,
  ) {
    check("inputVertices", vertices.length / 3 + count);
    check("inputTriangles", (indices.length + length) / 3);
    const reverse = affine3D.determinant(matrix) < 0;
    const start = vertices.length / 3;
    sources.push(where);
    for (let i = 0; i < count; i++) {
      const point = position(i);
      const v = { x: point[0]!, y: point[1]!, z: point[2]! };
      affine3D.transformPoint(v, matrix, v);
      vertices.push(v.x, v.y, v.z);
    }
    for (let i = 0; i < length; i += 3) {
      const a = index(i),
        b = index(i + 1),
        c = index(i + 2);
      indices.push(start + a, start + (reverse ? c : b), start + (reverse ? b : c));
    }
  }
  if (recipe.source.endsWith(".voxel")) {
    if (recipe.scene || recipe.nodes) throw new Error("Scene and node selectors require GLB");
    const doc = voxelSource(recipe.source, bytes);
    check("cells", doc.size[0] * doc.size[1] * doc.size[2]);
    const mesh = meshVoxelSurface(evaluateVoxel(doc));
    append(
      recipe.source,
      mapping,
      mesh.vertices,
      (i) => Array.from(mesh.positions.subarray(i * 3, i * 3 + 3)),
      mesh.indices.length,
      (i) => mesh.indices[i]!,
    );
  } else {
    if (!/\.glb$/i.test(recipe.source)) throw new Error("Select a rigid GLB or voxel proxy");
    const { root, scenes, defaultScene } = await openModel(bytes);
    const name = recipe.scene ?? defaultScene;
    const scene = root.listScenes()[scenes.indexOf(name)];
    if (!scene) throw new Error(`scene "${name}" not found`);
    const members: Node[] = [];
    scene.traverse((node) => members.push(node));
    const indicesByNode = new Map(root.listNodes().map((node, index) => [node, index]));
    const animated = new Set(
      root
        .listAnimations()
        .flatMap((clip) => clip.listChannels().map((channel) => channel.getTargetNode())),
    );
    for (const node of selectedNodes(members, recipe.nodes)) {
      const mesh = node.getMesh();
      if (!mesh) continue;
      const where = `${name}/nodes[${indicesByNode.get(node)}] ${node.getName()}`;
      for (let parent: Node | null = node; parent; parent = parent.getParentNode()) {
        if (animated.has(parent))
          throw new Error(
            `${where}: animated ancestry at ${parent.getName()}. Select a rigid proxy.`,
          );
      }
      if (node.getSkin() || mesh.listPrimitives().some((p) => p.listTargets().length))
        throw new Error(`${where}: skinned or morphed mesh. Select a rigid proxy.`);
      const m = node.getWorldMatrix();
      const world = basis([
        m[0],
        m[4],
        m[8],
        m[12],
        m[1],
        m[5],
        m[9],
        m[13],
        m[2],
        m[6],
        m[10],
        m[14],
      ]);
      affine3D.multiply(world, mapping, world);
      const group = node.getExtension<InstancedMesh>("EXT_mesh_gpu_instancing");
      const count = group?.listAttributes()[0]?.getCount() ?? 1;
      for (const [p, primitive] of mesh.listPrimitives().entries()) {
        const positions = primitive.getAttribute("POSITION")!;
        const elements = primitive.getIndices();
        const length = elements?.getCount() ?? positions.getCount();
        check("inputTriangles", (indices.length + length * count) / 3);
        // POSITION can be shared with unselected primitives. Keep accessor order
        // among referenced vertices and reuse the compact indices for all instances.
        const sourceIndices = elements?.getArray();
        const referenced = sourceIndices
          ? Array.from(new Set(sourceIndices)).sort((a, b) => a - b)
          : undefined;
        const vertexCount = referenced?.length ?? positions.getCount();
        check("inputVertices", vertices.length / 3 + vertexCount * count);
        const remap = new Map<number, number>();
        referenced?.forEach((index, compact) => remap.set(index, compact));
        const compactIndices = sourceIndices
          ? Uint32Array.from(sourceIndices, (index) => remap.get(index)!)
          : undefined;
        for (let i = 0; i < count; i++) {
          const frame = group
            ? affine3D.multiply(affine3D.identity(), world, instance(group, i))
            : world;
          try {
            append(
              `${where}/primitives[${p}]/instance[${i}]`,
              frame,
              vertexCount,
              (j) => positions.getElement(referenced?.[j] ?? j, []),
              length,
              (j) => compactIndices?.[j] ?? j,
            );
          } catch (error) {
            throw new Error(`${where}/primitives[${p}]: ${String(error)}`, { cause: error });
          }
        }
      }
    }
  }
  if (!indices.length) throw new Error("Selection contains no triangles");
  return { vertices: Float32Array.from(vertices), indices: Uint32Array.from(indices), sources };
}
