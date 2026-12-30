import { join, relative } from "node:path";
import type { RecordImport } from "@takten/build";
import { publishImport, recoverImport, type Output } from "../publish";

function mapRevision(root: string, assets: string, folder: string) {
  const prefix = relative(root, join(assets, folder)).replaceAll("\\", "/") + "/";
  return {
    root,
    journal: "map-recovery.json" as const,
    accepts: (path: string) =>
      (path.startsWith(prefix) &&
        (/\.(tilemap|tileset|objects)\.json$/.test(path) ||
          /^atlases\/[a-f0-9]{64}\.png$/.test(path.slice(prefix.length)))) ||
      /\.(scene|prefab)$/.test(path),
  };
}
export const recoverMaps = (root: string, assets: string, folder: string, record?: RecordImport) =>
  recoverImport(mapRevision(root, assets, folder), record);

export async function publishMaps(
  root: string,
  assets: string,
  folder: string,
  previous: Readonly<Record<string, string>>,
  imported: Readonly<Record<string, string>>,
  verify: () => void,
  record?: RecordImport,
  references?: { prior: Record<string, string>; next: Record<string, string> },
  atlases: readonly Output[] = [],
) {
  const outputs = Object.entries(imported).map(([path, after]) => ({
    path: relative(root, join(assets, path)).replaceAll("\\", "/"),
    before: previous[path] ?? null,
    after,
  }));
  if (references)
    for (const [path, after] of Object.entries(references.next))
      outputs.push({ path, before: references.prior[path]!, after });
  await publishImport(mapRevision(root, assets, folder), [...atlases, ...outputs], verify, record);
}
