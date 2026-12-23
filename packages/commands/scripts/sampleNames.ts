import type { Authoring } from "@takten/scene";

/** Use every available bit, including for lists shared by fields of different widths. */
export function sampleNames(packages: readonly { readonly authoring: Authoring }[]) {
  const widths = new Map<string, number>();
  for (const { authoring } of packages) {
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
