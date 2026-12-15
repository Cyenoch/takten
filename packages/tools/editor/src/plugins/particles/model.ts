import type { CommandCall, DataSet } from "@takten/commands";
import type { ParticleEffectDef, ParticleValue } from "@takten/particles";
import type { JsonValue } from "@takten/scene";

import type { EditorService, FieldBinding } from "../../client/api";
import type { Drag } from "../../ui";

export const EFFECT_SUFFIX = ".particle.json";
export const CURVE_SUFFIX = ".curve.json";
export const GRADIENT_SUFFIX = ".gradient.json";
export const EXPONENTIAL_DAMPING_EDIT = "particles.editExponentialDamping";

/** Where a value is in an effect file. */
export type Path = readonly string[];

/** Reads and changes one effect file. */
export interface EffectEditing {
  readonly file: string;
  readonly def: ParticleEffectDef;
  /** What the file says, or undefined where it says nothing. */
  get(path: Path): JsonValue | undefined;
  /** One undo step. Undefined takes the value out, so that its default counts. */
  set(path: Path, value: unknown): void;
  setDampingMode(mode: NonNullable<ParticleEffectDef["dampingMode"]>): void;
  /** Many values, one undo step. */
  drag(path: Path): Drag<unknown>;
  field(label: string, path: Path, fallback: JsonValue): FieldBinding;
}

export function effectEditing(
  editor: Pick<EditorService, "runAll" | "connection" | "commit" | "attempt">,
  file: string,
  def: ParticleEffectDef,
): EffectEditing {
  const command = (path: Path, value?: unknown): CommandCall => ({
    name: "data.set",
    input: { file, path, ...(value !== undefined && { value }) },
  });
  const isExponentialDamping = (path: Path) =>
    path[0] === "damping" && def.dampingMode === "exponential";
  const get = (path: Path) =>
    path.reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], def) as
      JsonValue | undefined;
  const drag = (path: Path): Drag<unknown> => {
    const live = editor.connection.drag(
      isExponentialDamping(path) ? EXPONENTIAL_DAMPING_EDIT : "particles.edit",
    );
    return {
      update: (value) => live.update([command(path, value)]),
      commit: () => void editor.commit(live),
      bail: () => void editor.attempt(live.bail()),
    };
  };
  const set = (path: Path, value: unknown) =>
    void editor.runAll(isExponentialDamping(path) ? EXPONENTIAL_DAMPING_EDIT : "data.set", [
      command(path, value),
    ]);
  return {
    file,
    def,
    get,
    set,
    setDampingMode(mode) {
      if (mode === (def.dampingMode ?? "linear")) return;
      void editor.runAll("particles.edit", [
        command(["damping"]),
        command(["dampingMode"], mode === "linear" ? undefined : mode),
      ]);
    },
    drag,
    field: (label, path, fallback) => ({
      label,
      value: get(path) ?? fallback,
      readOnly: false,
      set: (value) => set(path, value),
      drag: () => drag(path),
    }),
  };
}

type CurveSource = Extract<ParticleValue, { readonly min: number }>["curve"];

/** A `ParticleValue` taken apart. Without `max` every particle has the same value. */
export interface ValueParts {
  readonly min: number;
  readonly max?: number | undefined;
  readonly curve?: CurveSource | undefined;
}

export function partsOf(value: ParticleValue): ValueParts {
  if (typeof value === "number") return { min: value };
  if ("min" in value) return value;
  return { min: value[0], max: value[1] };
}

/** The shortest way to write it. */
export function valueOf({ min, max, curve }: ValueParts): ParticleValue {
  if (curve !== undefined) return { min, ...(max !== undefined && { max }), curve };
  return max === undefined ? min : [min, max];
}

/** The effect file and those that follow it where particles end, with their content. */
export function chainOf(
  data: DataSet,
  fileOf: (path: string) => string,
  path: string,
): ReadonlyMap<string, ParticleEffectDef> {
  const chain = new Map<string, ParticleEffectDef>();
  let next: string | ParticleEffectDef | undefined = path;
  while (next !== undefined) {
    if (typeof next !== "string") {
      next = next.onDeath?.effect;
      continue;
    }
    const def = data.get(fileOf(next)) as unknown as ParticleEffectDef | undefined;
    if (!def || chain.has(next)) break;
    chain.set(next, def);
    next = def.onDeath?.effect;
  }
  return chain;
}

/** The effect with the curves and gradients it names in it, as the session has them now. */
export function withCurves(
  data: DataSet,
  fileOf: (path: string) => string,
  def: ParticleEffectDef,
): ParticleEffectDef {
  const fill = (value: unknown): unknown => {
    if (typeof value === "string") {
      return /\.(?:curve|gradient)\.json$/.test(value) ? (data.get(fileOf(value)) ?? value) : value;
    }
    if (Array.isArray(value)) return value.map(fill);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, inside]) => [key, fill(inside)]));
  };
  return fill(def) as ParticleEffectDef;
}

/** Whether `value` (an effect definition, including nested `onDeath.effect`) names `path`. */
export function usesCurveOrGradient(value: unknown, path: string): boolean {
  if (typeof value === "string") return value === path;
  if (Array.isArray(value)) return value.some((item) => usesCurveOrGradient(item, path));
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some((inside) => usesCurveOrGradient(inside, path));
}

/** Every effect file in `data` that references the shared curve or gradient `path`. */
export function effectsUsingCurveOrGradient(
  data: DataSet,
  pathOf: (file: string) => string | null,
  path: string,
): readonly { readonly path: string; readonly def: ParticleEffectDef }[] {
  const found: { readonly path: string; readonly def: ParticleEffectDef }[] = [];
  for (const [file, content] of data) {
    if (!file.endsWith(EFFECT_SUFFIX)) continue;
    const effectPath = pathOf(file);
    if (effectPath === null || !usesCurveOrGradient(content, path)) continue;
    found.push({ path: effectPath, def: content as unknown as ParticleEffectDef });
  }
  return found;
}
