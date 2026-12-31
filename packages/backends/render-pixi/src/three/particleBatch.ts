import type { ParticleBinding3D, ParticleRows3D } from "@takten/graphics3d";
import type { Vec3 } from "@takten/math";
import type { BatchStats, PhysicalResourceLedger } from "@takten/render";
import {
  Box3,
  BufferGeometry,
  DynamicDrawUsage,
  InstancedBufferAttribute,
  InstancedMesh,
  Sphere,
  type Camera,
  type Color,
  type Frustum,
  type Matrix4,
  type Mesh,
  type Scene,
} from "three";
import type { Drawable } from "./instances";
import type { SurfaceBinding } from "./materials";

type Solid = Extract<ParticleBinding3D, { kind: "billboard" | "mesh" | "quad" }>;

/** A stable entry in the camera's transparent list, with no Three object per particle. */
export interface ParticleRow {
  readonly batch: ParticleBatch;
  readonly index: number;
  readonly order: number;
  readonly entity: number;
  readonly world?: undefined;
  depth: number;
  radius: number;
  reflected: boolean;
}

interface Span {
  mesh: InstancedMesh;
  uploads: ReturnType<typeof uploadRange>[];
  color: InstancedBufferAttribute;
  velocity?: InstancedBufferAttribute;
  frame?: InstancedBufferAttribute;
  additionalSources?: Set<ParticleRows3D>;
  draw: { root: InstancedMesh; layer: number; surface: SurfaceBinding };
  bytes: number;
  id?: number;
  draws: number;
  initialized: boolean;
  uploadedBytes: number;
  reallocations: number;
  lowFrames: number;
  peak: number;
}

const extent = new Sphere();
const bounds = new Box3();

function capacityFor(count: number) {
  let capacity = 1;
  while (capacity < count) capacity *= 2;
  return capacity;
}

function uploadRange(attribute: InstancedBufferAttribute) {
  return { attribute, range: { start: 0, count: 0 } };
}

/** Bindings own their snapshots. A compatible run shares one binding's submission buffer. */
export class ParticleBatch implements Drawable {
  readonly layer: number;
  readonly additive: boolean;
  private readonly spans: Span[] = [];
  private readonly rows: ParticleRow[] = [];
  private matrices = new Float32Array();
  private colors = new Float32Array();
  private velocities?: Float32Array;
  private frames?: Float32Array;
  private count = 0;
  private visibleRows = 0;
  private omittedRows = 0;

  visibility() {
    return {
      emitter: this.binding.particles.emitter ?? this.binding.kind,
      kind: this.binding.kind,
      layer: this.layer,
      admitted: this.count,
      culled: this.count - this.visibleRows,
      dropped: this.omittedRows,
      ...(this.omittedRows ? { reason: "batches" as const } : {}),
    };
  }
  private used = 0;

  constructor(
    private readonly binding: Solid,
    private readonly scene: Scene,
    readonly geometry: BufferGeometry,
    public surface: SurfaceBinding,
    private readonly countBatch: (mesh: InstancedMesh) => void,
    private readonly ledger?: PhysicalResourceLedger,
  ) {
    this.layer = binding.layer ?? 0;
    this.additive = binding.blend === "add";
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  }

  get root() {
    return this.spans[0]!.mesh;
  }

  private release(span: Span) {
    const { mesh } = span;
    mesh.removeFromParent();
    // Detach WebGPU's render object while it can still identify borrowed attributes
    // as geometry-owned. Otherwise r188 releases them as node-owned buffers.
    mesh.dispose();
    // The shape's index, positions, normals and UVs belong to the scene.
    mesh.geometry.setIndex(null);
    for (const name of Object.keys(this.geometry.attributes)) mesh.geometry.deleteAttribute(name);
    mesh.geometry.dispose();
    if (span.id !== undefined) this.ledger?.release(span.id);
  }

  private reserve(index: number, count: number, shrink = false) {
    let span = this.spans[index];
    if (!span || span.mesh.instanceMatrix.count < count || shrink) {
      const reallocations = span ? span.reallocations + 1 : 0;
      if (span) this.release(span);
      const capacity = capacityFor(count);
      const geometry = new BufferGeometry().setIndex(this.geometry.index);
      for (const [name, attribute] of Object.entries(this.geometry.attributes))
        geometry.setAttribute(name, attribute);
      // Both Three backends accept an instanced RGBA attribute through the native color input.
      const color = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
      color.name = "tkParticleColor";
      geometry.setAttribute("color", color.setUsage(DynamicDrawUsage));
      const velocity =
        this.binding.billboardMode === "velocityStretched"
          ? new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(
              DynamicDrawUsage,
            )
          : undefined;
      if (velocity) geometry.setAttribute("tkParticleVelocity", velocity);
      const frame = this.surface.particle?.flipbook
        ? new InstancedBufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage)
        : undefined;
      if (frame) geometry.setAttribute("tkParticleFrame", frame);
      const mesh = new InstancedMesh(geometry, this.surface.material, capacity);
      mesh.receiveShadow = !!this.surface.particle?.smoke;
      mesh.userData.particles = this.binding.particles;
      mesh.instanceMatrix.setUsage(DynamicDrawUsage);
      mesh.boundingSphere = new Sphere();
      mesh.boundingBox = new Box3();
      this.countBatch(mesh);
      const bytes =
        mesh.instanceMatrix.array.byteLength +
        color.array.byteLength +
        (velocity?.array.byteLength ?? 0) +
        (frame?.array.byteLength ?? 0);
      const uploads = [uploadRange(mesh.instanceMatrix), uploadRange(color)];
      if (velocity) uploads.push(uploadRange(velocity));
      if (frame) uploads.push(uploadRange(frame));
      const created: Span = {
        mesh,
        uploads,
        draw: { root: mesh, layer: this.layer, surface: this.surface },
        color,
        velocity,
        frame,
        bytes,
        draws: 0,
        initialized: false,
        uploadedBytes: 0,
        reallocations,
        lowFrames: 0,
        peak: 0,
      };
      const after = mesh.onAfterRender;
      mesh.onAfterRender = function (...args) {
        after.apply(this, args);
        created.draws++;
        created.initialized = true;
      };
      this.scene.add(mesh);
      this.spans[index] = span = created;
    }
    return span;
  }

  begin(surface: SurfaceBinding, count: number) {
    this.surface = surface;
    this.count = count;
    for (let index = this.spans.length - 1; index >= 0; index--) {
      let span = this.spans[index]!;
      // Size a shared buffer from the last complete set of views. The owner or the
      // first camera alone can account for a small fraction of a merged run.
      const needed = index === 0 ? Math.max(count, span.peak) : span.peak;
      span.lowFrames = needed <= span.mesh.instanceMatrix.count / 2 ? span.lowFrames + 1 : 0;
      if (span.lowFrames >= 120) {
        if (!needed && index === this.spans.length - 1) {
          this.spans.pop();
          this.release(span);
          continue;
        }
        if (needed) span = this.reserve(index, needed, true);
      }
      span.mesh.visible = false;
      span.additionalSources?.clear();
      span.peak = 0;
    }
    const primary = this.reserve(0, count);
    primary.mesh.material = surface.material;
    primary.peak = count;
    const current = this.matrices.length / 16;
    if (current < count || current > primary.mesh.instanceMatrix.count) {
      const capacity = capacityFor(count);
      this.matrices = new Float32Array(capacity * 16);
      this.colors = new Float32Array(capacity * 4);
      if (primary.velocity) this.velocities = new Float32Array(capacity * 3);
      if (primary.frame) this.frames = new Float32Array(capacity);
      if (this.rows.length > capacity) this.rows.length = capacity;
    }
    for (let index = this.rows.length; index < count; index++)
      this.rows.push({
        batch: this,
        index,
        entity: this.rows[0]?.entity ?? this.root.id,
        order: this.binding.order ?? 0,
        depth: 0,
        radius: 0,
        reflected: false,
      });
  }

  set(
    index: number,
    matrix: Matrix4,
    color: Color,
    opacity: number,
    velocity?: Readonly<Vec3>,
    frame?: number,
  ) {
    matrix.toArray(this.matrices, index * 16);
    color.toArray(this.colors, index * 4);
    this.colors[index * 4 + 3] = opacity;
    if (this.frames) this.frames[index] = frame!;
    const elements = matrix.elements;
    let radius: number;
    if (velocity) {
      const { x, y, z } = velocity;
      this.velocities![index * 3] = x;
      this.velocities![index * 3 + 1] = y;
      this.velocities![index * 3 + 2] = z;
      const speed = Math.sqrt(x * x + y * y + z * z);
      const height = Math.max(
        this.binding.minLength ?? 0,
        Math.abs(elements[5]) + speed * (this.binding.stretchScale ?? 1),
      );
      radius = 0.5 * Math.sqrt(elements[0] * elements[0] + height * height);
    } else if (this.binding.kind === "mesh") {
      const bounds = this.geometry.boundingSphere!;
      radius = (bounds.radius + bounds.center.length()) * matrix.getMaxScaleOnAxis();
    } else {
      radius =
        0.5 *
        Math.sqrt(
          elements[0] ** 2 +
            elements[1] ** 2 +
            elements[2] ** 2 +
            elements[4] ** 2 +
            elements[5] ** 2 +
            elements[6] ** 2,
        );
    }
    const row = this.rows[index]!;
    row.radius = radius + (this.binding.displacement ?? 0);
    row.reflected = velocity ? elements[0] < 0 : matrix.determinantAffine() < 0;
  }

  collect(camera: Camera, frustum: Frustum, ordered: { push(row: ParticleRow): void }) {
    const visible = this.root.visible;
    for (const span of this.spans) span.mesh.visible = false;
    this.used = this.visibleRows = this.omittedRows = 0;
    if (!visible) return;
    const sheet = this.surface.particle?.flipbook;
    if (sheet) {
      const { width, height } = this.surface.material.map!;
      const flow = this.surface.flow;
      if (flow && (flow.width % sheet.cols || flow.height % sheet.rows)) {
        const emitter = this.binding.particles.emitter ?? this.binding.kind;
        throw new RangeError(
          `[graphics3D] ${emitter}.flowMap grid must divide the ${flow.width}x${flow.height} texture`,
        );
      }
      if (width % sheet.cols || height % sheet.rows) {
        const field = width % sheet.cols ? "flipbookCols" : "flipbookRows";
        const emitter = this.binding.particles.emitter ?? this.binding.kind;
        throw new RangeError(
          `[graphics3D] ${emitter}.${field} must evenly divide the ${width}x${height} texture`,
        );
      }
    }
    const view = camera.matrixWorldInverse.elements;
    for (let index = 0; index < this.count; index++) {
      const row = this.rows[index]!;
      const center = extent.center.fromArray(this.matrices, index * 16 + 12);
      extent.radius = row.radius;
      if (!frustum.intersectsSphere(extent)) continue;
      row.depth = view[2] * center.x + view[6] * center.y + view[10] * center.z + view[14];
      this.visibleRows++;
      ordered.push(row);
    }
  }

  submit(
    first: number,
    reflected: boolean,
    ordered: readonly (ParticleRow | { mesh: Mesh })[],
    draws: Drawable[],
    accepted: boolean,
  ) {
    let ownerRow = this.rows[0]!;
    let end = first + 1;
    while (end < ordered.length) {
      const next = ordered[end]!;
      if (
        !("batch" in next) ||
        next.reflected !== reflected ||
        next.batch.geometry !== this.geometry ||
        next.batch.surface !== this.surface ||
        next.batch.layer !== this.layer
      )
        break;
      // A reversed camera sees the opposite row first. Keep the same physical owner.
      if (next.entity < ownerRow.entity) ownerRow = next;
      end++;
    }
    if (!accepted) {
      for (let i = first; i < end; i++) (ordered[i] as ParticleRow).batch.omittedRows++;
      return end;
    }
    const count = end - first;
    const owner = ownerRow.batch;
    const span = owner.reserve(owner.used++, count);
    if (owner.ledger?.tracking && !owner.ledger.isLive(span.id))
      span.id = owner.ledger.create({
        resourceClass: "buffer",
        owner: "spatial.particles:" + (owner.binding.particles.emitter ?? owner.binding.kind),
        bytes: span.bytes,
      });
    const { mesh, color } = span;
    span.additionalSources?.clear();
    span.peak = Math.max(span.peak, count);
    span.draws = 0;
    mesh.visible = true;
    mesh.material = this.surface.material;
    mesh.renderOrder = first + 1;
    mesh.count = count;
    // Three selects front-face winding once per draw. Factor the reflection into the
    // object transform and store the instance and culling bounds in its local space.
    mesh.scale.x = reflected ? -1 : 1;
    mesh.updateMatrixWorld(true);
    mesh.boundingSphere!.makeEmpty();
    mesh.boundingBox!.makeEmpty();
    for (let slot = 0; slot < count; slot++) {
      const { batch, index, radius } = ordered[first + slot] as ParticleRow;
      if (batch !== owner && owner.ledger?.tracking) {
        if (!span.additionalSources)
          mesh.userData.particleSources = span.additionalSources = new Set<ParticleRows3D>();
        span.additionalSources.add(batch.binding.particles);
      }
      const offset = index * 16;
      for (let i = 0; i < 16; i++)
        mesh.instanceMatrix.array[slot * 16 + i] = batch.matrices[offset + i]!;
      for (let i = 0; i < 4; i++) color.array[slot * 4 + i] = batch.colors[index * 4 + i]!;
      if (span.velocity)
        span.velocity.setXYZ(
          slot,
          batch.velocities![index * 3]!,
          batch.velocities![index * 3 + 1]!,
          batch.velocities![index * 3 + 2]!,
        );
      if (span.frame) span.frame.setX(slot, batch.frames![index]!);
      extent.center.fromArray(batch.matrices, offset + 12);
      if (reflected) {
        extent.center.x *= -1;
        // Billboard axes are already in view space. Only their centers are world-space.
        for (let i = this.binding.kind === "billboard" ? 12 : 0; i < 16; i += 4)
          mesh.instanceMatrix.array[slot * 16 + i] = -batch.matrices[offset + i]!;
      }
      extent.radius = radius;
      mesh.boundingSphere!.union(extent);
      mesh.boundingBox!.union(extent.getBoundingBox(bounds));
    }
    const capacity = mesh.instanceMatrix.count;
    const written = span.initialized ? count : capacity;
    span.uploadedBytes = (span.bytes / capacity) * written;
    // Both r188 backends clear updateRanges on upload. Each camera replaces
    // the whole visible prefix, so reuse a single range per attribute.
    for (const { attribute, range } of span.uploads) {
      if (written < capacity) {
        range.count = written * attribute.itemSize;
        attribute.updateRanges[0] = range;
      } else attribute.clearUpdateRanges();
      attribute.needsUpdate = true;
    }
    if (mesh !== owner.root) {
      span.draw.surface = this.surface;
      draws.push(span.draw);
    }
    return end;
  }

  report(out: BatchStats[]) {
    for (const { mesh, draws, reallocations, uploadedBytes } of this.spans) {
      if (!mesh.visible) continue;
      out.push({
        key: `particle/${this.binding.particles.emitter ?? this.binding.kind}/${mesh.id}`,
        capacity: mesh.instanceMatrix.count,
        instances: mesh.count,
        draws,
        triangles:
          draws *
          mesh.count *
          ((this.geometry.index?.count ?? this.geometry.getAttribute("position").count) / 3),
        particleSources: [
          this.binding.particles.emitter ?? this.binding.kind,
          ...Array.from(
            (mesh.userData.particleSources as Set<ParticleRows3D>) ?? [],
            (row) => row.emitter ?? this.binding.kind,
          ),
        ],
        reallocations,
        uploadedBytes: draws ? uploadedBytes : 0,
      });
    }
  }

  coverage(add: (mesh: InstancedMesh) => void) {
    for (const { mesh } of this.spans) add(mesh);
  }

  dispose() {
    for (const span of this.spans) this.release(span);
  }
}
