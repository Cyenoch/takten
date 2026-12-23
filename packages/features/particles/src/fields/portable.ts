import { HZ } from "../program/emission";
import type { ProgramSource } from "../program/sources";
import {
  planFluidField,
  type FluidFieldLimits,
  type FluidFieldOptions,
  type FluidInjection,
} from "./plan";

export type FluidField2D = ReturnType<typeof createFluidField2D>;

/** Presentation only. Call step once per particle tick, before any view reads the field. */
export function createFluidField2D(options: FluidFieldOptions, limits?: FluidFieldLimits) {
  const plan = planFluidField("portable", options, limits);
  const { width, height, cells, pressureIterations, buoyancy, dissipation } = plan;
  const open = plan.faces();
  const input = new Float32Array(12);
  const velocity = new Float32Array(4 * cells);
  const material = new Float32Array(4 * cells);
  const next = new Float32Array(4 * cells);
  const paint = new Float32Array(4 * cells);
  let pressure = new Float32Array(cells);
  let scratch = new Float32Array(cells);
  let tick = 0;
  let revision = 0;
  const row = 4 * width;
  const keep = 1 - dissipation;

  function advect() {
    for (let i = 0; i < cells; i++) {
      const faces = open[i]!;
      if (!faces) continue;
      const k = 4 * i;
      // Backtrace at most one cell on each axis. A diagonal needs both adjacent faces open.
      const dx = -0.5 * (velocity[k]! + (faces & 1 ? velocity[k - 4]! : 0));
      const dy = -0.5 * (velocity[k + 1]! + (faces & 4 ? velocity[k - row + 1]! : 0));
      const sx = faces & (dx < 0 ? 1 : 2) ? (dx < 0 ? -1 : 1) : 0;
      const sy = faces & (dy < 0 ? 4 : 8) ? (dy < 0 ? -width : width) : 0;
      const x = 4 * (i + sx),
        y = 4 * (i + sy);
      const diagonal = open[i + sx + sy] ? 4 * (i + sx + sy) : k;
      const u = Math.min(1, Math.abs(dx)),
        v = Math.min(1, Math.abs(dy));
      const a = (1 - u) * (1 - v),
        b = u * (1 - v),
        c = (1 - u) * v,
        d = u * v;
      const rx = (i % width) - input[0]!,
        ry = Math.floor(i / width) - input[1]!;
      const weight = input[3] ? Math.max(0, 1 - (rx * rx + ry * ry) / (input[3] * input[3])) : 0;
      for (let j = 0; j < 3; j++) {
        const value =
          a * material[k + j]! +
          b * material[x + j]! +
          c * material[y + j]! +
          d * material[diagonal + j]!;
        paint[k + j] = Math.min(1, keep * value + weight * input[8 + j]!);
      }
      paint[k + 3] = Math.max(paint[k]!, paint[k + 1]!, paint[k + 2]!);
      const vx = a * velocity[k]! + b * velocity[x]! + c * velocity[y]! + d * velocity[diagonal]!;
      const vy =
        a * velocity[k + 1]! +
        b * velocity[x + 1]! +
        c * velocity[y + 1]! +
        d * velocity[diagonal + 1]!;
      next[k] = faces & 2 ? Math.max(-1, Math.min(1, keep * vx + weight * input[4]!)) : 0;
      next[k + 1] =
        faces & 8
          ? Math.max(-1, Math.min(1, keep * vy + weight * input[5]! + buoyancy * paint[k + 1]!))
          : 0;
    }
  }

  function project() {
    // The positive face belongs to this cell. Its neighbor reads the very same flux.
    for (let i = 0; i < cells; i++) {
      const faces = open[i]!,
        k = i * 4;
      velocity[k + 3] =
        next[k]! +
        next[k + 1]! -
        (faces & 1 ? next[k - 4]! : 0) -
        (faces & 4 ? next[k - row + 1]! : 0);
      pressure[i] = 0;
      material[k] = paint[k]!;
      material[k + 1] = paint[k + 1]!;
      material[k + 2] = paint[k + 2]!;
      material[k + 3] = paint[k + 3]!;
    }
    for (let n = 0; n < pressureIterations; n++) {
      for (let i = 0; i < cells; i++) {
        const faces = open[i]!;
        let sum = 0,
          count = 0;
        if (faces & 1) {
          sum += pressure[i - 1]!;
          count++;
        }
        if (faces & 2) {
          sum += pressure[i + 1]!;
          count++;
        }
        if (faces & 4) {
          sum += pressure[i - width]!;
          count++;
        }
        if (faces & 8) {
          sum += pressure[i + width]!;
          count++;
        }
        scratch[i] = count ? (sum - velocity[4 * i + 3]!) / count : 0;
      }
      const previous = pressure;
      pressure = scratch;
      scratch = previous;
    }
    for (let i = 0; i < cells; i++) {
      const faces = open[i]!,
        k = i * 4,
        p = pressure[i]!;
      velocity[k] = faces & 2 ? next[k]! - (pressure[i + 1]! - p) : 0;
      velocity[k + 1] = faces & 8 ? next[k + 1]! - (pressure[i + width]! - p) : 0;
    }
  }

  function sample(x: number, y: number) {
    const column = Math.round(x),
      line = Math.round(y);
    if (!Number.isFinite(x) || !Number.isFinite(y))
      throw new RangeError("fluid: non-finite sample position");
    if (column < 0 || column >= width || line < 0 || line >= height) return { x: 0, y: 0, z: 0 };
    const i = line * width + column,
      faces = open[i]!,
      k = i * 4;
    const u = x - column + 0.5,
      v = y - line + 0.5;
    return {
      x: (faces & 1 ? (1 - u) * velocity[k - 4]! : 0) + u * velocity[k]!,
      y: (faces & 4 ? (1 - v) * velocity[k - row + 1]! : 0) + v * velocity[k + 1]!,
      z: 0,
    };
  }

  // The program's field module integrates acceleration over dt. Applied to a
  // zeroed velocity, this gives a tracer one sampled displacement per tick.
  const tracers: ProgramSource = {
    kind: "field",
    access: "host",
    space: "local",
    sample(at) {
      if (at !== tick) return undefined;
      return {
        revision: String(revision),
        value: ({ x, y }) => {
          const flow = sample(x, y);
          return { x: flow.x * HZ * HZ, y: flow.y * HZ * HZ, z: 0 };
        },
      };
    },
  };
  return {
    plan,
    tracers,
    sample,
    /** Borrowed RGBA planes. Positive-face speed XYZ and pre-projection divergence. */
    velocity,
    /** Dye, heat, density, maximum coverage. */
    material,
    get tick() {
      return tick;
    },
    get revision() {
      return revision;
    },
    step(source?: FluidInjection) {
      plan.injection(input, source);
      advect();
      project();
      tick++;
      revision++;
    },
    reset() {
      velocity.fill(0);
      material.fill(0);
      tick = 0;
      revision++;
    },
  };
}
