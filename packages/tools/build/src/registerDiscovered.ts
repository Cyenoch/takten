import type { AnyComponentDef, FieldDef } from "@takten/ecs";
import type { ComponentAuthoring, ComponentRegistry, FieldHints } from "@takten/scene";

/** Runtime entry evaluated from a discovered export inside the authoring bundle. */
export interface DiscoveredComponentRuntimeEntry {
  readonly relPath: string;
  readonly exportName: string;
  readonly def: unknown;
}

/** Browser-safe error carrying file/fix metadata for discovered component merge failures. */
export class DiscoveredComponentError extends Error {
  constructor(
    message: string,
    readonly file: string,
    readonly fix?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

function isEcsDef(value: unknown): value is AnyComponentDef {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<AnyComponentDef>;
  return (
    typeof candidate.name === "string" &&
    (candidate.storage === "dense" || candidate.storage === "sparse" || candidate.storage === "tag")
  );
}

function toFieldHints(field: FieldDef): FieldHints | undefined {
  const meta = field.authoring;
  if (meta === undefined) return undefined;
  const hints: Record<string, unknown> = {};
  if (meta.label !== undefined) hints["title"] = { en: meta.label };
  if (meta.group !== undefined) hints["group"] = meta.group;
  if (meta.unit !== undefined) hints["unit"] = meta.unit;
  if (meta.min !== undefined) hints["min"] = meta.min;
  if (meta.max !== undefined) hints["max"] = meta.max;
  if (meta.step !== undefined) hints["step"] = meta.step;
  if (meta.color === true) hints["color"] = true;
  if (meta.hidden === true) hints["state"] = true;
  return Object.keys(hints).length > 0 ? (hints as FieldHints) : undefined;
}

/**
 * Merges auto-discovered ECS component/tag definitions into `registry` without Node/Bun imports
 * so both `loadAuthoring` and the browser editor bundle produce the exact same registry.
 */
export function mergeDiscoveredComponents(
  registry: ComponentRegistry,
  entries: readonly DiscoveredComponentRuntimeEntry[],
  authoredSource?: string,
): void {
  const seen = new Map<string, { readonly def: AnyComponentDef; readonly source: string }>();
  for (const existing of registry.list()) {
    if (!existing.relation) {
      seen.set(existing.name, { def: existing.def, source: authoredSource ?? "src/authoring.ts" });
    }
  }

  for (const entry of entries) {
    if (!isEcsDef(entry.def)) continue;
    const def = entry.def;
    const prev = seen.get(def.name);
    if (prev !== undefined) {
      if (prev.def === def) continue;
      const message = `Conflicting component "${def.name}" defined in ${entry.relPath} and ${prev.source}`;
      throw new DiscoveredComponentError(
        message,
        entry.relPath,
        `Rename or deduplicate component "${def.name}" so each component name has one definition.`,
      );
    }

    seen.set(def.name, { def, source: entry.relPath });
    if (def.authoring?.hidden === true) continue;

    try {
      if (def.storage === "tag") {
        const tagAuthoring =
          def.authoring?.label !== undefined ? { title: { en: def.authoring.label } } : undefined;
        registry.register(def, tagAuthoring);
        continue;
      }
      const fields: Record<string, FieldHints> = {};
      for (const [fieldName, fieldDef] of Object.entries(def.schema)) {
        const hints = toFieldHints(fieldDef);
        if (hints !== undefined) fields[fieldName] = hints;
      }
      const compAuthoring: ComponentAuthoring = {
        ...(def.authoring?.label !== undefined && { title: { en: def.authoring.label } }),
        ...(Object.keys(fields).length > 0 && { fields }),
      };
      registry.register(def, compAuthoring);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new DiscoveredComponentError(message, entry.relPath, undefined, { cause: error });
    }
  }
}
