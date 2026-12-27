import type { App } from "@takten/core";
import {
  particleBindings3D,
  sampleParticleMaterial3D,
  sampleParticlePoint3D,
  type ParticleBinding3D,
} from "@takten/graphics3d";
import { affine3D, detCos, detSin, type Affine3D } from "@takten/math";
import {
  blendModes,
  effectLimits,
  showsLayer,
  type SurfaceProgram,
  type View3D,
} from "@takten/render";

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
const priority = { impact: 0, secondary: 1, ambient: 2 };
function rank(binding: ParticleBinding3D) {
  return priority[
    binding.kind === "strip" ? "secondary" : (binding.particles.priority ?? "secondary")
  ];
}

function beamTransform(app: App, alpha: number, binding: Beam, row: number, view: View3D) {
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
  const side = across(view, a, b);
  const width = scalar(particles, row, binding.width);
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

function cell(binding: Solid, row: number, cols: number, rows: number) {
  const frame = scalar(binding.particles, row, binding.flipbookFrame ?? 0);
  return Math.min(cols * rows - 1, Math.max(0, Math.floor(frame)));
}

function appearance(
  render: NativeRender,
  binding: Binding,
  row: number,
  color = 0xffffff,
  opacity = 1,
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
    kind: "lit" in binding && binding.lit ? "standard" : "basic",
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
  if (binding.kind === "mesh" && (binding.flipbookCols || binding.flipbookRows)) {
    const { flipbookCols: cols = 1, flipbookRows: rows = 1 } = binding;
    const tile = cell(binding, row, cols, rows);
    return {
      ...withImage(
        {
          ...surface,
          uvScaleX: 1 / cols,
          uvScaleY: 1 / rows,
          uvOffsetX: (tile % cols) / cols,
          uvOffsetY: (rows - 1 - Math.floor(tile / cols)) / rows,
        },
        image,
      ),
      order: binding.order,
    };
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
  private readonly active: { binding: Binding; count: number; total: number }[] = [];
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

  update(render: NativeRender, lamps: Lamp[]) {
    this.active.length = 0;
    const limits = effectLimits[render.quality];
    let triangles = Math.max(0, limits.triangles - render.effectUsage.triangles);
    let points = Math.max(0, limits.trailPoints - render.effectUsage.trailPoints);
    let draws = Math.max(0, limits.drawables - render.effectUsage.drawables);
    let lights = 0;
    const outputs = Array.from(particleBindings3D(this.app)).sort((a, b) => rank(a) - rank(b));
    for (const binding of outputs) {
      const total = binding.kind === "strip" ? binding.points.length : binding.particles.count;
      if (!total) continue;
      if (binding.kind === "light") {
        const count = Math.min(total, binding.limit, limits.lights - lights);
        const { particles } = binding;
        for (let row = 0; row < count; row++) {
          const p = particles.worldPosition(row);
          lamps.push({
            kind: "point",
            domain: 2,
            entity: lights++,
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
      if (!draws || !triangles) continue;
      this.prepareBinding(binding);
      if (binding.kind === "ribbon" || binding.kind === "strip") {
        const count = Math.min(total, points, Math.floor(triangles / 2) + 1);
        if (count < 2) continue;
        points -= count;
        triangles -= 2 * (count - 1);
        draws--;
        this.active.push({ binding, count, total });
        continue;
      }
      const batch = packsQuads(binding) || (binding.kind === "mesh" && sharesMaterial(binding));
      const share = binding.kind === "beam" ? 1 : (binding.drawableShare ?? 1);
      const cost =
        this.primitives.triangles[binding.kind === "mesh" ? (binding.shape ?? "box") : "plane"];
      const limit = batch
        ? total
        : Math.min(draws, Math.max(1, Math.floor(limits.drawables * share)));
      const count = Math.min(total, limit, Math.floor(triangles / cost));
      if (!count) continue;
      triangles -= count * cost;
      draws -= batch ? 1 : count;
      this.active.push({ binding, count, total });
    }
  }

  draw(render: NativeRender, projection: Visibility, draws: SpatialDraws, alpha: number) {
    if (!this.active.length) return 0;
    let drawn = 0;
    const { quads, primitives } = this;
    const geometry = (this.geometry ??= new ParticleGeometry());
    for (const { binding, count, total } of this.active) {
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
        const row = count === total ? slot : Math.floor(((slot + 0.5) * total) / count);
        const matrix =
          binding.kind === "beam"
            ? beamTransform(this.app, alpha, binding, row, projection.view)
            : solidTransform(binding, row, projection.view);
        if (!matrix) continue;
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
          cell(binding, row, cols, rows),
          cols,
          rows,
        );
      }
      const mesh = geometry.upload(this.gpu, projection);
      if (mesh !== undefined)
        draws.add(mesh, identity, appearance(render, binding, 0), projection.depth);
    }
    return drawn;
  }
}
