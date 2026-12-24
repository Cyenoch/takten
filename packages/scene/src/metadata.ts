import type { FieldAuthoringMetadata, FieldDef } from "@takten/ecs";

import { jsonEqual } from "./json";
import type { ComponentAuthoring, FieldHints } from "./registry";
import type { Title } from "./titles";

/** The build host can attach source files even when registration fails during module evaluation. */
export class FieldContractError extends Error {
  constructor(
    readonly component: string,
    field: string,
    message: string,
  ) {
    super(`[scene] ${component}.${field}: ${message}`);
  }
}

function inlineHints(meta?: FieldAuthoringMetadata): FieldHints {
  if (!meta) return {};
  const { label, color, ...hints } = meta;
  return {
    ...hints,
    ...(label !== undefined && { title: { en: label } }),
    ...(color && { color: true }),
  };
}

export const unitOf = (unit: string | Title): Title =>
  typeof unit === "string" ? { en: unit, "zh-CN": unit } : unit;

function mergeHints(
  component: string,
  field: string,
  base: FieldHints,
  extra: FieldHints,
  sources: string,
): FieldHints {
  const fail = (detail: string): never => {
    throw new FieldContractError(component, field, `${sources}: ${detail}`);
  };
  for (const key of [
    "min",
    "max",
    "color",
    "asset",
    "inSteps",
    "enum",
    "names",
    "angle",
    "debug",
    "initialOnly",
  ] as const) {
    const left = base[key];
    const right = extra[key];
    if (left !== undefined && right !== undefined && !jsonEqual(left, right)) {
      fail(`conflicting ${key} values ${JSON.stringify(left)} and ${JSON.stringify(right)}`);
    }
  }
  if (
    base.countOf &&
    extra.countOf &&
    (base.countOf.field !== extra.countOf.field || base.countOf.size !== extra.countOf.size)
  ) {
    fail(`conflicting counts ${JSON.stringify(base.countOf)} and ${JSON.stringify(extra.countOf)}`);
  }
  const roles = new Set([base.role, extra.role]);
  if (base.state || extra.state) roles.add("state");
  if (base.countOf || extra.countOf) roles.add("derived");
  roles.delete(undefined);
  if (roles.size > 1) fail(`conflicting roles ${[...roles].join(" and ")}`);
  const [role] = roles;
  if (role !== undefined && role !== "state" && role !== "authored" && role !== "derived") {
    fail(`unknown role "${role}"`);
  }
  const hints: FieldHints = {
    ...base,
    ...extra,
    ...(role !== undefined && { role }),
    ...(base.title && extra.title && { title: { ...base.title, ...extra.title } }),
    ...(base.unit !== undefined &&
      extra.unit !== undefined && { unit: { ...unitOf(base.unit), ...unitOf(extra.unit) } }),
  };
  for (const key of ["min", "max", "step"] as const) {
    const value = hints[key];
    if (value !== undefined && !Number.isFinite(value)) fail(`${key} must be finite`);
  }
  if (hints.step !== undefined && hints.step <= 0) fail("step must be positive");
  if (hints.min !== undefined && hints.max !== undefined && hints.min > hints.max) {
    fail(`minimum ${hints.min} exceeds maximum ${hints.max}`);
  }
  const semantics = (["names", "enum", "asset", "color"] as const).filter(
    (key) => hints[key] !== undefined,
  );
  if (
    hints.min !== undefined ||
    hints.max !== undefined ||
    hints.step !== undefined ||
    hints.angle
  ) {
    if (semantics.length) fail(`numeric hints conflict with ${semantics.join(", ")}`);
  }
  if (semantics.length > 1) fail(`conflicting representations: ${semantics.join(" and ")}`);
  return hints;
}

export function fieldHints(
  component: string,
  field: string,
  def: FieldDef,
  explicit: FieldHints,
): FieldHints {
  const inline = def.isFixedArray
    ? mergeHints(
        component,
        field,
        inlineHints(def.element.authoring),
        inlineHints(def.authoring),
        "inline array element and field",
      )
    : inlineHints(def.authoring);
  const hints = mergeHints(
    component,
    field,
    inline,
    explicit,
    "inline definition and explicit registration",
  );
  if (hints.debug && hints.role !== "state") {
    throw new FieldContractError(component, field, "debug overrides require a system state field");
  }
  if (hints.initialOnly && hints.role && hints.role !== "authored") {
    throw new FieldContractError(component, field, "initial values require an authored field");
  }
  return hints;
}

/** Repeated registrations may add hints. Versions, migrations and relation requirements have one owner. */
export function mergeEntries(
  component: string,
  previous: ComponentAuthoring,
  next: ComponentAuthoring,
): ComponentAuthoring {
  const fields = { ...previous.fields };
  for (const [field, hints] of Object.entries(next.fields ?? {})) {
    if (hints)
      fields[field] = mergeHints(
        component,
        field,
        fields[field] ?? {},
        hints,
        "explicit registrations",
      );
  }
  for (const key of ["version", "migrations", "needs", "domain"] as const) {
    if (previous[key] !== undefined && next[key] !== undefined && previous[key] !== next[key]) {
      throw new Error(`[scene] ${component}: conflicting ${key} declarations`);
    }
  }
  return { ...previous, ...next, title: { ...previous.title, ...next.title }, fields };
}
