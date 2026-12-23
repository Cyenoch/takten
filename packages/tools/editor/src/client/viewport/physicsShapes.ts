import type { EntityId } from "@takten/ecs";
import type { Pose3D, Vec3 } from "@takten/math";
import type { GeometryShape3D, PhysicsDebug3D } from "@takten/physics3d";
import {
  BufferGeometry,
  Color,
  EdgesGeometry,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  WireframeGeometry,
} from "three";
import { collisionSurface } from "@takten/build/collisionSurface";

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

function outline(c: Shape, geometry: GeometryShape3D | undefined) {
  const mesh = collisionSurface(c, geometry);
  if (!mesh) return;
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

export function reviewMesh(vertices: readonly number[], indices: readonly number[], color: number) {
  const mesh = new BufferGeometry();
  mesh.setAttribute("position", new Float32BufferAttribute(vertices, 3));
  mesh.setIndex([...indices]);
  const outline = lines(new WireframeGeometry(mesh));
  outline.renderOrder = 901;
  mesh.dispose();
  outline.material.color.setHex(color);
  return { outline, dispose: () => release(outline) };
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
