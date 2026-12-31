import type { BatchStats, PhysicalResourceLedger } from "@takten/render";
import {
  BatchedMesh,
  Box3,
  BufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  Frustum,
  InterleavedBufferAttribute,
  Matrix3,
  Matrix4,
  Mesh,
  Sphere,
  Vector3,
  type Camera,
  type Material,
  type Scene,
} from "three";
import { recordMultiDraw } from "../stats";
import type { Drawable, Member } from "./instances";
import { batchModelPath } from "./batchSource";
import { isOcclusionReveal } from "./occlusion";
import { batchImages, bytesOf, geometryByteLength, packedGeometry } from "./measure";

// Bound each allocation independently. No single multi-draw can monopolize the pool.
const limit = { instances: 1024, vertices: 65536, indices: 262144 };
const transform = new Matrix4();
const clip = new Matrix4();
const frustum = new Frustum();
const sphere = new Sphere();

export function geometryLayout(geometry: BufferGeometry) {
  const { attributes, index, drawRange } = geometry;
  const vertices = attributes.position!.count;
  const count = index?.count ?? vertices;
  if (!count || drawRange.start || drawRange.count < count) return;
  return [
    index?.array.constructor.name ?? "arrays",
    ...Object.keys(attributes)
      .sort()
      .map((name) => {
        const a = attributes[name]!;
        return [name, a.array.constructor.name, a.itemSize, a.normalized].join(":");
      }),
  ].join(",");
}

function capacity(count: number) {
  let size = 1;
  while (size < count) size *= 2;
  return size;
}

interface Size {
  instances: number;
  vertices: number;
  indices: number;
}
interface Slot {
  id: number;
  instance: number;
  matrix: Matrix4;
  start: number;
  count: number;
  visible: boolean;
}

// Normalize packed or interleaved inputs before transforming them. In particular,
// translations cannot be written back into a quantized glTF position attribute.
function bake(geometry: BufferGeometry, matrix: Matrix4) {
  const copy = new BufferGeometry();
  copy.setIndex(geometry.index);
  for (const [name, attr] of Object.entries(geometry.attributes)) {
    if (name !== "position" && name !== "normal" && name !== "tangent") {
      copy.setAttribute(name, attr);
      continue;
    }
    const values = new Float32BufferAttribute(attr.count * attr.itemSize, attr.itemSize);
    for (let i = 0; i < attr.count; i++) {
      values.setXYZ(i, attr.getX(i), attr.getY(i), attr.getZ(i));
      if (attr.itemSize === 4) values.setW(i, attr.getW(i));
    }
    if (name === "position") values.applyMatrix4(matrix);
    else if (name === "normal") values.applyMatrix3(new Matrix3().getNormalMatrix(matrix));
    else values.transformDirection(matrix);
    copy.setAttribute(name, values);
  }
  return copy;
}

/** Native multi-draw on GL. r188 otherwise loops per distinct geometry. On those
 * devices draw a single index stream over BatchedMesh's packed vertex buffers. */
export class GeometryBatch {
  readonly mesh: Mesh;
  readonly pool: BatchedMesh;
  readonly slots = new Map<BufferGeometry, Slot>();
  readonly size: Size;
  private readonly ids: number[] = [];
  private readonly offset = new Matrix4();
  private readonly bytes: number;
  private readonly textures: number;
  private initialized = false;
  private geometryDirty = true;
  private indicesDirty = true;
  private readonly ranges = new Map<number, Slot>();
  private lowFrames = 0;
  private lastFrame = -1;
  private draws = 0;
  private triangles: number | undefined = 0;
  private elements = 0;
  private uploads = 0;
  private pending = 0;
  visible = 0;
  revision = 0;
  members: readonly Member[] = [];

  constructor(
    readonly key: string,
    size: Size,
    material: Material,
    native: boolean,
    private readonly gpu: boolean,
    private readonly ledger: PhysicalResourceLedger | undefined,
    readonly reallocations: number,
    initial: Member[],
    onCreate: (mesh: Mesh) => void,
  ) {
    this.size = {
      instances: capacity(size.instances),
      vertices: capacity(size.vertices),
      indices: capacity(size.indices),
    };
    const pool = (this.pool = new BatchedMesh(
      this.size.instances,
      this.size.vertices,
      this.size.indices,
      material,
    ));
    pool.perObjectFrustumCulled = true;
    // Keep the common translation in Three's double-precision model matrix.
    // Baking large absolute positions also perturbs projected shadow depths.
    const center = new Box3();
    const point = new Vector3();
    for (const member of initial)
      center.expandByPoint(point.fromArray(member.matrix ?? member.mesh.matrixWorld.elements, 12));
    center.getCenter(point);
    this.offset.makeTranslation(-point.x, -point.y, -point.z);
    this.register(initial[0]!, native);
    if (native) {
      this.mesh = pool;
      pool.setCustomSort((ranges) => {
        this.visible = ranges.length;
        this.elements = 0;
        for (const slot of this.slots.values()) slot.visible = false;
        for (const range of ranges) {
          this.elements += range.count;
          this.ranges.get(range.start)!.visible = true;
        }
      });
    } else {
      const geometry = new BufferGeometry();
      for (const [name, attribute] of Object.entries(pool.geometry.attributes))
        geometry.setAttribute(name, attribute);
      geometry.setIndex(
        new BufferAttribute(
          this.size.vertices > 65535
            ? new Uint32Array(this.size.indices)
            : new Uint16Array(this.size.indices),
          1,
        ),
      );
      packedGeometry.add(geometry);
      this.mesh = new Mesh(geometry, material);
      this.mesh.onBeforeRender = (_renderer, _scene, camera) => {
        this.elements = this.compact(camera);
      };
    }
    this.mesh.position.copy(point);
    this.mesh.updateMatrixWorld(true);
    this.bytes = geometryByteLength(this.mesh.geometry, gpu);
    this.textures = 0;
    if (native)
      for (const texture of batchImages(pool)) {
        const bytes = bytesOf(texture);
        this.textures += bytes;
        texture.onUpdate = () => {
          this.uploads += bytes;
        };
      }
    geometryBatches.set(this.mesh, this);
    onCreate(this.mesh);
    const after = this.mesh.onAfterRender;
    this.mesh.onAfterRender = (...args) => {
      if (this.visible) {
        if (native) recordMultiDraw(args[0].getContext(), this.elements);
        after.apply(this.mesh, args);
        if (isOcclusionReveal(args[3])) return;
        if (args[3].getIndirect()) this.triangles = undefined;
        else if (this.triangles !== undefined) this.triangles += this.elements / 3;
        this.draws++;
        this.uploads += this.initialized ? this.pending : this.bytes;
        this.initialized = true;
        this.pending = 0;
        for (const a of Object.values(pool.geometry.attributes))
          if (!(a instanceof InterleavedBufferAttribute)) a.clearUpdateRanges();
        pool.geometry.index?.clearUpdateRanges();
      }
    };
  }

  resize(required: Size, frame: number) {
    const { instances, vertices, indices } = this.size;
    if (
      required.instances > instances ||
      required.vertices > vertices ||
      required.indices > indices
    )
      return true;
    if (this.lastFrame !== frame) {
      const low =
        required.instances <= instances / 2 ||
        required.vertices <= vertices / 2 ||
        required.indices <= indices / 2;
      this.lowFrames = low ? this.lowFrames + 1 : 0;
    }
    return this.lowFrames >= 120;
  }

  private register(member: Member, native: boolean) {
    const geometry = member.mesh.geometry;
    const matrix = new Matrix4().fromArray(member.matrix ?? member.mesh.matrixWorld.elements);
    const local = transform.multiplyMatrices(this.offset, matrix);
    const id = this.pool.addGeometry(native ? geometry : bake(geometry, local));
    const instance = this.pool.addInstance(id);
    if (native) this.pool.setMatrixAt(instance, local);
    this.slots.set(geometry, { id, instance, matrix, start: 0, count: 0, visible: false });
    this.geometryDirty = true;
  }

  update(members: Member[], frame: number) {
    this.lastFrame = frame;
    this.members = members;
    const { mesh, pool, slots } = this;
    const native = mesh === pool;
    const first = members[0]!;
    const wanted = new Set(members.map((member) => member.mesh.geometry));
    for (const [geometry, slot] of slots) {
      if (wanted.has(geometry)) continue;
      pool.deleteGeometry(slot.id);
      slots.delete(geometry);
      this.geometryDirty = true;
    }
    let vertices = 0,
      indices = 0;
    for (const geometry of wanted)
      if (!slots.has(geometry)) {
        vertices += geometry.getAttribute("position").count;
        indices += geometry.index?.count ?? 0;
      }
    if (vertices > pool.unusedVertexCount || indices > pool.unusedIndexCount) pool.optimize();
    for (const member of members) {
      const source = member.mesh;
      const geometry = source.geometry;
      const slot = slots.get(geometry);
      transform.fromArray(member.matrix ?? source.matrixWorld.elements);
      if (!slot) this.register(member, native);
      else if (!slot.matrix.equals(transform)) {
        slot.matrix.copy(transform);
        transform.premultiply(this.offset);
        if (native) pool.setMatrixAt(slot.instance, transform);
        else pool.setGeometryAt(slot.id, bake(geometry, transform));
        this.geometryDirty = true;
      }
    }
    mesh.layers.mask = first.mesh.layers.mask;
    mesh.castShadow = first.mesh.castShadow;
    mesh.receiveShadow = first.mesh.receiveShadow;
    mesh.userData.world = first.world;
    const owners = (mesh.userData.entities ??= []);
    owners.length = members.length;
    for (let i = 0; i < members.length; i++) owners[i] = members[i]!.entity;
    mesh.renderOrder = first.mesh.renderOrder;
    mesh.visible = true;
    for (const { mesh: source, draw } of members) {
      if (source === draw.root) source.visible = false;
      else source.layers.disableAll();
    }
    if (this.geometryDirty) {
      this.revision++;
      this.ranges.clear();
      this.indicesDirty = true;
      this.geometryDirty = false;
      pool.computeBoundingSphere();
      pool.computeBoundingBox();
      for (const slot of slots.values()) {
        const range = pool.getGeometryRangeAt(slot.id);
        slot.start = range.start;
        slot.count = range.count;
        if (native) this.ranges.set(range.start, slot);
      }
      if (!native) {
        mesh.geometry.boundingBox = pool.boundingBox;
        mesh.geometry.boundingSphere = pool.boundingSphere;
      }
      this.pending = 0;
      for (const attr of Object.values(pool.geometry.attributes)) {
        if (attr instanceof InterleavedBufferAttribute) continue;
        for (const range of attr.updateRanges)
          this.pending += range.count * attr.array.BYTES_PER_ELEMENT;
      }
      if (native && pool.geometry.index)
        for (const range of pool.geometry.index.updateRanges)
          this.pending += range.count * pool.geometry.index.array.BYTES_PER_ELEMENT;
    }
    this.track();
    this.draws = this.triangles = this.uploads = 0;
  }

  track() {
    const { ledger } = this;
    if (ledger?.tracking && !ledger.isLive(this.ids[0])) {
      this.ids.length = 0;
      const owner = "spatial." + this.key;
      this.ids.push(ledger.create({ resourceClass: "buffer", owner, bytes: this.bytes }));
      if (this.textures)
        this.ids.push(ledger.create({ resourceClass: "texture", owner, bytes: this.textures }));
    }
  }

  // The render callback receives the actual camera, including every independent
  // shadow tile. Rewrite the index only when the visible ranges change.
  compact(camera: Camera) {
    const { geometry } = this.mesh;
    const index = geometry.index!;
    frustum.setFromProjectionMatrix(
      clip
        .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
        .multiply(this.mesh.matrixWorld),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    this.visible = 0;
    for (const slot of this.slots.values()) {
      this.pool.getBoundingSphereAt(slot.id, sphere);
      const visible = frustum.intersectsSphere(sphere);
      this.indicesDirty ||= visible !== slot.visible;
      slot.visible = visible;
      if (visible) this.visible++;
    }
    if (this.indicesDirty) {
      const source = this.pool.geometry.index?.array;
      let offset = 0;
      for (const { visible, start, count } of this.slots.values()) {
        if (!visible) continue;
        if (source) index.array.set(source.subarray(start, start + count), offset);
        else for (let i = 0; i < count; i++) index.array[offset + i] = start + i;
        offset += count;
      }
      geometry.setDrawRange(0, offset);
      if (offset) {
        index.clearUpdateRanges();
        index.addUpdateRange(0, offset);
        index.needsUpdate = true;
        const bytes = offset * index.array.BYTES_PER_ELEMENT;
        this.pending += this.gpu ? Math.ceil(bytes / 4) * 4 : bytes;
      }
      this.indicesDirty = false;
    }
    return geometry.drawRange.count;
  }

  *visibleMembers() {
    for (const member of this.members)
      if (this.slots.get(member.mesh.geometry)!.visible) yield member;
  }

  report(out: BatchStats[]) {
    if (this.mesh.visible)
      out.push({
        key: this.key,
        model: batchModelPath(this.members),
        capacity: this.size.instances,
        instances: this.members.length,
        draws: this.draws,
        ...(this.triangles !== undefined && { triangles: this.triangles }),
        reallocations: this.reallocations,
        uploadedBytes: this.uploads,
      });
    this.draws = this.triangles = this.uploads = 0;
  }

  dispose() {
    this.mesh.removeFromParent();
    if (this.mesh !== this.pool) {
      this.mesh.dispose();
      this.mesh.geometry.dispose();
    }
    this.pool.dispose();
    for (const id of this.ids) this.ledger!.release(id);
    geometryBatches.delete(this.mesh);
  }
}

export const geometryBatches = new WeakMap<Mesh, GeometryBatch>();

export class GeometryBatches {
  private readonly groups = new Map<string, Member[]>();
  private readonly batches = new Map<string, GeometryBatch>();

  add(key: string, member: Member) {
    let group = this.groups.get(key);
    if (!group) this.groups.set(key, (group = []));
    group.push(member);
  }

  finish(
    scene: Scene,
    frame: number,
    native: boolean,
    gpu: boolean,
    ledger: PhysicalResourceLedger | undefined,
    draws: Drawable[],
    individual: Set<Drawable>,
    onCreate: (mesh: Mesh) => void,
    oversized: (member: Member) => void,
  ) {
    const used = new Set<string>();
    for (const [layout, members] of this.groups) {
      // Start with the largest ranges. Small props can fill the last page without
      // displacing the longest contiguous strips as the visible set changes.
      members.sort(
        (a, b) =>
          b.mesh.geometry.getAttribute("position").count -
          a.mesh.geometry.getAttribute("position").count,
      );
      let offset = 0,
        part = 0;
      while (offset < members.length) {
        const size = { instances: 0, vertices: 0, indices: 0 };
        const first = members[offset]!;
        while (offset + size.instances < members.length && size.instances < limit.instances) {
          const { geometry } = members[offset + size.instances]!.mesh;
          const vertices = geometry.getAttribute("position").count;
          const indices = geometry.index?.count ?? vertices;
          if (size.vertices + vertices > limit.vertices || size.indices + indices > limit.indices)
            break;
          size.instances++;
          size.vertices += vertices;
          size.indices += indices;
        }
        if (!size.instances) {
          oversized(first);
          offset++;
          continue;
        }
        if (members.length === 1) {
          individual.add(first.draw);
          break;
        }
        const key = "batched/" + layout + "/" + part++;
        used.add(key);
        const current = members.slice(offset, offset + size.instances);
        let batch = this.batches.get(key);
        if (!batch || (batch.mesh === batch.pool) !== native || batch.resize(size, frame)) {
          const reallocations = batch ? batch.reallocations + 1 : 0;
          batch?.dispose();
          batch = new GeometryBatch(
            key,
            size,
            first.mesh.material as Material,
            native,
            gpu,
            ledger,
            reallocations,
            current,
            onCreate,
          );
          this.batches.set(key, batch);
          scene.add(batch.mesh);
        }
        batch.update(current, frame);
        const { draw } = first;
        draws.push({
          root: batch.mesh,
          layer: draw.layer,
          members: batch.members,
          surface: draw.surface,
          mark: draw.mark,
          edgeShadow: draw.edgeShadow,
          staticCaster: draw.staticCaster,
        });
        offset += size.instances;
      }
    }
    this.groups.clear();
    for (const [key, batch] of this.batches)
      if (!used.has(key)) {
        batch.dispose();
        this.batches.delete(key);
      }
  }

  track() {
    for (const batch of this.batches.values()) batch.track();
  }
  hide() {
    for (const batch of this.batches.values()) batch.mesh.visible = false;
  }
  report(out: BatchStats[]) {
    for (const batch of this.batches.values()) batch.report(out);
  }
  dispose() {
    for (const batch of this.batches.values()) batch.dispose();
    this.batches.clear();
    this.groups.clear();
  }
}
