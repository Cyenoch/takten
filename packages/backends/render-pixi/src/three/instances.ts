import type { EntityId, World } from "@takten/ecs";
import {
  DynamicDrawUsage,
  InstancedMesh,
  Mesh,
  SkinnedMesh,
  Vector3,
  type Matrix4,
  type Object3D,
  type Scene,
  type Sphere,
} from "three";
import type { ProgramBinding } from "./programs";
import type { SurfaceBinding } from "./materials";

export interface Drawable {
  readonly root: Object3D;
  readonly layer: number;
  readonly surface: SurfaceBinding | ProgramBinding | undefined;
  readonly billboard?: { width: number; height: number; angle?: number };
  readonly beamAxis?: Vector3;
  readonly targets?: readonly Mesh[];
  displacedBounds?: Sphere;
}

interface Member {
  readonly entity: EntityId;
  readonly mesh: Mesh;
  readonly draw: Drawable;
}

const x = new Vector3();
const y = new Vector3();
const z = new Vector3();

// Three's instance normal transform assumes orthogonal columns. Its face winding is shared by the draw.
export function hasShear(matrix: Matrix4): boolean {
  x.setFromMatrixColumn(matrix, 0).normalize();
  y.setFromMatrixColumn(matrix, 1).normalize();
  z.setFromMatrixColumn(matrix, 2).normalize();
  return Math.abs(x.dot(y)) > 1e-6 || Math.abs(x.dot(z)) > 1e-6 || Math.abs(y.dot(z)) > 1e-6;
}

function writeInstances(batch: InstancedMesh, members: Member[]): void {
  const attribute = batch.instanceMatrix;
  const entities: EntityId[] = batch.userData.entities;
  entities.length = members.length;
  let first = members.length;
  let last = -1;
  for (let index = 0; index < members.length; index++) {
    const { mesh, entity, draw } = members[index]!;
    draw.root.visible = false;
    entities[index] = entity;
    const matrix = mesh.matrixWorld;
    for (let j = 0; j < 16; j++) {
      if (attribute.array[index * 16 + j] === Math.fround(matrix.elements[j]!)) continue;
      batch.setMatrixAt(index, matrix);
      first = Math.min(first, index);
      last = index;
      break;
    }
  }
  if (last !== -1) {
    // A culled batch may span multiple updates before Three uploads it.
    const previous = attribute.updateRanges[0];
    const start = Math.min(first * 16, previous?.start ?? Infinity);
    const end = Math.max((last + 1) * 16, previous ? previous.start + previous.count : 0);
    attribute.clearUpdateRanges();
    attribute.addUpdateRange(start, end - start);
    attribute.needsUpdate = true;
  }
  if (last !== -1 || batch.count !== members.length || !batch.boundingSphere) {
    batch.count = members.length;
    batch.computeBoundingSphere();
  }
}

/** One set per World. A batch and all its members have the same per-view eligibility. */
export class Instances {
  private readonly groups = new Map<string, Member[]>();
  private readonly batches = new Map<string, InstancedMesh>();

  constructor(
    private readonly scene: Scene,
    private readonly world: World,
  ) {}

  beginFrame(): void {
    this.groups.clear();
  }

  add(entity: EntityId, draw: Drawable, mesh: Mesh | undefined, draws: Drawable[]): void {
    if (
      !mesh ||
      mesh instanceof InstancedMesh ||
      mesh instanceof SkinnedMesh ||
      mesh.morphTargetInfluences ||
      Array.isArray(mesh.material) ||
      mesh.material.transparent ||
      mesh.matrixWorld.determinant() <= 0 ||
      hasShear(mesh.matrixWorld)
    ) {
      draws.push(draw);
      return;
    }
    const key = [
      mesh.geometry.id,
      mesh.material.id,
      draw.layer,
      mesh.castShadow,
      mesh.receiveShadow,
    ].join("/");
    let group = this.groups.get(key);
    if (!group) this.groups.set(key, (group = []));
    group.push({ entity, mesh, draw });
  }

  finish(draws: Drawable[], onCreate: (mesh: InstancedMesh) => void): void {
    for (const [key, batch] of this.batches) {
      const count = this.groups.get(key)?.length ?? 0;
      if (count < 2 || count > batch.instanceMatrix.count) {
        batch.removeFromParent();
        batch.dispose();
        this.batches.delete(key);
      }
    }
    for (const [key, members] of this.groups) {
      const { mesh, draw } = members[0]!;
      if (members.length === 1) {
        draws.push(draw);
        continue;
      }
      let batch = this.batches.get(key);
      if (!batch) {
        batch = new InstancedMesh(mesh.geometry, mesh.material, members.length);
        batch.instanceMatrix.setUsage(DynamicDrawUsage);
        batch.castShadow = mesh.castShadow;
        batch.receiveShadow = mesh.receiveShadow;
        batch.userData = { world: this.world, entities: [] };
        onCreate(batch);
        this.scene.add(batch);
        this.batches.set(key, batch);
      }
      writeInstances(batch, members);
      batch.userData.modelInstance = draw.root.userData.modelInstance;
      draws.push({ root: batch, layer: draw.layer, surface: draw.surface });
    }
  }

  dispose(): void {
    for (const batch of this.batches.values()) {
      batch.removeFromParent();
      batch.dispose();
    }
    this.batches.clear();
    this.groups.clear();
  }
}
