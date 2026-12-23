import type { MotionPose, MotionRig } from "@takten/animation/motion";
import type { Affine3D } from "@takten/math";
import { evaluateVoxel, type VoxelDocument } from "@takten/voxel";
import { meshVoxel } from "@takten/voxel/mesh";
import {
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  Group,
  Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  NearestFilter,
  Object3D,
  SkinnedMesh,
  SRGBColorSpace,
  Texture,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

export function matrix(m: Affine3D) {
  return new Matrix4().set(
    m.m00,
    m.m01,
    m.m02,
    m.m03,
    m.m10,
    m.m11,
    m.m12,
    m.m13,
    m.m20,
    m.m21,
    m.m22,
    m.m23,
    0,
    0,
    0,
    1,
  );
}

export interface MotionAsset {
  root: Object3D;
  apply(pose: MotionPose, rig: MotionRig, rest: MotionPose, part: string): void;
  dispose(): void;
}

function release(roots: Object3D[]) {
  const resources = new Set<{ dispose(): void }>();
  const bitmaps = new Set<ImageBitmap>();
  for (const root of roots)
    root.traverse((object) => {
      if (object instanceof SkinnedMesh) resources.add(object.skeleton);
      if (!("geometry" in object && "material" in object)) return;
      const { geometry, material } = object as Mesh;
      resources.add(geometry);
      for (const mat of Array.isArray(material) ? material : [material]) {
        resources.add(mat);
        for (const value of Object.values(mat))
          if (value instanceof Texture) {
            resources.add(value);
            if (typeof ImageBitmap !== "undefined" && value.image instanceof ImageBitmap)
              bitmaps.add(value.image);
          }
      }
    });
  for (const resource of resources) resource.dispose();
  for (const image of bitmaps) image.close();
}

export async function loadCharacter(
  data: ArrayBuffer,
  sceneIndex: number,
  signal: AbortSignal,
): Promise<MotionAsset> {
  signal.throwIfAborted();
  const gltf = await new GLTFLoader().parseAsync(data, "");
  const root = gltf.scenes[sceneIndex];
  const dispose = () => release(gltf.scenes);
  if (!root || signal.aborted) {
    dispose();
    signal.throwIfAborted();
    throw new Error("Missing GLB scene " + sceneIndex);
  }
  const byIndex = new Map<number, Object3D>();
  root.traverse((node) => {
    const index = gltf.parser.associations.get(node)?.nodes;
    if (index !== undefined) byIndex.set(index, node);
    if (node instanceof SkinnedMesh) node.frustumCulled = false;
  });
  return {
    root,
    dispose,
    apply(pose, rig) {
      if (rig.kind !== "imported") return;
      for (const [id, { index }] of Object.entries(rig.targets)) {
        const node = byIndex.get(index);
        if (!node) continue;
        const transform = pose.local[id]!;
        node.position.fromArray(transform.translation);
        node.quaternion.fromArray(transform.rotation);
        node.scale.fromArray(transform.scale);
        const weights = transform.weights;
        if (weights)
          for (const mesh of [node, ...node.children]) {
            if (mesh !== node && gltf.parser.associations.get(mesh)?.nodes !== undefined) continue;
            if (mesh instanceof Mesh && mesh.morphTargetInfluences)
              mesh.morphTargetInfluences.splice(0, weights.length, ...weights);
          }
      }
      root.updateMatrixWorld(true);
    },
  };
}

/** Use one partition per selectable part. Delivery can merge parts assigned to the same joint. */
export function voxelCharacter(doc: VoxelDocument): MotionAsset {
  const grid = evaluateVoxel(doc);
  const partitions = new Map(doc.order.map((id, i) => [id, i + 1]));
  const surface = meshVoxel(grid, { partitions });
  const materials = surface.charts.map((chart) => {
    const map = new DataTexture(chart.data, chart.width, chart.height);
    map.colorSpace = SRGBColorSpace;
    map.magFilter = map.minFilter = NearestFilter;
    map.needsUpdate = true;
    return new MeshStandardMaterial({ map, roughness: 1 });
  });
  const root = new Group();
  const meshes = new Map<string, Mesh<BufferGeometry, Material[]>>();
  const attributes = {
    position: new BufferAttribute(surface.positions, 3),
    normal: new BufferAttribute(surface.normals, 3),
    uv: new BufferAttribute(surface.uvs, 2),
  };
  const indices = new BufferAttribute(surface.indices, 1);
  for (const patch of surface.patches) {
    const id = doc.order[patch.partition - 1]!;
    let part = meshes.get(id);
    if (!part) {
      const geometry = new BufferGeometry();
      for (const [key, attr] of Object.entries(attributes)) geometry.setAttribute(key, attr);
      geometry.setIndex(indices);
      part = new Mesh(geometry, materials);
      part.matrixAutoUpdate = false;
      part.name = id;
      meshes.set(id, part);
      root.add(part);
    }
    part.geometry.addGroup(patch.firstIndex, (patch.vertexCount - 2) * 3, patch.chart);
  }
  const highlight = materials.map((material) => {
    const copy = material.clone();
    copy.emissive.setHex(0x3565ab);
    return copy;
  });
  return {
    root,
    apply(pose, rig, rest, selected) {
      if (rig.kind === "imported") return;
      for (const [id, object] of meshes) {
        const target = rig.bindings[id];
        object.material = id === selected ? highlight : materials;
        object.matrix.identity();
        if (target)
          object.matrix
            .copy(matrix(pose.world[target]!))
            .multiply(matrix(rest.world[target]!).invert());
      }
      root.updateMatrixWorld(true);
    },
    dispose() {
      for (const mesh of meshes.values()) mesh.geometry.dispose();
      for (const material of materials) {
        material.map!.dispose();
        material.dispose();
      }
      for (const material of highlight) material.dispose();
    },
  };
}
