import type { EntityId } from "@takten/ecs";
import type { Pose3D, Vec3 } from "@takten/math";
import type { GeometryShape3D, PhysicsDebug3D } from "@takten/physics3d";
import {
  BoxGeometry,
  BufferGeometry,
  CapsuleGeometry,
  Color,
  CylinderGeometry,
  EdgesGeometry,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  SphereGeometry,
  Vector3,
  WireframeGeometry,
} from "three";
import { ConvexGeometry } from "three/addons/geometries/ConvexGeometry.js";

export type Shape = PhysicsDebug3D["colliders"][number]["collider"];
export const ink = {
  solid: 0x59e5ad,
  sensor: 0xc197ff,
  asleep: 0x91a4bd,
  joint: 0x65cfff,
  contact: 0xff625e,
  selected: 0xffbb55,
  preview: 0xffdf57,
};

function surface(shape: GeometryShape3D) {
  if (shape.kind === "hull") {
    const points = [];
    for (let i = 0; i < shape.vertices.length; i += 3)
      points.push(new Vector3().fromArray(shape.vertices, i));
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

function outline(c: Shape, geometry: GeometryShape3D | undefined) {
  let mesh;
  switch (c.shape) {
    case "box":
      mesh = new BoxGeometry(2 * c.hx, 2 * c.hy, 2 * c.hz);
      break;
    case "sphere":
      mesh = new SphereGeometry(c.radius, 16, 10);
      break;
    case "capsule":
      mesh = new CapsuleGeometry(c.radius, 2 * c.halfHeight, 5, 16);
      break;
    case "cylinder":
      mesh = new CylinderGeometry(c.radius, c.radius, 2 * c.halfHeight, 16);
      break;
    default:
      if (!geometry) return;
      mesh = surface(geometry);
  }
  const edges =
    geometry && geometry.kind !== "hull" ? new WireframeGeometry(mesh) : new EdgesGeometry(mesh);
  mesh.dispose();
  return edges;
}

function lines(geometry: BufferGeometry, vertexColors = false) {
  const object = new LineSegments(
    geometry,
    new LineBasicMaterial({
      vertexColors,
      depthWrite: false,
      depthTest: false,
      toneMapped: false,
      transparent: true,
    }),
  );
  object.renderOrder = 900;
  return object;
}

function release(object: ReturnType<typeof lines>) {
  object.removeFromParent();
  object.geometry.dispose();
  object.material.dispose();
}

/** One viewport owns the GPU buffers. Keep unchanged meshes across steps and camera passes. */
export class PhysicsShapes {
  readonly group = new Group();
  private readonly outlines = new Map<
    EntityId,
    {
      key: string;
      geometry: GeometryShape3D | undefined;
      object: ReturnType<typeof lines>;
    }
  >();
  private readonly used = new Set<EntityId>();
  private readonly marks = lines(new BufferGeometry(), true);
  private readonly points: number[] = [];
  private readonly colors: number[] = [];

  shape(entity: EntityId, pose: Pose3D, c: Shape, color: number, geometry?: GeometryShape3D) {
    const key = [c.shape, c.hx, c.hy, c.hz, c.radius, c.halfHeight].join("/");
    let item = this.outlines.get(entity);
    if (!item || item.key !== key || item.geometry !== geometry) {
      const edges = outline(c, geometry);
      if (!edges) return;
      if (item) release(item.object);
      item = { key, geometry, object: lines(edges) };
      this.outlines.set(entity, item);
      this.group.add(item.object);
    }
    this.used.add(entity);
    item.object.position.copy(pose);
    item.object.quaternion.set(pose.qx, pose.qy, pose.qz, pose.qw).normalize();
    item.object.material.color.setHex(color);
    return item.object;
  }

  line(a: Vec3, b: Vec3, color: number) {
    this.points.push(a.x, a.y, a.z, b.x, b.y, b.z);
    const { r, g, b: blue } = new Color(color);
    this.colors.push(r, g, blue, r, g, blue);
  }

  mark(point: Vec3, color: number, size = 0.075) {
    for (const axis of ["x", "y", "z"] as const)
      this.line(
        { ...point, [axis]: point[axis] - size },
        { ...point, [axis]: point[axis] + size },
        color,
      );
  }

  joint(a: Vec3, b: Vec3, color: number) {
    this.line(a, b, color);
    this.mark(a, color, 0.12);
    this.mark(b, color);
  }

  finish() {
    for (const [id, { object }] of this.outlines) {
      if (this.used.has(id)) continue;
      release(object);
      this.outlines.delete(id);
    }
    this.used.clear();
    const { geometry } = this.marks;
    if (this.points.length) {
      if ((geometry.getAttribute("position")?.count ?? 0) * 3 < this.points.length) {
        geometry.dispose();
        for (const name of ["position", "color"])
          geometry.setAttribute(
            name,
            new Float32BufferAttribute(new Float32Array(this.points.length), 3),
          );
      }
      for (const [name, data] of [
        ["position", this.points],
        ["color", this.colors],
      ] as const) {
        const attribute = geometry.getAttribute(name);
        attribute.array.set(data);
        attribute.needsUpdate = true;
      }
      geometry.setDrawRange(0, this.points.length / 3);
      this.marks.frustumCulled = false;
      this.group.add(this.marks);
      this.points.length = this.colors.length = 0;
    } else this.marks.removeFromParent();
  }

  dispose() {
    this.group.removeFromParent();
    for (const { object } of this.outlines.values()) release(object);
    this.outlines.clear();
    release(this.marks);
  }
}
