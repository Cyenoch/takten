import { Assets } from "@takten/assets";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { modelInstance, type ModelInstance } from "./models";
import type { App } from "@takten/core";
import {
  ParticleBudget3D,
  particleSourceRow as sourceRow,
  sampleParticleMaterial3D,
  sampleParticleRibbon3D,
  sampleParticlePoint3D,
  type ParticleBinding3D,
  type ParticleRows3D,
  type RibbonPoint3D,
} from "@takten/graphics3d";
import {
  blendModes,
  type BatchStats,
  type PhysicalResourceLedger,
  type View3D,
} from "@takten/render";
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Mesh,
  Vector3,
  InstancedMesh,
  PointLight,
  Matrix4,
  Euler,
  Quaternion,
  type Scene,
  type Object3D,
  type Camera,
} from "three";
import type { Drawable } from "./instances";
import type { Surfaces } from "./materials";
import { ParticleBatch } from "./particleBatch";

function scalar(rows: ParticleRows3D, row: number, input: number | string) {
  const n = typeof input === "number" ? input : rows.value(input, row);
  if (typeof n !== "number" || !Number.isFinite(n))
    throw new Error(`[graphics3D] expected a finite scalar for ${input} at row ${row}`);
  return n;
}

type Ribbon = Extract<ParticleBinding3D, { kind: "strip" | "ribbon" }>;

function stripGeometry(capacity: number, centerline: boolean) {
  const geometry = new BufferGeometry();
  for (const [name, width] of [
    ["position", 3],
    ["color", 4],
    ["uv", 2],
  ] as const) {
    geometry.setAttribute(
      name,
      new BufferAttribute(new Float32Array(2 * capacity * width), width).setUsage(DynamicDrawUsage),
    );
  }
  geometry.setIndex(
    new BufferAttribute(new Uint32Array((capacity - 1) * 6), 1).setUsage(DynamicDrawUsage),
  );
  if (centerline)
    geometry.setAttribute(
      "tkRibbon",
      new BufferAttribute(new Float32Array(capacity * 8), 4).setUsage(DynamicDrawUsage),
    );
  return geometry;
}

function writeStrip(geometry: BufferGeometry, binding: Ribbon, first: number, end: number) {
  const positions = geometry.getAttribute("position") as BufferAttribute;
  const uv = geometry.getAttribute("uv");
  const colors = geometry.getAttribute("color");
  const ribbon = geometry.getAttribute("tkRibbon");
  const index = geometry.getIndex()!;
  const tint = new Color();
  const offset = new Vector3();
  const before = new Vector3();
  let halfWidth = 0;
  let previous: RibbonPoint3D | undefined;
  let start = 0;
  let vertices = 0;
  let indices = 0;
  let distance = 0;
  // Fit one texture to each continuous run, preserving relative world distances.
  function finishRun() {
    if (distance > 0) {
      for (let i = start; i < vertices; i++) uv.setX(i, uv.getX(i) / distance);
    }
    if (ribbon) {
      // Only use neighbours in the same continuous run. A hairpin uses its outgoing tangent.
      for (let i = start; i < vertices; i += 2) {
        const next = Math.min(i + 2, vertices - 2);
        before.fromBufferAttribute(positions, Math.max(start, i - 2));
        offset.fromBufferAttribute(positions, next).sub(before);
        if (offset.lengthSq() < 1e-12) {
          before.fromBufferAttribute(positions, i);
          offset.fromBufferAttribute(positions, next).sub(before);
        }
        if (offset.lengthSq() > 0) offset.normalize();
        else offset.set(1, 0, 0);
        ribbon.setXYZ(i, offset.x, offset.y, offset.z);
        ribbon.setXYZ(i + 1, offset.x, offset.y, offset.z);
      }
    }
    start = vertices;
    distance = 0;
  }
  for (let row = first; row < end; row++) {
    const point = sampleParticleRibbon3D(binding, row);
    if (previous) {
      const a = offset.subVectors(point.from, previous.from).length();
      const b = offset.subVectors(point.to, previous.to).length();
      if (
        point.segment !== previous.segment ||
        Math.max(a, b) > (binding.breakDistance ?? Infinity)
      ) {
        finishRun();
      } else {
        if (!a && !b) continue;
        distance += (a + b) / 2;
        index.setXYZ(indices, vertices - 2, vertices - 1, vertices);
        index.setXYZ(indices + 3, vertices, vertices - 1, vertices + 1);
        indices += 6;
      }
    }
    previous = point;
    tint.setHex(point.color);
    if (ribbon) {
      const width =
        binding.kind === "strip" ? binding.width! : scalar(binding.particles, row, binding.width!);
      if (width < 0)
        throw new RangeError(`[graphics3D] ribbon.width must be nonnegative at row ${row}`);
      ribbon.setW(vertices, -width / 2);
      ribbon.setW(vertices + 1, width / 2);
      halfWidth = Math.max(halfWidth, width / 2);
    }
    for (const p of [point.from, point.to]) {
      positions.setXYZ(vertices, p.x, p.y, p.z);
      colors.setXYZW(vertices, tint.r, tint.g, tint.b, point.opacity);
      uv.setXY(vertices, distance, vertices % 2);
      vertices++;
    }
  }
  finishRun();
  geometry.setDrawRange(0, indices);
  if (!indices) return false;
  // The spare capacity must not contribute stale points to culling or transparent sort depth.
  for (let i = vertices; i < positions.count; i++) positions.copyAt(i, positions, vertices - 1);
  geometry.computeBoundingSphere();
  if (ribbon) {
    geometry.boundingSphere!.radius += halfWidth;
    geometry.computeBoundingBox();
    geometry.boundingBox!.expandByScalar(halfWidth);
    ribbon.needsUpdate = true;
  }
  if (binding.material?.shader.spatial.normal) {
    // Three computes vertex normals over the entire index buffer, including spare capacity.
    index.array.fill(0, indices);
    geometry.computeVertexNormals();
  }
  positions.needsUpdate = uv.needsUpdate = colors.needsUpdate = index.needsUpdate = true;
  return true;
}

function removeStrip(mesh: Mesh) {
  mesh.removeFromParent();
  mesh.geometry.dispose();
  mesh.dispose();
}

type Solid = Extract<ParticleBinding3D, { kind: "mesh" | "quad" | "billboard" }>;
type Beam = Extract<ParticleBinding3D, { kind: "beam" }>;
type Shape = "plane" | "box" | "sphere" | "cylinder";

function vector(rows: ParticleRows3D, row: number, name: string) {
  const point = rows.value(name, row);
  if (typeof point === "number")
    throw new Error(`[graphics3D] expected a vector for ${name} at row ${row}`);
  return point;
}

function endPoint(app: App, alpha: number, rows: ParticleRows3D, row: number, input: Beam["from"]) {
  if (input === undefined) return rows.worldPosition(row);
  return typeof input === "string"
    ? vector(rows, row, input)
    : sampleParticlePoint3D(app, input, alpha);
}

const across = new Vector3();
const normal = new Vector3();
const basis = new Matrix4();

// A segment rotates only about its own axis. Looking down it must still produce a finite basis.
export function alignBeam(mesh: Object3D, along: Vector3, camera: Camera) {
  normal.setFromMatrixColumn(camera.matrixWorld, 2);
  across.crossVectors(normal, along);
  if (across.lengthSq() < 1e-12) {
    normal.setFromMatrixColumn(camera.matrixWorld, 1);
    across.crossVectors(normal, along);
  }
  across.normalize();
  normal.crossVectors(along, across);
  mesh.quaternion.setFromRotationMatrix(basis.makeBasis(along, across, normal));
  mesh.updateMatrixWorld(true);
}

const position = new Vector3();
const size = new Vector3();
const rotation = new Euler();
const orientation = new Quaternion();
const matrix = new Matrix4();
const tint = new Color();

function transform(binding: Solid, row: number) {
  const { particles, rotation: angles, size: scale = 1 } = binding;
  position.copy(particles.worldPosition(row));
  const dimensions = typeof scale === "string" ? particles.value(scale, row) : scale;
  if (typeof dimensions === "number") size.setScalar(dimensions);
  else size.copy(dimensions);
  if (binding.kind !== "mesh") size.z = 1;
  const angle = binding.billboardMode === "velocityStretched" ? 0 : (angles ?? "angle");
  const value = typeof angle === "string" ? particles.value(angle, row) : angle;
  if (typeof value === "number") rotation.set(0, 0, value);
  else if (binding.kind === "billboard") rotation.set(0, 0, value.z);
  else rotation.set(value.x, value.y, value.z);
  orientation.setFromEuler(rotation);
}

function trim(objects: (Mesh | PointLight)[], count: number) {
  while (objects.length > count) {
    const object = objects.pop()!;
    object.removeFromParent();
    object.dispose();
  }
}

function rigidShape(model: ModelInstance, binding: Solid, needsUv: boolean) {
  const { slot } = binding;
  const parts: BufferGeometry[] = [];
  model.root.updateMatrixWorld(true);
  model.root.traverseVisible((mesh) => {
    if (!(mesh instanceof Mesh)) return;
    if (Array.isArray(mesh.material) || "isSkinnedMesh" in mesh || mesh.morphTargetInfluences)
      throw new Error(model.path + ": expected rigid primitives for particle output");
    if (slot !== undefined && model.slot(mesh.material) !== slot) return;
    if (needsUv && !mesh.geometry.hasAttribute("uv")) {
      const emitter = binding.particles.emitter ?? binding.kind;
      const name = model.slot(mesh.material) ?? mesh.name;
      throw new Error(
        `[render-pixi] ${emitter}: ${model.path} slot "${name}" requires TEXCOORD_0 for particle UVs`,
      );
    }
    const instances = mesh instanceof InstancedMesh ? mesh.count : 1;
    for (let i = 0; i < instances; i++) {
      const transform = mesh.matrixWorld.clone();
      if (mesh instanceof InstancedMesh) {
        mesh.getMatrixAt(i, matrix);
        transform.multiply(matrix);
      }
      const part: BufferGeometry = mesh.geometry.index
        ? mesh.geometry.toNonIndexed()
        : mesh.geometry.clone();
      for (const [key, attribute] of Object.entries(part.attributes)) {
        if (key !== "position" && key !== "normal" && !(needsUv && key === "uv")) {
          part.deleteAttribute(key);
          continue;
        }
        // A slot can mix packed and float attributes across primitives. Bake transforms
        // in float and give Three's merge operation one layout for each attribute.
        if (attribute.array instanceof Float32Array) continue;
        const values = new Float32Array(attribute.count * attribute.itemSize);
        for (let vertex = 0; vertex < attribute.count; vertex++)
          for (let c = 0; c < attribute.itemSize; c++)
            values[vertex * attribute.itemSize + c] = attribute.getComponent(vertex, c);
        part.setAttribute(key, new BufferAttribute(values, attribute.itemSize));
      }
      if (!part.getAttribute("normal")) part.computeVertexNormals();
      part.applyMatrix4(transform);
      if (transform.determinant() < 0) {
        for (const attribute of Object.values(part.attributes)) {
          for (let j = 0; j < attribute.count; j += 3) {
            for (let c = 0; c < attribute.itemSize; c++) {
              const first = attribute.getComponent(j, c);
              attribute.setComponent(j, c, attribute.getComponent(j + 1, c));
              attribute.setComponent(j + 1, c, first);
            }
          }
        }
      }
      parts.push(part);
    }
  });
  if (!parts.length) throw new Error(model.path + ": no rigid particle geometry for slot " + slot);
  if (parts.length === 1) return parts[0]!;
  const geometry = mergeGeometries(parts);
  if (!geometry) throw new Error(model.path + ": inconsistent rigid particle geometry");
  return geometry;
}

interface ParticleShape {
  readonly geometry: BufferGeometry;
  readers: number;
}

// A model revision owns one transformed rigid shape per slot and layout across
// offscreen preparation and live scenes. Per-play row buffers stay private.
const shapes = new WeakMap<ModelInstance["resources"], Map<string, ParticleShape>>();

export class ParticleDraws {
  private readonly models = new Map<
    string,
    { model: ModelInstance; shape: ParticleShape; layout: string; used: boolean }
  >();
  private modelGeometry(app: App, handle: number, binding: Solid) {
    const needsUv = binding.material ? binding.material.shader.spatial.uv : !!binding.texture;
    const layout = (needsUv ? "uv/" : "plain/") + (binding.slot ?? "");
    const key = handle + "/" + layout;
    const previous = this.models.get(key);
    if (previous?.model.current()) {
      previous.used = true;
      return previous.shape.geometry;
    }
    const model = modelInstance(app.get(Assets), handle, "");
    if (!model) return;
    let slots = shapes.get(model.resources);
    if (!slots) shapes.set(model.resources, (slots = new Map()));
    let shape = slots.get(layout);
    if (!shape) {
      try {
        shape = { geometry: rigidShape(model, binding, needsUv), readers: 0 };
      } catch (error) {
        model.dispose();
        throw error;
      }
      slots.set(layout, shape);
    }
    shape.readers++;
    if (previous) {
      this.models.delete(key);
      this.releaseShape(previous);
    }
    this.models.set(key, { model, shape, layout, used: true });
    return shape.geometry;
  }

  private releaseShape({
    shape,
    model,
    layout,
  }: {
    shape: ParticleShape;
    model: ModelInstance;
    layout: string;
  }) {
    for (const [binding, batch] of this.batches)
      if (batch.geometry === shape.geometry) {
        batch.dispose();
        this.batches.delete(binding);
      }
    if (--shape.readers === 0) {
      shapes.get(model.resources)!.delete(layout);
      shape.geometry.dispose();
    }
    model.dispose();
  }

  private readonly budget = new ParticleBudget3D();
  get availableBatches() {
    return this.budget.availableBatches;
  }
  report() {
    return this.budget.report();
  }

  visibility() {
    return Array.from(this.batches.values(), (batch) => batch.visibility());
  }

  reportBatches(out: BatchStats[]) {
    for (const batch of this.batches.values()) batch.report(out);
  }

  /** Project only on diagnostic frames. A batch contributes one enclosing box. */
  coverage(view: View3D, projectionView: Matrix4, minNdc: number) {
    const box = new Box3();
    let area = 0;
    function add(mesh: Mesh) {
      if (!mesh.visible || (!Array.isArray(mesh.material) && !mesh.material.visible)) return;
      if (mesh instanceof InstancedMesh && !mesh.boundingBox) mesh.computeBoundingBox();
      box.setFromObject(mesh).applyMatrix4(projectionView);
      if (box.max.z < minNdc || box.min.z > 1) return;
      const w = Math.min(1, box.max.x) - Math.max(-1, box.min.x);
      const h = Math.min(1, box.max.y) - Math.max(-1, box.min.y);
      if (w > 0 && h > 0) area += w * h;
    }
    for (const mesh of this.scene.children)
      if (mesh instanceof InstancedMesh && mesh.userData.particles && mesh.userData.entities)
        add(mesh);
    for (const mesh of this.strips.values()) if (mesh.geometry.drawRange.count) add(mesh);
    for (const batch of this.batches.values()) batch.coverage(add);
    for (const pool of this.objects.values())
      for (const mesh of pool) if (mesh instanceof Mesh) add(mesh);
    return (area * view.viewport.width * view.viewport.height) / 4;
  }
  private readonly strips = new Map<Ribbon, Mesh>();
  private readonly batches = new Map<Solid, ParticleBatch>();
  private readonly objects = new Map<ParticleBinding3D, (Mesh | PointLight)[]>();

  constructor(
    private readonly scene: Scene,
    private readonly surfaces: Surfaces,
    private readonly geometryFor: (shape: Shape) => BufferGeometry,
    private readonly countBatch: (mesh: InstancedMesh) => void,
    private readonly ledger?: PhysicalResourceLedger,
  ) {}

  private pool(binding: ParticleBinding3D) {
    let pool = this.objects.get(binding);
    if (!pool) this.objects.set(binding, (pool = []));
    return pool;
  }

  sync(app: App, alpha: number, draws: Drawable[], scratch?: readonly ParticleBinding3D[]) {
    for (const entry of this.models.values()) entry.used = false;
    const stale = new Set(this.strips.keys());
    const retired = new Set(this.batches.keys());
    const removed = new Set(this.objects.keys());
    for (const binding of this.budget.begin(app, true, scratch)) {
      const requested = binding.kind === "strip" ? binding.points.length : binding.particles.count;
      if (!requested) continue;
      if (binding.kind !== "strip" && binding.kind !== "ribbon") {
        const { particles, layer = 0 } = binding;
        if (binding.kind === "light") {
          removed.delete(binding);
          const pool = this.pool(binding);
          const count = this.budget.light(binding);
          for (let row = 0; row < count; row++) {
            let light = pool[row] as PointLight | undefined;
            if (!light) {
              light = new PointLight();
              light.userData.binding = binding;
              light.userData.row = row;
              this.scene.add(light);
              pool.push(light);
            }
            light.color.setHex(scalar(particles, row, binding.color ?? 0xffffff));
            light.intensity = scalar(particles, row, binding.intensity);
            light.distance = scalar(particles, row, binding.range);
            light.position.copy(particles.worldPosition(row));
            draws.push({ root: light, layer, surface: undefined });
          }
          trim(pool, count);
        } else {
          const batch =
            binding.kind !== "beam" &&
            !binding.material &&
            binding.blend !== "multiply" &&
            binding.blend !== "subtract";
          const geometry =
            binding.kind === "mesh" && binding.model
              ? this.modelGeometry(app, binding.model, binding)
              : this.geometryFor(binding.kind === "mesh" ? (binding.shape ?? "box") : "plane");
          if (!geometry) continue;
          const cost = (geometry.index?.count ?? geometry.getAttribute("position").count) / 3;
          const opaque =
            binding.kind === "mesh" &&
            !binding.model &&
            binding.opacity === undefined &&
            !binding.blend &&
            !binding.softDepthRange &&
            !binding.wrap &&
            !binding.forwardScatter &&
            (binding.flipbookCols ?? 1) === 1 &&
            (binding.flipbookRows ?? 1) === 1;
          this.budget.geometry(
            binding,
            batch,
            cost,
            (count) => {
              if (batch && !opaque) {
                retired.delete(binding);
                this.transparent(binding, geometry, draws, count);
                return count;
              }
              removed.delete(binding);
              const pool = this.pool(binding);
              if (batch) {
                this.instances(binding, geometry, pool, draws, count);
                return count;
              }
              this.blended(app, alpha, binding, pool, draws, count, geometry);
              return pool.length;
            },
            batch && !opaque,
          );
        }
        continue;
      }
      const count = this.budget.trail(binding, requested);
      if (!count) continue;
      stale.delete(binding);
      const mode = blendModes[binding.material?.blend ?? binding.blend ?? "normal"];
      const encoding = binding.material?.sourceAlpha ?? binding.sourceAlpha;
      const sample = sampleParticleMaterial3D(binding, requested - 1);
      const centerline = binding.width !== undefined;
      const particle =
        centerline || binding.softDepthRange
          ? {
              centerline,
              normal: sample?.shader.spatial.normal,
              softDepthRange: binding.softDepthRange,
            }
          : undefined;
      const surface = sample
        ? { ...this.surfaces.program(sample, "strip", 0xffffff, 1, mode, encoding), particle }
        : this.surfaces.particle({
            texture: binding.texture,
            blend: true,
            mode,
            sourceAlpha: encoding,
            plane: true,
            vertexColors: true,
            particle,
          });
      let mesh = this.strips.get(binding);
      if (!mesh) {
        mesh = new Mesh(stripGeometry(count, centerline), surface.material);
        if (binding.kind === "ribbon") mesh.userData.particles = binding.particles;
        else mesh.userData.particleStrip = true;
        this.strips.set(binding, mesh);
        this.scene.add(mesh);
      } else if (mesh.geometry.getAttribute("position").count < count * 2) {
        mesh.geometry.dispose();
        mesh.geometry = stripGeometry(count * 2, centerline);
      }
      mesh.material = surface.material;
      mesh.renderOrder = binding.order ?? 0;
      // Trimming a trail must keep the newest endpoint attached to the blade.
      mesh.visible = writeStrip(mesh.geometry, binding, requested - count, requested);
      if (mesh.visible) {
        if (!centerline) mesh.geometry.boundingBox = null;
        this.budget.submitTrail(mesh.geometry.drawRange.count / 3);
        draws.push({ root: mesh, layer: binding.layer ?? 0, surface });
      }
    }
    for (const binding of stale) {
      removeStrip(this.strips.get(binding)!);
      this.strips.delete(binding);
    }
    for (const binding of retired) {
      this.batches.get(binding)?.dispose();
      this.batches.delete(binding);
    }
    for (const [key, entry] of this.models) {
      if (entry.used) continue;
      this.releaseShape(entry);
      this.models.delete(key);
    }
    for (const binding of removed) {
      trim(this.objects.get(binding)!, 0);
      this.objects.delete(binding);
    }
  }

  private transparent(binding: Solid, geometry: BufferGeometry, draws: Drawable[], count: number) {
    const { texture, lit, blend, sourceAlpha, particles } = binding;
    const { flipbookCols: cols = 1, flipbookRows: rows = 1 } = binding;
    const smoke =
      binding.wrap || binding.forwardScatter
        ? { wrap: binding.wrap ?? 0, forwardScatter: binding.forwardScatter ?? 0 }
        : undefined;
    const flipbook =
      cols > 1 || rows > 1 ? { cols, rows, blend: binding.flipbookBlend ?? false } : undefined;
    const surface = this.surfaces.particle({
      texture,
      lit,
      blend: true,
      mode: blendModes[blend ?? "normal"],
      sourceAlpha,
      plane: binding.kind !== "mesh",
      vertexColors: true,
      particle:
        binding.kind === "billboard" || binding.softDepthRange || flipbook || smoke
          ? {
              flipbook,
              smoke,
              flowMap: binding.flowMap,
              flowStrength: binding.flowStrength,
              billboard:
                binding.kind === "billboard" ? (binding.billboardMode ?? "camera") : undefined,
              stretchScale: binding.stretchScale,
              minLength: binding.minLength,
              softDepthRange: binding.softDepthRange,
            }
          : undefined,
    });
    let batch = this.batches.get(binding);
    if (!batch) {
      batch = new ParticleBatch(
        binding,
        this.scene,
        geometry,
        surface,
        this.countBatch,
        this.ledger,
      );
      this.batches.set(binding, batch);
    }
    batch.begin(surface, count);
    for (let slot = 0; slot < count; slot++) {
      const row = sourceRow(slot, count, particles.count);
      transform(binding, row);
      batch.set(
        slot,
        matrix.compose(position, orientation, size),
        tint.setHex(scalar(particles, row, binding.color ?? 0xffffff)),
        scalar(particles, row, binding.opacity ?? 1),
        binding.billboardMode === "velocityStretched"
          ? (particles.worldVelocity?.(row) ?? vector(particles, row, "velocity"))
          : undefined,
        flipbook ? scalar(particles, row, binding.flipbookFrame ?? 0) : undefined,
      );
    }
    draws.push(batch);
  }

  private instances(
    binding: Solid,
    geometry: BufferGeometry,
    pool: (Mesh | PointLight)[],
    draws: Drawable[],
    count: number,
  ) {
    const { particles, layer = 0, texture = 0, lit = false, order = 0 } = binding;
    const surface = this.surfaces.particle({ texture, lit });
    let mesh = pool[0] as InstancedMesh | undefined;
    if (!mesh || mesh.instanceMatrix.count < count) {
      const capacity = mesh ? count * 2 : count;
      trim(pool, 0);
      mesh = new InstancedMesh(geometry, surface.material, capacity);
      mesh.userData.particles = particles;
      mesh.instanceMatrix.setUsage(DynamicDrawUsage);
      this.countBatch(mesh);
      pool.push(mesh);
      this.scene.add(mesh);
    }
    mesh.material = surface.material;
    mesh.renderOrder = order;
    mesh.count = count;
    for (let slot = 0; slot < count; slot++) {
      const row = sourceRow(slot, count, particles.count);
      transform(binding, row);
      mesh.setMatrixAt(slot, matrix.compose(position, orientation, size));
      mesh.setColorAt(slot, tint.setHex(scalar(particles, row, binding.color ?? 0xffffff)));
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor!.needsUpdate = true;
    mesh.boundingBox = null;
    mesh.computeBoundingSphere();
    mesh.boundingSphere!.radius += binding.displacement ?? 0;
    draws.push({ root: mesh, layer, surface });
  }

  private blended(
    app: App,
    alpha: number,
    binding: Solid | Beam,
    pool: (Mesh | PointLight)[],
    draws: Drawable[],
    count: number,
    geometry: BufferGeometry,
  ) {
    const { particles, layer = 0, texture = 0, order = 0 } = binding;
    const shape = binding.kind === "mesh" ? (binding.shape ?? "box") : "plane";
    const lit = binding.kind !== "beam" && !!binding.lit;
    let written = 0;
    for (let slot = 0; slot < count; slot++) {
      const row = sourceRow(slot, count, particles.count);
      let beamAxis;
      if (binding.kind === "beam") {
        const a = endPoint(app, alpha, particles, row, binding.from);
        const b = endPoint(app, alpha, particles, row, binding.to);
        if (!a || !b) continue;
        beamAxis = new Vector3().subVectors(b, a);
        const length = beamAxis.length();
        if (!length) continue;
        beamAxis.divideScalar(length);
        position.addVectors(a, b).multiplyScalar(0.5);
        size.set(length, scalar(particles, row, binding.width), 1);
      } else transform(binding, row);
      const mode = blendModes[binding.material?.blend ?? binding.blend ?? "normal"];
      const encoding = binding.material?.sourceAlpha ?? binding.sourceAlpha;
      const sample = sampleParticleMaterial3D(binding, row);
      const color = scalar(particles, row, binding.color ?? 0xffffff);
      const opacity = scalar(particles, row, binding.opacity ?? 1);
      const surface = sample
        ? this.surfaces.program(
            sample,
            shape === "plane" ? "plane" : "mesh",
            color,
            opacity,
            mode,
            encoding,
          )
        : this.surfaces.particle({
            texture,
            lit,
            blend: true,
            mode,
            sourceAlpha: encoding,
            plane: shape === "plane",
            particle: binding.softDepthRange
              ? { softDepthRange: binding.softDepthRange }
              : undefined,
            color,
            opacity,
          });
      let mesh = pool[written++] as Mesh | undefined;
      if (!mesh) {
        mesh = new Mesh(geometry, surface.material);
        mesh.userData.particles = particles;
        this.scene.add(mesh);
        pool.push(mesh);
      }
      mesh.geometry = geometry;
      mesh.material = surface.material;
      mesh.renderOrder = order;
      const draw: Drawable = { root: mesh, layer, surface };
      mesh.position.copy(position);
      mesh.scale.copy(size);
      if (binding.kind === "beam") {
        draws.push({ ...draw, beamAxis });
        continue;
      }
      mesh.quaternion.copy(orientation);
      mesh.updateMatrixWorld(true);
      if (binding.displacement) {
        if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
        const bounds = mesh.geometry.boundingSphere!.clone().applyMatrix4(mesh.matrixWorld);
        bounds.radius += binding.displacement;
        mesh.frustumCulled = false;
        draw.displacedBounds = bounds;
      }
      if (binding.kind === "billboard") {
        draws.push({ ...draw, billboard: { width: size.x, height: size.y, angle: rotation.z } });
      } else draws.push(draw);
    }
    trim(pool, written);
  }

  dispose() {
    for (const batch of this.batches.values()) batch.dispose();
    this.batches.clear();
    for (const entry of this.models.values()) this.releaseShape(entry);
    this.models.clear();
    for (const pool of this.objects.values()) trim(pool, 0);
    this.objects.clear();
    for (const mesh of this.strips.values()) removeStrip(mesh);
    this.strips.clear();
  }
}
