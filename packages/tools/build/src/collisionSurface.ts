import type { GeometryShape3D, PhysicsDebug3D } from "@takten/physics3d";
import {
  BoxGeometry,
  BufferGeometry,
  CapsuleGeometry,
  CylinderGeometry,
  Float32BufferAttribute,
  SphereGeometry,
  Vector3,
} from "three";
import { ConvexGeometry } from "three/addons/geometries/ConvexGeometry.js";

function surface(shape: GeometryShape3D) {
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
  const { rows, columns, heights, width, depth } = shape;
  const vertices = [],
    indices = [];
  for (let x = 0; x <= columns; x++) {
    for (let z = 0; z <= rows; z++) {
      const i = x * (rows + 1) + z;
      vertices.push((x / columns - 0.5) * width, heights[i]!, (z / rows - 0.5) * depth);
      if (x < columns && z < rows)
        indices.push(i, i + 1, i + rows + 1, i + 1, i + rows + 2, i + rows + 1);
    }
  }
  mesh.setAttribute("position", new Float32BufferAttribute(vertices, 3));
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
      mesh = new BoxGeometry(2 * c.hx, 2 * c.hy, 2 * c.hz);
      break;
    case "sphere":
      mesh = new SphereGeometry(c.radius, segments, Math.max(10, segments / 2));
      break;
    case "capsule":
      mesh = new CapsuleGeometry(c.radius, 2 * c.halfHeight, Math.max(5, segments / 4), segments);
      break;
    case "cylinder":
      mesh = new CylinderGeometry(c.radius, c.radius, 2 * c.halfHeight, segments);
      break;
    default:
      if (!geometry) return;
      mesh = surface(geometry);
  }
  return mesh;
}
