import type { App } from "@takten/core";
import {
  particleBindings3D,
  sampleParticleMaterial3D,
  sampleParticlePoint3D,
  type ParticleBinding3D,
  type ParticleRows3D,
  type RibbonPoint3D,
} from "@takten/graphics3d";
import {
  blendModes,
  effectLimits,
  Render,
  type BatchStats,
  type ParticleOutputDiagnostic,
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

function section(binding: Ribbon, row: number): RibbonPoint3D {
  if (binding.kind === "strip") return binding.points[row]!;
  const { particles, edge, segment, color, opacity } = binding;
  const from = particles.worldPosition(row);
  return {
    from,
    to: edge === undefined ? from : vector(particles, row, edge),
    segment: scalar(particles, row, segment ?? 0),
    color: scalar(particles, row, color ?? 0xffffff),
    opacity: scalar(particles, row, opacity ?? 1),
  };
}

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
    const point = section(binding, row);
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

/** Cover the whole age range even when only a fraction of the emitter fits. */
function sourceRow(slot: number, count: number, total: number) {
  return count === total ? slot : Math.floor(((slot + 0.5) * total) / count);
}

const orderByPriority = { impact: 0, secondary: 1, ambient: 2 };
function rank(binding: ParticleBinding3D) {
  return orderByPriority[
    binding.kind === "strip" ? "secondary" : (binding.particles.priority ?? "secondary")
  ];
}

export class ParticleDraws {
  private readonly rows = new Set<ParticleRows3D>();
  private readonly layers: ParticleOutputDiagnostic[] = [];
  private lights = 0;
  private trailPoints = 0;

  report() {
    let particles = 0;
    for (const source of this.rows) particles += source.count;
    return {
      particles,
      lights: this.lights,
      trailPoints: this.trailPoints,
      layers: this.layers.slice(),
    };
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

  sync(app: App, alpha: number, draws: Drawable[]) {
    const stale = new Set(this.strips.keys());
    const retired = new Set(this.batches.keys());
    const removed = new Set(this.objects.keys());
    const { quality, effectUsage } = app.get(Render);
    const limits = effectLimits[quality];
    let triangles = Math.max(0, limits.triangles - effectUsage.triangles);
    let drawables = Math.max(0, limits.drawables - effectUsage.drawables);
    let points = Math.max(0, limits.trailPoints - effectUsage.trailPoints);
    this.rows.clear();
    this.layers.length = this.lights = this.trailPoints = 0;
    const bindings = Array.from(particleBindings3D(app)).sort((a, b) => rank(a) - rank(b));
    for (const binding of bindings) {
      const requested = binding.kind === "strip" ? binding.points.length : binding.particles.count;
      if (!requested) continue;
      if (binding.kind !== "strip") this.rows.add(binding.particles);
      const record = (
        admitted: number,
        reason: NonNullable<ParticleOutputDiagnostic["reason"]>,
      ) => {
        this.layers.push({
          layer: binding.layer ?? 0,
          ...(binding.kind !== "strip" &&
            binding.particles.emitter && { emitter: binding.particles.emitter }),
          kind: binding.kind,
          requested,
          admitted,
          ...(admitted < requested && { reason }),
        });
      };
      if (binding.kind !== "strip" && binding.kind !== "ribbon") {
        const { particles, layer = 0 } = binding;
        if (binding.kind === "light") {
          removed.delete(binding);
          const pool = this.pool(binding);
          const remaining = limits.lights - this.lights;
          const count = Math.min(remaining, binding.limit, requested);
          record(count, binding.limit <= remaining ? "limit" : "lights");
          this.lights += count;
          for (let row = 0; row < count; row++) {
            let light = pool[row] as PointLight | undefined;
            if (!light) {
              light = new PointLight();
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
          const geometry = this.geometryFor(
            binding.kind === "mesh" ? (binding.shape ?? "box") : "plane",
          );
          const cost = (geometry.index?.count ?? geometry.getAttribute("position").count) / 3;
          const room = batch && drawables ? requested : drawables;
          const cap =
            !batch && binding.kind !== "beam" && binding.drawableShare !== undefined
              ? Math.max(1, Math.floor(limits.drawables * binding.drawableShare))
              : requested;
          const count = Math.min(cap, requested, room, Math.floor(triangles / cost));
          const opaque =
            binding.kind === "mesh" &&
            binding.opacity === undefined &&
            !binding.blend &&
            !binding.softDepthRange &&
            (binding.flipbookCols ?? 1) === 1 &&
            (binding.flipbookRows ?? 1) === 1;
          let admitted = count;
          if (count && batch && !opaque) {
            retired.delete(binding);
            this.transparent(binding, geometry, draws, count);
          } else if (count) {
            removed.delete(binding);
            const pool = this.pool(binding);
            if (batch) this.instances(binding, geometry, pool, draws, count);
            else {
              this.blended(app, alpha, binding, pool, draws, count);
              admitted = pool.length;
            }
          }
          record(
            admitted,
            admitted < count
              ? "endpoints"
              : count === cap
                ? "limit"
                : count < room
                  ? "triangles"
                  : "drawables",
          );
          triangles -= cost * admitted;
          drawables -= batch ? Number(count > 0) : admitted;
        }
        continue;
      }
      if (requested < 2) continue;
      const maxPoints = Math.floor(triangles / 2) + 1;
      const count = drawables ? Math.min(requested, points, maxPoints) : 0;
      record(
        count < 2 ? 0 : count,
        !drawables ? "drawables" : points <= maxPoints ? "trailPoints" : "triangles",
      );
      if (count < 2) continue;
      points -= count;
      this.trailPoints += count;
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
        triangles -= mesh.geometry.drawRange.count / 3;
        drawables--;
        draws.push({ root: mesh, layer: binding.layer ?? 0, surface });
      }
    }
    for (const binding of stale) {
      removeStrip(this.strips.get(binding)!);
      this.strips.delete(binding);
    }
    for (const binding of retired) {
      this.batches.get(binding)!.dispose();
      this.batches.delete(binding);
    }
    for (const binding of removed) {
      trim(this.objects.get(binding)!, 0);
      this.objects.delete(binding);
    }
  }

  private transparent(binding: Solid, geometry: BufferGeometry, draws: Drawable[], count: number) {
    const { texture, lit, blend, sourceAlpha, particles } = binding;
    const { flipbookCols: cols = 1, flipbookRows: rows = 1 } = binding;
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
        binding.kind === "billboard" || binding.softDepthRange || flipbook
          ? {
              flipbook,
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
        mesh = new Mesh(this.geometryFor(shape), surface.material);
        mesh.userData.particles = particles;
        this.scene.add(mesh);
        pool.push(mesh);
      }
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
    for (const pool of this.objects.values()) trim(pool, 0);
    this.objects.clear();
    for (const mesh of this.strips.values()) removeStrip(mesh);
    this.strips.clear();
  }
}
