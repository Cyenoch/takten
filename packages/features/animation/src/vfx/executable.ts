import { DataReader } from "@takten/assets";
import {
  bindParticleScalars,
  type CompiledParticleProgram,
  type ParticleProgramData,
  type ParticleScalarData,
} from "@takten/particles";
import type { QualityTier } from "@takten/render";
import { readValue } from "./document";
import type { VfxField, VfxValue, VfxValues } from "./types";

export interface Inputs {
  readonly parameters: VfxValues;
  readonly constraints: readonly (readonly [string, readonly [VfxField, string][]])[];
  readonly used: readonly string[];
  readonly uniforms?: ParticleScalarData;
}

export interface VfxProfileData extends Inputs {
  readonly programs: readonly [layer: string, index: number, library?: string][];
  readonly curves: readonly string[];
  readonly locations: readonly [string, string][];
}

export interface VfxExecutable {
  readonly programs: ParticleProgramData[];
  readonly variants: VfxProfileData[];
  readonly compute?: Partial<Record<QualityTier, number>>;
  readonly portable?: Partial<Record<QualityTier, number>>;
}

export function literal(value: VfxValue, path: string) {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string") {
    const rgb = Number.parseInt(value.slice(1), 16);
    return { x: (rgb >> 16) / 255, y: ((rgb >> 8) & 255) / 255, z: (rgb & 255) / 255 };
  }
  if (value.length !== 3) throw new Error(path + ": expected a scalar or vec3 input");
  return { x: value[0]!, y: value[1]!, z: value[2]! };
}

interface BoundInputs {
  programs: Map<string, CompiledParticleProgram>;
  programParameters: Set<string>;
  uniforms: ReturnType<typeof bindParticleScalars> | undefined;
  parameters: VfxValues;
  bindParameters(input: VfxValues): Record<string, ReturnType<typeof literal>>;
}

export function bindVfxInputs(
  file: string,
  inputs: Inputs,
  shared: ReadonlyMap<string, CompiledParticleProgram>,
): BoundInputs {
  for (const value of Object.values(inputs.parameters))
    if (Array.isArray(value)) Object.freeze(value);
  const programParameters = new Set<string>();
  const programs = new Map<string, CompiledParticleProgram>();
  for (const [id, program] of shared) {
    // Each consumer owns its source diagnostics, even for the same shared instruction stream.
    const path = file + " layer " + id;
    programs.set(id, {
      ...program,
      bindings: program.bindings.forConsumer(path),
      emitters: program.emitters.map((emitter) => ({
        ...emitter,
        path: path + " -> " + emitter.path,
      })),
    });
    for (const name of program.bindings.parameters) programParameters.add(name);
  }
  return {
    programs,
    programParameters,
    uniforms: inputs.uniforms && bindParticleScalars(inputs.uniforms),
    parameters: Object.freeze(inputs.parameters),
    bindParameters(input: VfxValues) {
      for (const [name, fields] of inputs.constraints)
        for (const [field, path] of fields) readValue(new DataReader(input[name], path), field);
      return Object.fromEntries(
        inputs.used.map((name) => [name, literal(input[name]!, name)] as const),
      );
    },
  };
}
