import type { BatchStats, PhysicalResourceLedger } from "@takten/render";
import type { VertexAnimationPart3D } from "@takten/graphics3d";
import { VertexImage, type VertexPlayback } from "./vertexAnimation";
import type { EntityId } from "@takten/ecs";
import {
  Box3,
  BufferGeometry,
  DataTexture,
  DataUtils,
  FloatType,
  Frustum,
  HalfFloatType,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  InstancedMesh,
  Matrix4,
  RGBAFormat,
  SkinnedMesh,
  Sphere,
  type Camera,
  type Mesh,
  type Scene,
} from "three";
import { batchModelPath } from "./batchSource";
import { isOcclusionReveal } from "./occlusion";
import type { Drawable, Member } from "./instances";

export interface CrowdDevice {
  readonly maxTextureSize: number;
  readonly maxAttributes?: number;
  readonly maxBuffers?: number;
  readonly type: typeof FloatType | typeof HalfFloatType;
  /** r188's WebGPU DataTexture path ignores update ranges. */
  writeRows?(
    texture: DataTexture,
    data: Float32Array | Uint16Array,
    start: number,
    count: number,
  ): void;
}

export type ActorPart = Member & { readonly cellSize: number } & (
    | { readonly mesh: SkinnedMesh; readonly vertex?: undefined }
    | { readonly vertex: { index: number; image: VertexAnimationPart3D; playback: VertexPlayback } }
  );

export interface CrowdBinding {
  readonly texture: DataTexture;
  readonly vertex?: VertexImage;
}
export const crowds = new WeakMap<Mesh, Crowd>();

// Include the four instance-matrix columns, four interleaved skin attributes
// and the ID attribute used on demand. The original vertex streams are borrowed.
export function crowdLayout(geometry: BufferGeometry, device: CrowdDevice, baked: boolean) {
  const { maxAttributes = Infinity, maxBuffers = Infinity } = device;
  let attributes = 9;
  // Most skinned primitives fit even if all attributes are separate buffers.
  const buffers =
    maxBuffers < Object.keys(geometry.attributes).length + 3 ? new Set<object>() : undefined;
  for (const name in geometry.attributes) {
    if (baked && (name === "skinIndex" || name === "skinWeight")) continue;
    if (++attributes > maxAttributes) return false;
    const attr = geometry.attributes[name]!;
    if (buffers) buffers.add(attr instanceof InterleavedBufferAttribute ? attr.data : attr);
  }
  return !buffers || buffers.size + 3 <= maxBuffers;
}

const local = new Matrix4();
const joint = new Matrix4();
const bounds = new Sphere();
const lightFrustum = new Frustum();

export function boneTexture(values: Float32Array | Uint16Array, width: number) {
  const result = new DataTexture(
    values,
    width,
    values.length / (4 * width),
    RGBAFormat,
    values instanceof Float32Array ? FloatType : HalfFloatType,
  );
  result.needsUpdate = true;
  return result;
}

/** Store the affine inverse alongside the row. Computing it from the rounded
 * instance matrix changes interpolation at creases and texture seams. */
export function skinAttributes(geometry: BufferGeometry, data: Float32Array, baked: boolean) {
  const buffer = new InstancedInterleavedBuffer(data, baked ? 9 : 13);
  geometry.setAttribute("tkSkinRow", new InterleavedBufferAttribute(buffer, 1, 0));
  if (baked) {
    geometry.setAttribute("tkClipTime", new InterleavedBufferAttribute(buffer, 2, 1));
    geometry.setAttribute("tkDeltaMin", new InterleavedBufferAttribute(buffer, 3, 3));
    geometry.setAttribute("tkDeltaSpan", new InterleavedBufferAttribute(buffer, 3, 6));
  } else {
    for (let i = 0; i < 3; i++)
      geometry.setAttribute("tkBind" + i, new InterleavedBufferAttribute(buffer, 4, 1 + i * 4));
  }
  return buffer;
}

const identity = new Matrix4();
const playbackValues = new Float32Array(9);
function writePlayback(
  rows: InstancedInterleavedBuffer,
  start: number,
  { clip, normalizedTime }: VertexPlayback,
) {
  playbackValues[0] = clip.firstFrame;
  playbackValues[1] = normalizedTime;
  playbackValues[2] = clip.frames - 1;
  playbackValues.set(clip.deltaMin, 3);
  playbackValues.set(clip.deltaSpan, 6);
  for (let i = 0; i < playbackValues.length; i++) {
    if (rows.array[start + i] === playbackValues[i]) continue;
    rows.array.set(playbackValues, start);
    return true;
  }
  return false;
}

function writePose(skin: SkinnedMesh, values: Float32Array | Uint16Array, offset: number) {
  const { skeleton, bindMatrix } = skin;
  skeleton.update();
  const count = skeleton.bones.length * 16;
  // GLTFLoader binds glTF skins to identity. Compare the live float32 rows
  // directly and leave the texture's square padding behind.
  const matrices = skeleton.boneMatrices!;
  if (values instanceof Float32Array && bindMatrix.equals(identity)) {
    for (let i = 0; i < count; i++) {
      if (values[offset + i] === matrices[i]) continue;
      values.set(matrices.subarray(i, count), offset + i);
      return true;
    }
    return false;
  }
  let dirty = false;
  for (let i = 0; i < skeleton.bones.length; i++) {
    joint.fromArray(matrices, i * 16).multiply(bindMatrix);
    for (const number of joint.elements) {
      const value =
        values instanceof Float32Array ? Math.fround(number) : DataUtils.toHalfFloat(number);
      if (values[offset] !== value) {
        values[offset] = value;
        dirty = true;
      }
      offset++;
    }
  }
  return dirty;
}

/** Palette rows belong to actors. Camera and light culling only compact the
 * transform and row attributes, leaving the palette shared by all passes. */
export class Crowd {
  readonly mesh: InstancedMesh;
  readonly texture: DataTexture;
  readonly rows: InstancedInterleavedBuffer;
  readonly vertex?: VertexImage;
  readonly selected: ActorPart[] = [];
  private readonly pending = new Set<number>();
  private readonly data: Float32Array | Uint16Array;
  private readonly displayed: number[] = [];
  private readonly casters: number[] = [];
  private members: ActorPart[] = [];
  private bufferId?: number;
  private textureId?: number;
  private lowFrames = 0;
  private frame = -1;
  private draws = 0;
  private triangles: number | undefined = 0;
  private uploads = 0;
  private matrixVersion = -1;
  private rowVersion = -1;
  private resident = false;
  revision = 0;
  onUpload?: (bytes: number) => void;

  constructor(
    readonly key: string,
    first: ActorPart,
    readonly capacity: number,
    private readonly device: CrowdDevice,
    private readonly ledger: PhysicalResourceLedger | undefined,
    readonly reallocations: number,
    onCreate: (mesh: Mesh) => void,
    scene: Scene,
  ) {
    const { mesh: source, world } = first;
    if (first.vertex) {
      this.data = first.vertex.image.data;
      this.vertex = VertexImage.acquire(scene, first.vertex.image, ledger);
      this.texture = this.vertex.texture;
    } else {
      const width = first.mesh.skeleton.bones.length * 4;
      const length = width * 4 * capacity;
      this.data = device.type === FloatType ? new Float32Array(length) : new Uint16Array(length);
      this.texture = boneTexture(this.data, width);
      this.texture.onUpdate = () => {
        const bytes = this.resident
          ? (this.pending.size * this.data.byteLength) / capacity
          : this.data.byteLength;
        this.resident = true;
        this.transferred(bytes);
      };
    }
    const { vertex } = this;
    const geometry = new BufferGeometry();
    geometry.setIndex(source.geometry.index);
    for (const [name, attribute] of Object.entries(source.geometry.attributes))
      geometry.setAttribute(name, attribute);
    geometry.setDrawRange(source.geometry.drawRange.start, source.geometry.drawRange.count);
    this.rows = skinAttributes(geometry, new Float32Array(capacity * (vertex ? 9 : 13)), !!vertex);
    const mesh = (this.mesh = new InstancedMesh(geometry, source.material, capacity));
    mesh.userData = { world, entities: [], sourceGeometry: source.geometry };
    mesh.layers.mask = source.layers.mask;
    mesh.castShadow = source.castShadow;
    mesh.receiveShadow = source.receiveShadow;
    mesh.boundingBox = new Box3();
    mesh.boundingSphere = new Sphere();
    crowds.set(mesh, this);
    onCreate(mesh);
    if (!vertex) mesh.onBeforeRender = () => this.upload();
    const after = mesh.onAfterRender;
    mesh.onAfterRender = (...args) => {
      if (!mesh.count) return;
      after.apply(mesh, args);
      if (isOcclusionReveal(args[3])) return;
      this.draws++;
      if (geometry.getIndirect()) this.triangles = undefined;
      else if (this.triangles !== undefined) {
        const elements = geometry.index?.count ?? geometry.getAttribute("position").count;
        const count = Math.min(geometry.drawRange.count, elements - geometry.drawRange.start);
        this.triangles += (count * mesh.count) / 3;
      }
      if (vertex?.uploadedBytes) {
        this.uploads += vertex.uploadedBytes;
        vertex.uploadedBytes = 0;
      }
      if (this.matrixVersion !== mesh.instanceMatrix.version)
        this.uploads += mesh.instanceMatrix.array.byteLength;
      if (this.rowVersion !== this.rows.version) this.uploads += this.rows.array.byteLength;
      this.matrixVersion = mesh.instanceMatrix.version;
      this.rowVersion = this.rows.version;
    };
  }

  resize(frame: number, count: number) {
    if (this.frame !== frame) this.lowFrames = count <= this.capacity / 2 ? this.lowFrames + 1 : 0;
    return count > this.capacity || this.lowFrames >= 120;
  }

  private transferred(bytes: number) {
    this.uploads += bytes;
    this.onUpload?.(bytes);
    this.pending.clear();
  }

  private upload() {
    if (!this.mesh.count || !this.resident || !this.pending.size) return;
    const stride = this.data.length / this.capacity;
    if (!this.device.writeRows) {
      this.texture.clearUpdateRanges();
      for (const row of this.pending) this.texture.addUpdateRange(row * stride, stride);
      this.texture.needsUpdate = true;
      return;
    }
    for (let i = 0; i < this.capacity;) {
      if (!this.pending.has(i)) {
        i++;
        continue;
      }
      const start = i++;
      while (this.pending.has(i)) i++;
      this.device.writeRows(this.texture, this.data, start, i - start);
    }
    this.transferred(this.pending.size * stride * this.data.BYTES_PER_ELEMENT);
  }

  update(members: ActorPart[], frame: number) {
    this.frame = frame;
    this.members = members;
    this.uploads = this.draws = this.triangles = 0;
    const { mesh } = this;
    const first = members[0]!;
    mesh.visible = true;
    mesh.renderOrder = first.mesh.renderOrder;
    const step = first.cellSize;
    if (step) {
      const m = first.matrix ?? first.mesh.matrixWorld.elements;
      mesh.position.set(
        Math.round(m[12]! / step) * step,
        Math.round(m[13]! / step) * step,
        Math.round(m[14]! / step) * step,
      );
      mesh.updateMatrixWorld(true);
    }
    mesh.userData.modelInstance = first.draw.root.userData.modelInstance;
    mesh.boundingSphere!.makeEmpty();
    this.displayed.length = 0;
    let changed = false;
    for (let i = 0; i < members.length; i++) {
      const member = members[i]!;
      const { mesh: source, draw } = member;
      if (source === draw.root) source.visible = false;
      else source.layers.disableAll();
      if (member.vertex) member.vertex.playback.bounds.getBoundingSphere(bounds);
      else {
        const skin = member.mesh;
        if (!skin.boundingSphere) skin.computeBoundingSphere();
        bounds.copy(skin.boundingSphere!).applyMatrix4(skin.matrixWorld);
        if (writePose(skin, this.data, i * this.texture.width * 4)) {
          this.pending.add(i);
          changed = true;
        }
      }
      bounds.center.sub(mesh.position);
      mesh.boundingSphere!.union(bounds);
      this.displayed.push(i);
    }
    if (changed) this.revision++;
    mesh.boundingSphere!.getBoundingBox(mesh.boundingBox!);
    this.bind(this.displayed);
    this.track();
  }

  track() {
    const { ledger, mesh } = this;
    if (ledger?.tracking && !ledger.isLive(this.bufferId)) {
      if (this.vertex) this.vertex.track("spatial." + this.key);
      else
        this.textureId = ledger.create({
          owner: "spatial." + this.key,
          resourceClass: "texture",
          bytes: this.data.byteLength,
        });
      this.bufferId = ledger.create({
        owner: "spatial." + this.key,
        resourceClass: "buffer",
        bytes: mesh.instanceMatrix.array.byteLength + this.rows.array.byteLength,
      });
    }
  }

  private bind(indices: number[]) {
    const { mesh, rows, members } = this;
    const entities: EntityId[] = mesh.userData.entities;
    const matrices = mesh.instanceMatrix;
    this.selected.length = entities.length = mesh.count = indices.length;
    let dirty = false,
      moved = false;
    for (let index = 0; index < indices.length; index++) {
      const at = indices[index]!;
      const member = members[at]!;
      this.selected[index] = member;
      entities[index] = member.entity;
      const start = index * rows.stride;
      if (member.vertex) {
        if (writePlayback(rows, start, member.vertex.playback)) dirty = true;
      } else {
        if (rows.array[start] !== at) {
          rows.array[start] = at;
          dirty = true;
        }
        const inverse = joint.copy(member.mesh.bindMatrixInverse).transpose().elements;
        for (let i = 0; i < 12; i++) {
          const value = Math.fround(inverse[i]!);
          if (rows.array[start + 1 + i] === value) continue;
          rows.array[start + 1 + i] = value;
          dirty = true;
        }
      }
      const matrix = local.copy(
        member.vertex ? member.draw.root.matrixWorld : member.mesh.matrixWorld,
      );
      matrix.elements[12] -= mesh.position.x;
      matrix.elements[13] -= mesh.position.y;
      matrix.elements[14] -= mesh.position.z;
      for (let i = 0; i < 16; i++) {
        if (matrices.array[index * 16 + i] === Math.fround(matrix.elements[i]!)) continue;
        mesh.setMatrixAt(index, matrix);
        moved = true;
        break;
      }
    }
    if (moved) matrices.needsUpdate = true;
    if (dirty) rows.needsUpdate = true;
  }

  private select(indices: number[], frustum: Frustum) {
    indices.length = 0;
    for (let i = 0; i < this.members.length; i++) {
      const { mesh, vertex } = this.members[i]!;
      if (vertex ? frustum.intersectsBox(vertex.playback.bounds) : frustum.intersectsObject(mesh))
        indices.push(i);
    }
    this.bind(indices);
  }

  view(frustum: Frustum) {
    this.select(this.displayed, frustum);
  }

  shadow(camera: Camera) {
    lightFrustum.setFromProjectionMatrix(
      local.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    this.select(this.casters, lightFrustum);
  }

  restore() {
    this.bind(this.displayed);
  }

  report(out: BatchStats[]) {
    if (this.mesh.visible)
      out.push({
        key: this.key,
        model: batchModelPath(this.members),
        capacity: this.capacity,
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
    this.mesh.dispose();
    const { geometry } = this.mesh;
    geometry.setIndex(null);
    for (const name of Object.keys(this.mesh.userData.sourceGeometry.attributes))
      geometry.deleteAttribute(name);
    geometry.dispose();
    if (this.vertex) this.vertex.release();
    else this.texture.dispose();
    if (this.bufferId !== undefined) this.ledger?.release(this.bufferId);
    if (this.textureId !== undefined) this.ledger?.release(this.textureId);
    crowds.delete(this.mesh);
  }
}

export class Crowds {
  private readonly groups = new Map<string, ActorPart[]>();
  private readonly batches = new Map<string, Crowd>();

  constructor(private readonly device: CrowdDevice) {}

  add(key: string, part: ActorPart) {
    const id = part.vertex
      ? "vat/" + part.vertex.index + "/" + key
      : "skin/" + part.mesh.skeleton.bones.length + "/" + key;
    let group = this.groups.get(id);
    if (!group) this.groups.set(id, (group = []));
    group.push(part);
  }

  finish(
    scene: Scene,
    frame: number,
    ledger: PhysicalResourceLedger | undefined,
    draws: Drawable[],
    single: (part: ActorPart) => void,
    onCreate: (mesh: Mesh) => void,
  ) {
    const rows = Math.min(1024, this.device.maxTextureSize);
    for (const batch of this.batches.values()) batch.mesh.visible = false;
    for (const [layout, members] of this.groups) {
      if (members.length === 1 && !members[0]!.vertex) {
        single(members[0]!);
        continue;
      }
      for (let from = 0; from < members.length; from += rows) {
        const key = layout + "/" + from;
        const page = members.slice(from, from + rows);
        const first = page[0]!;
        let batch = this.batches.get(key);
        if (!batch || batch.resize(frame, page.length)) {
          const reallocations = batch ? batch.reallocations + 1 : 0;
          batch?.dispose();
          let capacity = 1;
          while (capacity < page.length) capacity *= 2;
          batch = new Crowd(
            key,
            first,
            Math.min(rows, capacity),
            this.device,
            ledger,
            reallocations,
            onCreate,
            scene,
          );
          scene.add(batch.mesh);
          this.batches.set(key, batch);
        }
        batch.update(page, frame);
        const { draw } = first;
        draws.push({
          root: batch.mesh,
          layer: draw.layer,
          members: batch.selected,
          mark: draw.mark,
          surface: draw.surface && "program" in draw.surface ? undefined : draw.surface,
          edgeShadow: draw.edgeShadow,
        });
      }
    }
    this.groups.clear();
    for (const [key, batch] of this.batches)
      if (!batch.mesh.visible) {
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
