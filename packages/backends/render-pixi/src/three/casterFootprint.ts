import {
  Box3,
  BatchedMesh,
  InstancedMesh,
  Matrix4,
  SkinnedMesh,
  type MeshStandardMaterial,
  type OrthographicCamera,
  type PerspectiveCamera,
} from "three";
import type { Caster } from "./casterInputs";
import { crowds } from "./crowd";
import { foliageMeshes } from "./landscape";

const box = new Box3();
const modelView = new Matrix4();
const instance = new Matrix4();
const transform = new Matrix4();

// Bound each affine dot product before cancellation, including translations in opposite directions.
function magnitude(matrix: Matrix4, extent: number) {
  const m = matrix.elements;
  const offset = Math.max(Math.abs(m[12]), Math.abs(m[13]), Math.abs(m[14]));
  return offset + 3 * extent * matrix.getMaxScaleOnAxis();
}

/** Only the previous moving geometry can have overwritten the stationary depth. */
export function casterFootprint(
  pixels: Box3,
  moving: readonly Caster[],
  camera: PerspectiveCamera | OrthographicCamera,
  size: number,
) {
  pixels.makeEmpty();
  for (const { mesh } of moving) {
    const { geometry, material } = mesh;
    if (
      !mesh.frustumCulled ||
      mesh instanceof SkinnedMesh ||
      crowds.has(mesh) ||
      mesh.morphTargetInfluences ||
      Array.isArray(material) ||
      (material as MeshStandardMaterial).displacementMap ||
      (material as MeshStandardMaterial).wireframe ||
      (mesh instanceof InstancedMesh && !mesh.userData.sourceGeometry)
    ) {
      pixels.min.set(0, 0, 0);
      pixels.max.set(size, size, 0);
      return;
    }
    // Native multi-draw stores each member's transform outside the vertex buffer.
    const source = mesh instanceof BatchedMesh ? mesh : geometry;
    if (!source.boundingBox) source.computeBoundingBox();
    const { min, max } = source.boundingBox!;
    const padding = foliageMeshes.get(mesh)?.profile.padding ?? 0;
    const extent = Math.max(-min.x, -min.y, -min.z, max.x, max.y, max.z);
    modelView.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
    const count = mesh instanceof InstancedMesh ? mesh.count : 1;
    for (let i = 0; i < count; i++) {
      transform.copy(modelView);
      let local = extent;
      if (mesh instanceof InstancedMesh) {
        mesh.getMatrixAt(i, instance);
        transform.multiply(instance);
        local = magnitude(instance, extent);
      }
      // Clipping before perspective division also covers a box straddling the light.
      box.copy(source.boundingBox!).applyMatrix4(transform);
      // WebGL rounds the instance and model-view products separately. A narrow spot can
      // magnify even submillimetre differences into many texels at a distant origin.
      box.expandByScalar(padding + magnitude(modelView, local) * 16 * 2 ** -24);
      box.max.z = Math.min(box.max.z, -camera.near);
      box.min.z = Math.max(box.min.z, -camera.far);
      if (box.isEmpty()) continue;
      box.applyMatrix4(camera.projectionMatrix);
      if (box.max.x < -1 || box.max.y < -1 || box.min.x > 1 || box.min.y > 1) continue;
      pixels.union(box);
    }
  }
  if (pixels.isEmpty()) return;
  // Round outward with a guard texel for rasterization and floating point precision.
  pixels.min
    .addScalar(1)
    .multiplyScalar(size / 2)
    .floor()
    .addScalar(-1)
    .clampScalar(0, size);
  pixels.max
    .addScalar(1)
    .multiplyScalar(size / 2)
    .ceil()
    .addScalar(1)
    .clampScalar(0, size);
  pixels.min.z = pixels.max.z = 0;
}
