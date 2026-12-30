export const LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const PREFAB_REF = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;

export const PREFAB_SUFFIX = ".prefab";
export const SCENE_SUFFIX = ".scene";

const RESERVED = new Set([
  "parent",
  "prefab",
  "placement",
  "overrides",
  "added",
  "removed",
  "domain",
  "presentation",
  "components",
]);

/** Keys of an entity that are not component names. */
export function isReservedKey(key: string): boolean {
  return RESERVED.has(key);
}

/** Id of an entity inside its own document, of a list item, or of a component. */
export function isLocalId(id: string): boolean {
  return LOCAL_ID.test(id);
}

/** One or more local ids joined by `/`: `slime-a/eye` is the `eye` of the instance `slime-a`. */
export function isEntityPath(path: string): boolean {
  return path.split("/").every(isLocalId);
}

/** Documents refer to `prefabs/slime`, the file is `prefabs/slime.prefab`. */
export function isPrefabRef(ref: string): boolean {
  return PREFAB_REF.test(ref);
}

export function prefabFile(ref: string): string {
  return ref + PREFAB_SUFFIX;
}

export function documentKind(file: string): "scene" | "prefab" | null {
  if (file.endsWith(SCENE_SUFFIX)) return "scene";
  return file.endsWith(PREFAB_SUFFIX) ? "prefab" : null;
}
