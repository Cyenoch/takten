import {
  Box3,
  Matrix4,
  SkinnedMesh,
  Sphere,
  Vector3,
  Vector4,
  type Mesh,
  type Object3D,
} from "three";
import { worldError } from "./visibility";

interface JointBound {
  index: number;
  sphere: Sphere;
  morphScale: number;
}

interface BindBounds {
  base: Sphere;
  joints: JointBound[];
  deltas: number[];
}

// Two nodes may share geometry and use different skins. Only clones of the same
// binding share these immutable envelopes, never their live bounds.
const bindings = new WeakMap<Object3D, BindBounds>();
const point = new Vector3();
const center = new Vector4();
const matrix = new Matrix4();
const posed = new Sphere();

export function prepareModelBounds(mesh: Mesh) {
  if (!(mesh instanceof SkinnedMesh) && !mesh.morphTargetInfluences) return;
  const { geometry } = mesh;
  const positions = geometry.getAttribute("position");
  // GLTFLoader supplies relative targets. Their weights can be negative or exceed one.
  const deltas = (geometry.morphAttributes.position ?? []).map((target) => {
    let max = 0;
    for (let i = 0; i < target.count; i++)
      max = Math.max(max, point.fromBufferAttribute(target, i).lengthSq());
    return Math.sqrt(max);
  });
  const base = new Sphere();
  const joints: JointBound[] = [];
  if (mesh instanceof SkinnedMesh) {
    const indices = geometry.getAttribute("skinIndex");
    const weights = geometry.getAttribute("skinWeight");
    const bind = mesh.skeleton.boneInverses.map((inverse, index) => {
      const transform = new Matrix4().multiplyMatrices(inverse, mesh.bindMatrix);
      return { index, transform, sphere: new Sphere(), morphScale: worldError(transform, 1) };
    });
    for (let i = 0; i < positions.count; i++) {
      for (let slot = 0; slot < weights.itemSize; slot++) {
        if (!weights.getComponent(i, slot)) continue;
        const index = indices.getComponent(i, slot);
        const joint = bind[index];
        if (!joint) throw new Error(mesh.name + " vertex " + i + ": missing skin joint " + index);
        joint.sphere.expandByPoint(
          point.fromBufferAttribute(positions, i).applyMatrix4(joint.transform),
        );
      }
    }
    for (const { index, sphere, morphScale } of bind)
      if (!sphere.isEmpty()) joints.push({ index, sphere, morphScale });
  } else {
    for (let i = 0; i < positions.count; i++)
      base.expandByPoint(point.fromBufferAttribute(positions, i));
  }
  bindings.set(mesh, { base, joints, deltas });
}

export function cloneModelBounds(original: Object3D, clone: Object3D) {
  const bounds = bindings.get(original);
  if (bounds) bindings.set(clone, bounds);
}

/** Three's Frustum and Box3 use object-local bounds before shared geometry bounds. */
export function updateModelBounds(
  mesh: Mesh & { boundingBox?: Box3 | null; boundingSphere?: Sphere | null },
) {
  const bounds = bindings.get(mesh);
  if (!bounds) return;
  const sphere = (mesh.boundingSphere ??= new Sphere());
  let displacement = 0;
  for (let i = 0; i < bounds.deltas.length; i++)
    displacement += Math.abs(mesh.morphTargetInfluences![i]!) * bounds.deltas[i]!;
  if (mesh instanceof SkinnedMesh) {
    // Skinning blends the transformed points with normalized weights. A sphere
    // enclosing every joint's influence also encloses their convex combinations.
    sphere.makeEmpty();
    for (const joint of bounds.joints) {
      matrix.multiplyMatrices(
        mesh.bindMatrixInverse,
        mesh.skeleton.bones[joint.index]!.matrixWorld,
      );
      // Skinning uses xyz directly, even when a zero scale makes the inverse bind singular.
      posed.center.copy(center.copy(joint.sphere.center).applyMatrix4(matrix));
      posed.radius = worldError(matrix, joint.sphere.radius + displacement * joint.morphScale);
      sphere.union(posed);
    }
  } else {
    sphere.copy(bounds.base);
    sphere.radius += displacement;
  }
  const box = (mesh.boundingBox ??= new Box3());
  sphere.getBoundingBox(box);
}
