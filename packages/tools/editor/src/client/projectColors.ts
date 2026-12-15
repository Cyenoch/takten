import type { ClientState } from "@takten/session/client";

/** Every colour that a scene, a prefab or a data file of the project uses, without alpha, the most common first. */
export function projectColors({
  documents,
  data,
}: Pick<ClientState, "documents" | "data">): readonly string[] {
  const counts = new Map<string, number>();
  for (const content of [...documents.values(), ...data.values()]) {
    for (const [, hex = ""] of JSON.stringify(content).matchAll(
      /"(#[0-9a-f]{6})(?:[0-9a-f]{2})?"/gi,
    )) {
      const color = hex.toLowerCase();
      counts.set(color, (counts.get(color) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([color]) => color);
}
