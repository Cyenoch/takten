import { sampleCurve, type Curve } from "@takten/tween";
import { roll } from "../kernel";
import { bindMotion, type compileMotion } from "./motion";
import type { Samples } from "./sources";

type Operation = (values: Float64Array, seed: number, sources: Samples) => void;
export type Stage = readonly Operation[];

type Register = { index: number; width: number };
export type Instruction =
  | { op: "ageCurve"; keys: Curve; age: number; life: number; out: number }
  | { op: "motion"; force: ReturnType<typeof compileMotion>; dt: number }
  | { op: "constant"; out: number; value: number }
  | { op: "vector"; out: number; value: number[] }
  | { op: "parameter"; time: number; name: string; out: Register; port: string }
  | { op: "curve"; curve: { slot: number; kind: "curve" }; out: number; at: number }
  | { op: "random"; out: number; key: number; lane: number }
  | { op: "normalize"; out: number; a: number }
  | { op: "cross" | "dot"; out: number; a: number; b: number }
  | { op: "multiply" | "add" | "subtract"; out: Register; a: Register; b: Register }
  | { op: "write"; index: number; value: Register; where: string; name: string };

// Bind once per asset generation. Playback runs the same straight-line stages on all hosts.
export function bindStage(instructions: readonly Instruction[]): Stage {
  return instructions.map((instruction): Operation => {
    const { op } = instruction;
    switch (op) {
      case "motion":
        return bindMotion(instruction.force, instruction.dt);
      case "constant":
        return (v) => {
          v[v.length + instruction.out] = instruction.value;
        };
      case "vector":
        return (v) => v.set(instruction.value, v.length + instruction.out);
      case "curve":
        return (v, _, samples) => {
          v[v.length + instruction.out] = samples.get(instruction.curve)(v.at(instruction.at)!);
        };
      case "ageCurve":
        return (v) => {
          v[v.length + instruction.out] = sampleCurve(
            instruction.keys,
            v[instruction.age]! / v[instruction.life]!,
          );
        };
      case "random":
        return (v, seed) => {
          v[v.length + instruction.out] = roll(instruction.key ^ seed, instruction.lane);
        };
      case "parameter": {
        const { name, out, time, port } = instruction;
        return (v, _, samples) => {
          const value = samples.parametersAt?.(v[time]!)[name];
          if (value === undefined) return;
          const index = v.length + out.index;
          if (out.width === 1 && typeof value === "number") v[index] = value;
          else if (out.width === 3 && typeof value === "object") {
            v[index] = value.x;
            v[index + 1] = value.y;
            v[index + 2] = value.z;
          } else throw new Error(port + ": incompatible parameter " + name);
        };
      }
      case "normalize": {
        const { a, out } = instruction;
        return (v) => {
          const x = v.at(a)!,
            y = v.at(a + 1)!,
            z = v.at(a + 2)!;
          const length = Math.sqrt(x * x + y * y + z * z) || 1;
          const i = v.length + out;
          v[i] = x / length;
          v[i + 1] = y / length;
          v[i + 2] = z / length;
        };
      }
      case "cross":
      case "dot": {
        const { a, b, out } = instruction;
        return (v) => {
          const x = v.at(a)!,
            y = v.at(a + 1)!,
            z = v.at(a + 2)!;
          const u = v.at(b)!,
            w = v.at(b + 1)!,
            t = v.at(b + 2)!;
          const i = v.length + out;
          if (op === "dot") v[i] = x * u + y * w + z * t;
          else {
            v[i] = y * t - z * w;
            v[i + 1] = z * u - x * t;
            v[i + 2] = x * w - y * u;
          }
        };
      }
      case "add":
      case "subtract":
      case "multiply": {
        const { a, b, out } = instruction;
        return (v) => {
          for (let i = 0; i < out.width; i++) {
            const left = v.at(a.index + (i % a.width))!,
              right = v.at(b.index + (i % b.width))!;
            v[v.length + out.index + i] =
              op === "multiply" ? left * right : op === "add" ? left + right : left - right;
          }
        };
      }
      case "write": {
        const { value, index, where, name } = instruction;
        return (v) => {
          for (let i = 0; i < value.width; i++) {
            const n = v.at(value.index + i)!;
            if (!Number.isFinite(n)) throw new Error(where + ": non-finite " + name);
            v[index + i] = n;
          }
        };
      }
      default:
        throw new Error("Unknown particle instruction " + (op satisfies never));
    }
  });
}
