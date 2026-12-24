import type { EntityId, World } from "@takten/ecs";
import {
  DoubleSide,
  InstancedMesh,
  Mesh,
  SkinnedMesh,
  Vector3,
  type Matrix4,
  type Camera,
  type Object3D,
  type Scene,
  type Sphere,
} from "three";
import type { BatchStats, PhysicalResourceLedger } from "@takten/render";
import type { ProgramBinding } from "./programs";
import type { SurfaceBinding, Surfaces } from "./materials";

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
  readonly world: World;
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
    if (batch.instanceColor && draw.surface && !("program" in draw.surface)) {
      const tint = draw.surface.material.color;
      const values = batch.instanceColor.array;
      const offset = 3 * index;
      if (
        values[offset] !== Math.fround(tint.r) ||
        values[offset + 1] !== Math.fround(tint.g) ||
        values[offset + 2] !== Math.fround(tint.b)
      ) {
        batch.setColorAt(index, tint);
        batch.instanceColor.needsUpdate = true;
      }
    }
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

interface Batch {
  mesh: InstancedMesh;
  id?: number;
  reallocations: number;
  lowFrames: number;
  lastFrame: number;
  uploads: number;
  submitted: number;
  initialized: boolean;
}

function fallback(mesh: Mesh, draw: Drawable) {
  if (mesh instanceof SkinnedMesh) return "skinning";
  if (mesh instanceof InstancedMesh) return "imported instances";
  if (mesh.morphTargetInfluences) return "morph targets";
  if (Array.isArray(mesh.material)) return "material groups";
  if (draw.surface && "program" in draw.surface) return "custom program";
  if (
    mesh.material.transparent &&
    mesh.material.side === DoubleSide &&
    !mesh.material.forceSinglePass
  )
    return "two-sided multipass";
  if (mesh.matrixWorld.determinant() <= 0) return "reflected or singular transform";
  if (hasShear(mesh.matrixWorld)) return "shear";
  return undefined;
}

function compatibility(mesh: Mesh, draw: Drawable) {
  if (Array.isArray(mesh.material))
    throw new Error("[render-pixi] material groups require individual submission");
  const surface = draw.surface;
  const material =
    surface && !("program" in surface) && mesh === draw.root && !mesh.material.transparent
      ? [surface.layout, mesh.material.opacity, mesh.material.alphaTest].join("/")
      : mesh.material.id;
  return [
    mesh.geometry.id,
    material,
    draw.layer,
    mesh.layers.mask,
    mesh.castShadow,
    mesh.receiveShadow,
  ].join("/");
}

/** Each set owns the buffers for one World or one ordered camera pass. */
export class Instances {
  private readonly groups = new Map<string, Member[]>();
  private readonly batches = new Map<string, Batch>();
  private readonly separate: { draw: Drawable; reason: string }[] = [];
  private readonly fallbackDraws = new Map<Object3D, number>();
  private frame = 0;
  constructor(
    private readonly scene: Scene,
    private readonly ledger?: PhysicalResourceLedger,
  ) {}

  beginFrame(frame: number) {
    this.frame = frame;
    this.groups.clear();
    this.separate.length = 0;
    this.fallbackDraws.clear();
    for (const { mesh } of this.batches.values()) mesh.visible = false;
  }

  add(entity: EntityId, draw: Drawable, mesh: Mesh | undefined, draws: Drawable[]): void {
    if (!mesh || (!Array.isArray(mesh.material) && mesh.material.transparent)) {
      draws.push(draw);
      if (!mesh) {
        let skinned = false;
        draw.root.traverseVisible((part) => {
          if (part instanceof SkinnedMesh) skinned = true;
        });
        this.separate.push({ draw, reason: skinned ? "skinning" : "posed or multipart model" });
      } else if (draw.root !== mesh) {
        this.separate.push({ draw, reason: fallback(mesh, draw) ?? "model hierarchy" });
      }
      return;
    }
    const reason = fallback(mesh, draw);
    if (reason) {
      this.separate.push({ draw, reason });
      draws.push(draw);
      return;
    }
    const key = compatibility(mesh, draw);
    let group = this.groups.get(key);
    if (!group) this.groups.set(key, (group = []));
    group.push({ entity, mesh, draw, world: draw.root.userData.world });
  }

  /** Assign explicit order before collapsing runs. A separate mesh, even in another
   * World or model, is a barrier between otherwise compatible instances. */
  transparent(
    draws: readonly Drawable[],
    camera: Camera,
    game: World,
    originalOrder: Map<Mesh, number>,
    inView: (mesh: Mesh) => boolean,
  ) {
    const ordered: (Member & { depth: number; order: number; reason?: string })[] = [];
    for (const draw of draws) {
      const { root } = draw;
      if (!root.visible) continue;
      root.traverseVisible((mesh) => {
        if (!(mesh instanceof Mesh)) return;
        const blended = Array.isArray(mesh.material)
          ? mesh.material.some((m) => m.transparent && m.visible)
          : mesh.material.transparent && mesh.material.visible;
        if (!blended || !inView(mesh)) return;
        const { entity, world } = root.userData;
        const reason = !world
          ? "effect"
          : (fallback(mesh, draw) ?? (root !== mesh ? "model hierarchy" : undefined));
        if (!originalOrder.has(mesh)) originalOrder.set(mesh, mesh.renderOrder);
        if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
        const depth = z
          .copy(mesh.geometry.boundingSphere!.center)
          .applyMatrix4(mesh.matrixWorld)
          .applyMatrix4(camera.matrixWorldInverse).z;
        ordered.push({ draw, mesh, entity, world, depth, order: originalOrder.get(mesh)!, reason });
      });
    }
    ordered.sort(
      (a, b) =>
        a.order - b.order ||
        a.depth - b.depth ||
        Number(a.world !== game) - Number(b.world !== game) ||
        (a.entity ?? 0) - (b.entity ?? 0) ||
        a.mesh.id - b.mesh.id,
    );
    let last: string | undefined;
    let run: Member[] = [];
    const runs = new Map<string, number>();
    for (const [i, member] of ordered.entries()) {
      const { mesh, draw, world, reason } = member;
      mesh.renderOrder = i + 1;
      if (reason) {
        if (world && draw.root === mesh) this.separate.push({ draw, reason });
        last = undefined;
        continue;
      }
      const key = (world === game ? "game/" : "presentation/") + compatibility(mesh, draw);
      if (key !== last) {
        const index = runs.get(key) ?? 0;
        runs.set(key, index + 1);
        run = [];
        this.groups.set(key + "/" + index, run);
        last = key;
      }
      run.push(member);
    }
  }

  finish(
    draws: Drawable[] | undefined,
    onCreate: (mesh: InstancedMesh) => void,
    surfaces?: Surfaces,
  ): void {
    for (const [key, batch] of this.batches) {
      if ((this.groups.get(key)?.length ?? 0) < 2) this.drop(key, batch);
    }
    for (const [key, members] of this.groups) {
      const { mesh, draw, world } = members[0]!;
      const count = members.length;
      if (count === 1) {
        draws?.push(draw);
        continue;
      }
      let batch = this.batches.get(key);
      const tint =
        surfaces &&
        draw.surface &&
        !("program" in draw.surface) &&
        mesh === draw.root &&
        (batch?.mesh.instanceColor ||
          members.some((member) => member.mesh.material !== mesh.material))
          ? surfaces.instanced(draw.surface)
          : undefined;
      let reallocations = 0;
      if (batch) {
        const capacity = batch.mesh.instanceMatrix.count;
        if (batch.lastFrame !== this.frame)
          batch.lowFrames = count <= capacity / 2 ? batch.lowFrames + 1 : 0;
        if (count > capacity || batch.lowFrames >= 120 || (tint && !batch.mesh.instanceColor)) {
          reallocations = batch.reallocations + 1;
          this.drop(key, batch);
          batch = undefined;
        }
      }
      if (!batch) {
        let capacity = 2;
        while (capacity < count) capacity *= 2;
        const instanced = new InstancedMesh(mesh.geometry, mesh.material, capacity);
        if (tint) instanced.setColorAt(0, tint.material.color);
        instanced.layers.mask = mesh.layers.mask;
        instanced.castShadow = mesh.castShadow;
        instanced.receiveShadow = mesh.receiveShadow;
        instanced.userData = { world, entities: [] };
        onCreate(instanced);
        this.scene.add(instanced);
        const created: Batch = {
          mesh: instanced,
          lowFrames: 0,
          lastFrame: this.frame,
          reallocations,
          uploads: 0,
          submitted: 0,
          initialized: false,
        };
        const after = instanced.onAfterRender;
        instanced.onAfterRender = function (...args) {
          after.apply(this, args);
          created.submitted++;
          if (!created.initialized) instanced.instanceMatrix.clearUpdateRanges();
          created.initialized = true;
        };
        this.batches.set(key, created);
        batch = created;
      }
      const instance = batch.mesh;
      instance.material = tint?.material ?? mesh.material;
      const attribute = instance.instanceMatrix;
      const colorVersion = instance.instanceColor?.version;
      if (this.ledger?.tracking && !this.ledger.isLive(batch.id))
        batch.id = this.ledger.create({
          resourceClass: "buffer",
          owner: "spatial.instances:" + key,
          bytes: attribute.array.byteLength + (instance.instanceColor?.array.byteLength ?? 0),
        });
      batch.lastFrame = this.frame;
      batch.submitted = 0;
      writeInstances(instance, members);
      batch.uploads = batch.initialized
        ? (attribute.updateRanges[0]?.count ?? 0) * 4
        : attribute.array.byteLength;
      if (
        instance.instanceColor &&
        (!batch.initialized || instance.instanceColor.version !== colorVersion)
      )
        batch.uploads += instance.instanceColor.array.byteLength;
      instance.userData.modelInstance = draw.root.userData.modelInstance;
      instance.renderOrder = mesh.renderOrder;
      instance.visible = true;
      draws?.push({ root: instance, layer: draw.layer, surface: tint ?? draw.surface });
    }
  }

  observeFallbacks() {
    const restore = new Map<Mesh, Mesh["onAfterRender"]>();
    for (const {
      draw: { root },
    } of this.separate) {
      if (!root.visible) continue;
      root.traverseVisible((mesh) => {
        if (!(mesh instanceof Mesh) || restore.has(mesh)) return;
        const after = mesh.onAfterRender;
        restore.set(mesh, after);
        mesh.onAfterRender = (...args) => {
          after.apply(mesh, args);
          this.fallbackDraws.set(root, (this.fallbackDraws.get(root) ?? 0) + 1);
        };
      });
    }
    return () => {
      for (const [mesh, after] of restore) mesh.onAfterRender = after;
    };
  }

  report(out: BatchStats[]) {
    for (const [key, batch] of this.batches) {
      const { mesh, submitted, uploads, reallocations } = batch;
      if (mesh.visible)
        out.push({
          key,
          capacity: mesh.instanceMatrix.count,
          instances: mesh.count,
          draws: submitted,
          reallocations,
          uploadedBytes: submitted ? uploads : 0,
        });
      if (submitted) {
        batch.uploads = 0;
        batch.submitted = 0;
      }
    }
    for (const { draw, reason } of this.separate)
      if (draw.root.visible)
        out.push({
          key: String(draw.root.userData.entity),
          capacity: 1,
          instances: 1,
          draws: this.fallbackDraws.get(draw.root) ?? 0,
          reallocations: 0,
          uploadedBytes: 0,
          fallback: reason,
        });
    this.fallbackDraws.clear();
  }

  hide() {
    for (const { mesh } of this.batches.values()) mesh.visible = false;
  }

  private drop(key: string, batch: Batch) {
    batch.mesh.removeFromParent();
    batch.mesh.dispose();
    if (batch.id !== undefined) this.ledger?.release(batch.id);
    this.batches.delete(key);
  }

  dispose(): void {
    for (const [key, batch] of this.batches) this.drop(key, batch);
    this.groups.clear();
    this.separate.length = 0;
    this.fallbackDraws.clear();
  }
}
