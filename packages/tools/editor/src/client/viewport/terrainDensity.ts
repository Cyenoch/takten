import { terrainDensity, type TerrainField } from "@takten/graphics3d";
import type { TerrainStroke } from "@takten/graphics3d/authoring";
import { scatterSurface } from "@takten/procgen";
import {
  ConeGeometry,
  Float32BufferAttribute,
  InstancedMesh,
  MeshBasicMaterial,
  Object3D,
  type Group,
  type Mesh,
} from "three";

type Bounds = NonNullable<TerrainStroke["bounds"]>;
const spacing = 0.5;

// Bound the visible patch on large surveys while keeping the same local lattice.
function interval(start: number, end: number, cells: number, span: number, hit?: number) {
  const low = (start / cells - 0.5) * span;
  const high = (end / cells - 0.5) * span;
  const reach = 64 * spacing;
  if (high - low <= 2 * reach) return [low, high] as const;
  const center = Math.round(hit ?? (low + high) / 2);
  return [Math.max(low, center - reach), Math.min(high, center + reach)] as const;
}

function sprout() {
  const geometry = new ConeGeometry(0.095, 0.38, 5).translate(0, 0.19, 0);
  const positions = geometry.getAttribute("position");
  const colors: number[] = [];
  for (let i = 0; i < positions.count; i++) {
    if (positions.getY(i) > 0.1) colors.push(0.74, 1, 0.32);
    else colors.push(0.003, 0.042, 0.029);
  }
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  return geometry;
}

/** Use one local placement buffer per visible occurrence. A camera or parent move only changes its matrix. */
export class TerrainDensityPreview {
  private readonly geometry = sprout();
  private readonly material = new MeshBasicMaterial({ vertexColors: true, toneMapped: false });
  private readonly marker = new Object3D();
  private readonly batches = new Map<Mesh, { key: string; mesh: InstancedMesh }>();
  private readonly used = new Set<Mesh>();
  private field?: TerrainField;
  private plant?: ReturnType<typeof scatterSurface>;
  private focus?: { x: number; z: number };

  begin(field: TerrainField, hit?: { x: number; z: number }) {
    this.used.clear();
    if (hit) this.focus = hit;
    if (this.field === field) return;
    this.field = field;
    this.plant = scatterSurface({
      surface: field,
      density: terrainDensity(field),
      seed: 430,
      spacing,
      scale: [0.8, 1.2],
    });
    for (const batch of this.batches.values()) batch.key = "";
  }

  show(group: Group, root: Mesh, bounds: Bounds) {
    const { columns, rows, width, depth } = this.field!;
    const [x, endX] = interval(bounds.x, bounds.endX || columns, columns, width, this.focus?.x);
    const [z, endZ] = interval(bounds.z, bounds.endZ || rows, rows, depth, this.focus?.z);
    if (x >= endX || z >= endZ) return;
    const key = [x, z, endX, endZ].join("/");
    let batch = this.batches.get(root);
    if (batch?.key !== key) {
      const poses = this.plant!({ x, y: z, width: endX - x, height: endZ - z });
      if (!batch || batch.mesh.instanceMatrix.count < poses.length) {
        if (batch) this.release(root, batch.mesh);
        const mesh = new InstancedMesh(
          this.geometry,
          this.material,
          Math.max(16, poses.length * 2),
        );
        mesh.matrixAutoUpdate = false;
        mesh.frustumCulled = false;
        batch = { key, mesh };
        this.batches.set(root, batch);
      }
      batch.key = key;
      batch.mesh.count = poses.length;
      const { marker } = this;
      for (const [i, pose] of poses.entries()) {
        marker.position.copy(pose);
        marker.quaternion.set(pose.qx, pose.qy, pose.qz, pose.qw);
        marker.scale.setScalar(pose.scaleX);
        marker.updateMatrix();
        batch.mesh.setMatrixAt(i, marker.matrix);
      }
      batch.mesh.instanceMatrix.needsUpdate = true;
    }
    this.used.add(root);
    batch.mesh.matrix.copy(root.matrixWorld);
    if (batch.mesh.count && batch.mesh.parent !== group) group.add(batch.mesh);
    if (!batch.mesh.count) batch.mesh.removeFromParent();
  }

  end() {
    for (const [root, { mesh }] of this.batches) if (!this.used.has(root)) this.release(root, mesh);
  }

  private release(root: Mesh, mesh: InstancedMesh) {
    mesh.removeFromParent();
    mesh.dispose();
    this.batches.delete(root);
  }

  dispose() {
    for (const [root, { mesh }] of this.batches) this.release(root, mesh);
    this.geometry.dispose();
    this.material.dispose();
  }
}
