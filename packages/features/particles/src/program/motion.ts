import { DataReader } from "@takten/assets";
import { detExp, detSin, detCos, type Vec3 } from "@takten/math";
import { turbulenceAt } from "../turbulence";
import type { Bindings, Samples } from "./sources";

export const particleSlots = {
  id: 0,
  age: 1,
  lifetime: 2,
  position: 3,
  velocity: 6,
  angle: 9,
  spin: 10,
} as const;
const { position: p, velocity: v } = particleSlots;
export type Force =
  | { readonly op: "drag" | "orbit"; readonly rate: number }
  | { readonly op: "field"; readonly source: string }
  | { readonly op: "gravity"; readonly acceleration: Readonly<Vec3> }
  | { readonly op: "attract" | "curl"; readonly strength: number }
  | { readonly op: "radius"; readonly radius: number }
  | { readonly op: "integrate" };

export function integrate(row: Float64Array, dt: number) {
  for (let axis = 0; axis < 3; axis++) row[p + axis]! += row[v + axis]! * dt;
  row[particleSlots.angle]! += row[particleSlots.spin]! * dt;
}

export function compileMotion(force: Force, where: string, bindings: Bindings, space: string) {
  const reader = new DataReader(force, where);
  switch (force.op) {
    case "field":
      return {
        op: force.op,
        field: bindings.require(force.source, "field", where, space),
      } as const;
    case "integrate":
      return { op: force.op } as const;
    case "drag":
    case "orbit":
      return {
        op: force.op,
        rate: reader.at("rate").number(force.op === "drag" ? 0 : undefined),
      } as const;
    case "gravity":
      return {
        op: force.op,
        values: ["x", "y", "z"].map((key) => reader.at("acceleration").at(key).number()),
      } as const;
    case "curl":
    case "attract":
      return { op: force.op, strength: reader.at("strength").number() } as const;
    case "radius":
      return { op: force.op, radius: reader.at("radius").number(0) } as const;
    default:
      return reader.fail("unknown motion operation");
  }
}

export function bindMotion(
  force: ReturnType<typeof compileMotion>,
  dt: number,
): (row: Float64Array, seed: number, samples: Samples) => void {
  switch (force.op) {
    case "integrate":
      return (row) => integrate(row, row[dt]!);
    case "drag": {
      const { rate } = force;
      return (row) => {
        const factor = detExp(Math.max(-708, -rate * row[dt]!));
        for (let i = 0; i < 3; i++) row[v + i]! *= factor;
      };
    }
    case "field": {
      const { field } = force;
      return (row, _, samples) => {
        const { x, y, z } = samples.get(field)({ x: row[p]!, y: row[p + 1]!, z: row[p + 2]! });
        row[v]! += x * row[dt]!;
        row[v + 1]! += y * row[dt]!;
        row[v + 2]! += z * row[dt]!;
      };
    }
    case "gravity": {
      const { values } = force;
      return (row) => {
        for (let i = 0; i < 3; i++) row[v + i]! += values[i]! * row[dt]!;
      };
    }
    case "orbit": {
      const { rate } = force;
      return (row) => {
        const a = rate * row[dt]!,
          s = detSin(a),
          c = detCos(a);
        const x = row[p]!,
          z = row[p + 2]!;
        row[p] = x * c + z * s;
        row[p + 2] = z * c - x * s;
      };
    }
    case "curl": {
      const { strength } = force;
      const xy = { x: 0, y: 0 },
        yz = { x: 0, y: 0 },
        zx = { x: 0, y: 0 };
      return (row) => {
        const x = row[p]!,
          y = row[p + 1]!,
          z = row[p + 2]!;
        turbulenceAt(xy, x, y);
        turbulenceAt(yz, y, z);
        turbulenceAt(zx, z, x);
        const amount = strength * row[dt]!;
        row[v]! += (xy.x + zx.y) * amount;
        row[v + 1]! += (yz.x + xy.y) * amount;
        row[v + 2]! += (zx.x + yz.y) * amount;
      };
    }
    case "attract":
    case "radius": {
      const constrain = force.op === "radius";
      const strength = constrain ? force.radius : force.strength;
      return (row) => {
        const x = row[p]!,
          y = row[p + 1]!,
          z = row[p + 2]!;
        const length = Math.sqrt(x * x + y * y + z * z);
        if (constrain) {
          const scale = length ? strength / length : 0;
          row[p] = length ? x * scale : strength;
          row[p + 1] = y * scale;
          row[p + 2] = z * scale;
        } else if (length) {
          const scale = (strength * row[dt]!) / length;
          row[v]! -= x * scale;
          row[v + 1]! -= y * scale;
          row[v + 2]! -= z * scale;
        }
      };
    }
  }
}
