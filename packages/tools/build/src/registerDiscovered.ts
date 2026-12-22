import type { AnyComponentDef } from "@takten/ecs";
import type { ComponentRegistry } from "@takten/scene";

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
    try {
      registry.discover(def);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new DiscoveredComponentError(message, entry.relPath, undefined, { cause: error });
    }
  }
}
