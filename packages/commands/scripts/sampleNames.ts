import type { Authoring } from "@takten/scene";

/** Games select their own dimensions. The engine catalog includes every entry. */
export async function authoringEntries(file: string): Promise<Authoring[]> {
  const { authoring, spatialAuthoring } = (await import(file)) as {
    authoring: Authoring;
    spatialAuthoring?: Authoring;
  };
  return spatialAuthoring ? [authoring, spatialAuthoring] : [authoring];
}

/** Use every available bit, including for lists shared by fields of different widths. */
export function sampleNames(entries: readonly Authoring[]) {
  const widths = new Map<string, number>();
  for (const authoring of entries) {
    for (const [def, hints] of authoring.components) {
      if (def.storage === "tag") continue;
      for (const [key, field] of Object.entries(hints?.fields ?? {})) {
        if (!field?.names) continue;
        const stored = def.schema[key]!;
        const scalar = stored.isFixedArray ? stored.element : stored;
        const width = field.bits ? scalar.byteSize * 8 : 32;
        widths.set(field.names, Math.min(width, widths.get(field.names) ?? 32));
      }
    }
  }
  return Object.fromEntries(
    [...widths].map(([name, length]) => [name, Array.from({ length }, (_, i) => `name${i}`)]),
  );
}
