import type { AssetValue, ScalarData, SceneData } from "./load";

/** The assets that stand for another: a tile map and its pictures, a sequence its frames, a text none. */
export type ExpandAsset = (asset: AssetValue) => readonly AssetValue[] | undefined;

/** Text and part names resolve to values outside the file registry. */
export const isFileAsset = (kind: string): boolean => kind !== "string" && kind !== "part";

/** Every field that names an asset. */
export function* assetFields(
  scenes: Iterable<Pick<SceneData, "entities" | "presentation">>,
): Generator<AssetValue> {
  for (const { entities, presentation } of scenes) {
    if (presentation) yield* assetFields([presentation]);
    for (const { components } of entities) {
      for (const fields of Object.values(components)) {
        for (const value of Object.values(fields).flat() as ScalarData[]) {
          if (typeof value === "object" && value !== null && "asset" in value) yield value;
        }
      }
    }
  }
}

/**
 * Every asset the scenes and prefabs name, sorted and once each, to load before a switch or to check subpackages.
 * Fields only name the first file of a chain; `expand` replaces an asset by what is really loaded, if that differs.
 */
export function sceneAssets(
  scenes: Iterable<Pick<SceneData, "entities" | "presentation">>,
  expand?: ExpandAsset,
  eagerOnly = false,
): AssetValue[] {
  const found = new Map<string, AssetValue>();
  const seen = new Set<string>();
  const visit = (asset: AssetValue) => {
    const key = JSON.stringify([asset.asset, asset.path]);
    if (seen.has(key)) {
      if (!asset.deferred && found.get(key)?.deferred)
        found.set(key, { asset: asset.asset, path: asset.path });
      return;
    }
    seen.add(key);
    const inner = expand?.(asset);
    const own = {
      asset: asset.asset,
      path: asset.path,
      ...(asset.deferred && { deferred: true as const }),
    };
    if (!inner) found.set(key, own);
    for (const each of inner ?? []) {
      if (each.asset === asset.asset && each.path === asset.path) found.set(key, own);
      else visit(each);
    }
  };
  for (const asset of assetFields(scenes)) if (!eagerOnly || !asset.deferred) visit(asset);
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, asset]) => asset);
}
