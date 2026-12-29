import type { App } from "@takten/core";
import {
  particleBindings3D,
  ParticleBudget3D,
  particleSourceRow,
  sampleParticleMaterial3D,
  sampleParticlePoint3D,
  type ParticleBinding3D,
} from "@takten/graphics3d";
import { affine3D, detCos, detSin, type Affine3D } from "@takten/math";
import { blendModes, showsLayer, type SurfaceProgram, type View3D } from "@takten/render";

import type { NativeRender } from "./backend";
import type { SpatialDraws } from "./spatialDraws";
import type { NativeSpatialGpu, SpatialMaterial } from "./spatialGpu";
import type { Lamp } from "./spatialLights";
import type { NativePrimitives } from "./spatialModel";
import { across, ParticleGeometry, scalar, vector } from "./spatialParticleGeometry";
import { bindProgram, withImage } from "./spatialSurface";
import { cameraPlane, unitBox, unitPlane, worldBounds, type Visibility } from "./spatialVisibility";

type Binding = Exclude<ParticleBinding3D, { kind: "light" }>;
type Solid = Extract<Binding, { kind: "mesh" | "quad" | "billboard" }>;
type Beam = Extract<Binding, { kind: "beam" }>;
const identity = affine3D.identity();
function sampleBeam(app: App, alpha: number, binding: Beam, row: number) {
  const { particles } = binding;
  const point = (input: Beam["from"]) => {
    if (input === undefined) return particles.worldPosition(row);
    return typeof input === "string"
      ? vector(particles, row, input)
      : sampleParticlePoint3D(app, input, alpha);
  };
  const a = point(binding.from),
    b = point(binding.to);
  if (!a || !b) return;
  const x = b.x - a.x,
    y = b.y - a.y,
    z = b.z - a.z;
  const length = Math.sqrt(x * x + y * y + z * z);
  if (!length) return;
  return { row, a, b, x, y, z, length, width: scalar(particles, row, binding.width) };
}

type BeamSample = NonNullable<ReturnType<typeof sampleBeam>>;

function beamTransform({ a, b, x, y, z, length, width }: BeamSample, view: View3D) {
  const side = across(view, a, b);
  return {
    m00: x,
    m10: y,
    m20: z,
    m01: side.x * width,
    m11: side.y * width,
    m21: side.z * width,
    m02: (y * side.z - z * side.y) / length,
    m12: (z * side.x - x * side.z) / length,
    m22: (x * side.y - y * side.x) / length,
    m03: (a.x + b.x) / 2,
    m13: (a.y + b.y) / 2,
    m23: (a.z + b.z) / 2,
  };
}

function solidTransform(binding: Solid, row: number, view: View3D) {
  const { particles, size = 1, rotation = "angle" } = binding;
  const position = particles.worldPosition(row);
  const dimensions = typeof size === "string" ? particles.value(size, row) : size;
  const width = typeof dimensions === "number" ? dimensions : dimensions.x;
  const height = typeof dimensions === "number" ? dimensions : dimensions.y;
  const matrix = affine3D.identity();
  if (binding.billboardMode === "velocityStretched") {
    matrix.m03 = position.x;
    matrix.m13 = position.y;
    matrix.m23 = position.z;
    const v = particles.worldVelocity?.(row) ?? vector(particles, row, "velocity");
    const p = view.pose;
    const x = v.x * p.m00 + v.y * p.m10 + v.z * p.m20,
      y = v.x * p.m01 + v.y * p.m11 + v.z * p.m21;
    const speed = Math.sqrt(x * x + y * y);
    const length = Math.max(
      binding.minLength ?? 0,
      Math.abs(height) + speed * (binding.stretchScale ?? 1),
    );
    return speed < 1e-4
      ? cameraPlane(p, matrix, width, length)
      : cameraPlane(p, matrix, width, length, y / speed, -x / speed);
  }
  const angles = typeof rotation === "string" ? particles.value(rotation, row) : rotation;
  const z = typeof angles === "number" ? angles : angles.z;
  if (binding.kind === "billboard") {
    matrix.m03 = position.x;
    matrix.m13 = position.y;
    matrix.m23 = position.z;
    return cameraPlane(view.pose, matrix, width, height, detCos(z), detSin(z));
  }
  const x = typeof angles === "number" ? 0 : angles.x;
  const y = typeof angles === "number" ? 0 : angles.y;
  const sx = detSin(x / 2),
    sy = detSin(y / 2),
    sz = detSin(z / 2);
  const cx = detCos(x / 2),
    cy = detCos(y / 2),
    cz = detCos(z / 2);
  return affine3D.fromTRS(matrix, {
    ...position,
    scaleX: width,
    scaleY: height,
    scaleZ:
      binding.kind === "quad" ? 1 : typeof dimensions === "number" ? dimensions : dimensions.z,
    qx: sx * cy * cz + cx * sy * sz,
    qy: cx * sy * cz - sx * cy * sz,
    qz: cx * cy * sz + sx * sy * cz,
    qw: cx * cy * cz - sx * sy * sz,
  });
}

function packsQuads(binding: Beam | Solid) {
  return (
    binding.kind !== "beam" &&
    binding.kind !== "mesh" &&
    !binding.material &&
    binding.blend !== "multiply" &&
    binding.blend !== "subtract"
  );
}

function sharesMaterial(
  binding: Beam | Solid,
): binding is (Beam | Solid) & { color?: number; opacity?: number } {
  return (
    !binding.material &&
    typeof binding.color !== "string" &&
    typeof binding.opacity !== "string" &&
    (binding.kind === "beam" || typeof binding.flipbookFrame !== "string")
  );
}

function appearance(
  render: NativeRender,
  binding: Binding,
  row: number,
  color = 0xffffff,
  opacity = 1,
  particleCount = 1,
) {
  const sample = sampleParticleMaterial3D(binding, row);
  const solid =
    binding.kind === "mesh" &&
    !sample &&
    binding.opacity === undefined &&
    !binding.blend &&
    !binding.softDepthRange &&
    (binding.flipbookCols ?? 1) === 1 &&
    (binding.flipbookRows ?? 1) === 1;
  const surface: SpatialMaterial = {
    particleCount,
    kind: (sample ? sample.shader.lighting === "pbr" : "lit" in binding && binding.lit)
      ? "standard"
      : "basic",
    side: binding.kind === "mesh" ? "front" : "double",
    color,
    opacity,
    program: sample && bindProgram(render, sample.shader, sample.values),
    blend: blendModes[binding.material?.blend ?? binding.blend ?? "normal"],
    sourceAlpha: binding.material?.sourceAlpha ?? binding.sourceAlpha,
    softDepthRange: binding.softDepthRange,
    alphaMode: solid ? "opaque" : "blend",
  };
  const image = render.spatialImage(binding.texture ?? 0);
  if (binding.kind === "mesh" || binding.kind === "quad" || binding.kind === "billboard") {
    const { flipbookCols: cols = 1, flipbookRows: rows = 1 } = binding;
    if (cols > 1 || rows > 1) {
      const frame =
        binding.kind === "mesh"
          ? Math.max(0, scalar(binding.particles, row, binding.flipbookFrame ?? 0))
          : -1;
      const sheet = { cols, rows, frame, blend: !!binding.flipbookBlend };
      return { ...withImage({ ...surface, sheet }, image), order: binding.order };
    }
  }
  return { ...withImage(surface, image), order: binding.order };
}

interface Quad {
  matrix: Affine3D;
  depth: number;
  row: number;
}

/** Apply effect budgets once, then orient, clip and sort the admitted rows per camera. */
export class SpatialParticles {
  private readonly budget = new ParticleBudget3D();
  private readonly active: {
    binding: Binding;
    count: number;
    total: number;
    beams?: BeamSample[];
  }[] = [];
  private readonly programs = new WeakSet<SurfaceProgram>();
  private geometry?: ParticleGeometry;
  private readonly quads: Quad[] = [];

  constructor(
    private readonly app: App,
    private readonly gpu: NativeSpatialGpu,
    private readonly primitives: NativePrimitives,
  ) {}

  private prepareBinding(binding: ParticleBinding3D) {
    if (binding.kind === "light" || !binding.material) return;
    const { shader } = binding.material;
    if (!this.programs.has(shader)) {
      this.gpu.prepare([shader]);
      this.programs.add(shader);
    }
  }

  prepare() {
    for (const binding of particleBindings3D(this.app)) this.prepareBinding(binding);
  }

  dispose() {
    this.active.length = 0;
    this.quads.length = 0;
    this.geometry = undefined;
  }

  update(lamps: Lamp[], alpha: number, measure: boolean) {
    this.active.length = 0;
    let lights = 0;
    for (const binding of this.budget.begin(this.app, measure)) {
      const total = binding.kind === "strip" ? binding.points.length : binding.particles.count;
      if (!total) continue;
      if (binding.kind === "light") {
        const count = this.budget.light(binding);
        const { particles } = binding;
        for (let row = 0; row < count; row++) {
          const p = particles.worldPosition(row);
          lamps.push({
            kind: "point",
            domain: 2,
            entity: lights++,
            binding,
            particleRow: row,
            priority: 0,
            layer: binding.layer ?? 0,
            pose: { ...identity, m03: p.x, m13: p.y, m23: p.z },
            range: scalar(particles, row, binding.range),
            intensity: scalar(particles, row, binding.intensity),
            color: scalar(particles, row, binding.color ?? 0xffffff),
          });
        }
        continue;
      }
      if (binding.kind === "ribbon" || binding.kind === "strip") {
        const count = this.budget.trail(binding, total);
        if (!count) continue;
        this.prepareBinding(binding);
        this.budget.submitTrail(2 * (count - 1));
        this.active.push({ binding, count, total });
        continue;
      }
      const batch = packsQuads(binding) || (binding.kind === "mesh" && sharesMaterial(binding));
      const cost =
        this.primitives.triangles[binding.kind === "mesh" ? (binding.shape ?? "box") : "plane"];
      this.budget.geometry(binding, batch, cost, (count) => {
        this.prepareBinding(binding);
        if (binding.kind !== "beam") {
          this.active.push({ binding, count, total });
          return count;
        }
        const beams: BeamSample[] = [];
        for (let i = 0; i < count; i++) {
          const beam = sampleBeam(this.app, alpha, binding, particleSourceRow(i, count, total));
          if (beam) beams.push(beam);
        }
        if (beams.length) this.active.push({ binding, count: beams.length, total, beams });
        return beams.length;
      });
    }
    return measure ? this.budget.report() : undefined;
  }

  draw(render: NativeRender, projection: Visibility, draws: SpatialDraws) {
    if (!this.active.length) return 0;
    let drawn = 0;
    const { quads, primitives } = this;
    const geometry = (this.geometry ??= new ParticleGeometry());
    for (const { binding, count, total, beams } of this.active) {
      if (!showsLayer(projection.view, binding.layer ?? 0)) continue;
      if (binding.kind === "ribbon" || binding.kind === "strip") {
        geometry.ribbon(binding, projection.view, total - count, total);
        const mesh = geometry.upload(this.gpu, projection);
        if (mesh === undefined) continue;
        draws.add(mesh, identity, appearance(render, binding, total - 1), projection.depth);
        drawn++;
        continue;
      }
      const { particles } = binding;
      quads.length = 0;
      const shape = binding.kind === "mesh" ? (binding.shape ?? "box") : "plane";
      const pack = packsQuads(binding);
      const common =
        !pack && sharesMaterial(binding)
          ? appearance(render, binding, 0, binding.color, binding.opacity)
          : undefined;
      for (let slot = 0; slot < count; slot++) {
        const row = beams ? beams[slot]!.row : particleSourceRow(slot, count, total);
        const matrix =
          binding.kind === "beam"
            ? beamTransform(beams![slot]!, projection.view)
            : solidTransform(binding, row, projection.view);
        const margin = binding.kind === "beam" ? 0 : binding.displacement;
        if (
          !projection.visible(worldBounds(matrix, shape === "plane" ? unitPlane : unitBox, margin))
        )
          continue;
        drawn++;
        if (pack) {
          quads.push({ matrix, depth: projection.depth, row });
          continue;
        }
        const material =
          common ??
          appearance(
            render,
            binding,
            row,
            scalar(particles, row, binding.color ?? 0xffffff),
            scalar(particles, row, binding.opacity ?? 1),
          );
        draws.add(primitives.meshes[shape], matrix, material, projection.depth);
      }
      if (!quads.length || binding.kind === "beam") continue;
      const { flipbookCols: cols = 1, flipbookRows: rows = 1 } = binding;
      if (binding.blend !== "add") quads.sort((a, b) => b.depth - a.depth);
      geometry.begin(4 * quads.length);
      for (const { matrix, row } of quads) {
        geometry.quad(
          matrix,
          scalar(particles, row, binding.color ?? 0xffffff),
          scalar(particles, row, binding.opacity ?? 1),
          cols > 1 || rows > 1 ? scalar(particles, row, binding.flipbookFrame ?? 0) : undefined,
        );
      }
      const mesh = geometry.upload(this.gpu, projection);
      if (mesh !== undefined)
        draws.add(
          mesh,
          identity,
          appearance(render, binding, 0, 0xffffff, 1, quads.length),
          projection.depth,
        );
    }
    return drawn;
  }
}
