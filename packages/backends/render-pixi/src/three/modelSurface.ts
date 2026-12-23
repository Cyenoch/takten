import { createModelSurface3D, type ModelSurfacePart3D } from "@takten/graphics3d";
import type { ModelSurface, ModelSurfaceOptions } from "@takten/render";
import { InstancedMesh, Matrix4, SkinnedMesh, Triangle, Vector3, type Mesh } from "three";

function capturePart(
  mesh: Mesh,
  primitive: number,
  instance: number,
  matrix: Matrix4,
): ModelSurfacePart3D {
  const { index, attributes } = mesh.geometry;
  const count = attributes.position!.count;
  const positions = new Float64Array(count * 3);
  const position = new Vector3();
  for (let i = 0; i < count; i++)
    mesh
      .getVertexPosition(i, position)
      .applyMatrix4(matrix)
      .toArray(positions, i * 3);
  const mirrored = matrix.determinant() < 0;
  const triangle = new Triangle();
  const normal = new Vector3();
  function read(face: number) {
    const first = face * 3;
    triangle.a.fromArray(positions, (index ? index.getX(first) : first) * 3);
    triangle.b.fromArray(positions, (index ? index.getX(first + 1) : first + 1) * 3);
    triangle.c.fromArray(positions, (index ? index.getX(first + 2) : first + 2) * 3);
    return triangle;
  }
  return {
    primitive,
    instance,
    triangles: (index?.count ?? count) / 3,
    area: (face) => read(face).getArea(),
    point(face, u, v) {
      const { a, b, c } = read(face);
      position
        .copy(a)
        .multiplyScalar(u)
        .addScaledVector(b, v)
        .addScaledVector(c, 1 - (u + v));
      triangle.getNormal(normal);
      if (mirrored) normal.negate();
      return {
        position: { x: position.x, y: position.y, z: position.z },
        normal: { x: normal.x, y: normal.y, z: normal.z },
      };
    },
  };
}

export interface SurfaceCapture {
  readonly pose: readonly number[];
  readonly slot: string | undefined;
  readonly space: ModelSurfaceOptions["space"];
  readonly weights: readonly number[] | undefined;
  readonly surface: ModelSurface;
}

export function captureSurface(
  binding: string,
  generation: symbol,
  meshes: readonly { mesh: Mesh; primitive: number }[],
  options: ModelSurfaceOptions,
  previous: SurfaceCapture | undefined,
): SurfaceCapture {
  const { slot, space, weights } = options;
  if (!meshes.length) throw new Error(`${binding}: missing model surface`);
  // Controller nodes are updated in place, so snapshot their deformation inputs.
  const pose: number[] = [];
  for (const { mesh } of meshes) {
    pose.push(...mesh.matrixWorld.elements);
    if (mesh.morphTargetInfluences) pose.push(...mesh.morphTargetInfluences);
    if (mesh instanceof SkinnedMesh)
      for (const bone of mesh.skeleton.bones) pose.push(...bone.matrixWorld.elements);
  }
  if (
    previous &&
    previous.slot === slot &&
    previous.space === space &&
    previous.weights?.length === weights?.length &&
    (!previous.weights || previous.weights.every((weight, i) => weight === weights![i])) &&
    pose.every((value, i) => value === previous.pose[i])
  )
    return previous;

  const parts: ModelSurfacePart3D[] = [];
  const matrix = new Matrix4();
  for (const { mesh, primitive } of meshes) {
    if (mesh instanceof InstancedMesh) {
      for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, matrix);
        parts.push(capturePart(mesh, primitive, i, matrix.premultiply(mesh.matrixWorld)));
      }
    } else {
      parts.push(capturePart(mesh, primitive, 0, mesh.matrixWorld));
    }
  }
  return {
    pose,
    slot,
    space,
    weights: weights && Array.from(weights),
    surface: createModelSurface3D(binding, generation, parts, weights),
  };
}
