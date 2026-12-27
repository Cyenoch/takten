import { heightfieldMesh } from "@takten/math";
import type { GeometryShape3D, PhysicsDebug3D } from "@takten/physics3d";
import {
  BoxGeometry,
  BufferGeometry,
  CapsuleGeometry,
  CylinderGeometry,
  Float32BufferAttribute,
  Quaternion,
  SphereGeometry,
  Vector3,
} from "three";
import { ConvexGeometry } from "three/addons/geometries/ConvexGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

function box(hx: number, hy: number, hz: number) {
  return new BoxGeometry(2 * hx, 2 * hy, 2 * hz);
}

function cylinder(radius: number, halfHeight: number, segments: number) {
  return new CylinderGeometry(radius, radius, 2 * halfHeight, segments);
}

function surface(shape: GeometryShape3D, segments: number) {
  if (shape.kind === "compound") {
    const meshes = shape.parts.map((part) => {
      const mesh =
        part.shape === "box"
          ? box(part.hx, part.hy, part.hz)
          : cylinder(part.radius, part.halfHeight, segments);
      const rotation = new Quaternion(part.qx, part.qy, part.qz, part.qw);
      return mesh.applyQuaternion(rotation).translate(part.x, part.y, part.z);
    });
    try {
      return mergeGeometries(meshes);
    } finally {
      for (const mesh of meshes) mesh.dispose();
    }
  }
  if (shape.kind === "hull") {
    const vertices = shape.vertices;
    const points = [];
    for (let i = 0; i < vertices.length; i += 3) points.push(new Vector3().fromArray(vertices, i));
    return new ConvexGeometry(points);
  }
  const mesh = new BufferGeometry();
  if (shape.kind === "trimesh") {
    mesh.setAttribute("position", new Float32BufferAttribute(shape.vertices, 3));
    mesh.setIndex(Array.from(shape.indices));
    return mesh;
  }
  const { positions, indices } = heightfieldMesh(shape);
  mesh.setAttribute("position", new Float32BufferAttribute(positions, 3));
  mesh.setIndex(indices);
  return mesh;
}

export function collisionSurface(
  c: PhysicsDebug3D["colliders"][number]["collider"],
  geometry: GeometryShape3D | undefined,
  segments = 16,
) {
  let mesh;
  switch (c.shape) {
    case "box":
      mesh = box(c.hx, c.hy, c.hz);
      break;
    case "sphere":
      mesh = new SphereGeometry(c.radius, segments, Math.max(10, segments / 2));
      break;
    case "capsule":
      mesh = new CapsuleGeometry(c.radius, 2 * c.halfHeight, Math.max(5, segments / 4), segments);
      break;
    case "cylinder":
      mesh = cylinder(c.radius, c.halfHeight, segments);
      break;
    default:
      if (!geometry) return;
      mesh = surface(geometry, segments);
  }
  return mesh;
}
