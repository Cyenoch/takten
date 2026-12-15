import { changeFileSlots, type ChangePath, type Reference } from "./assetUses";
import { getData, isDataObject, setData, type DataRoot, type DataValue } from "./data";
import { isWithin } from "./ops";

type Path = readonly string[];

/** One concrete, reversible reference rewrite in a document or data file. */
export type RefEdit =
  | {
      readonly kind: "value";
      readonly path: Path;
      readonly refKind: Reference["kind"];
      readonly slot: string;
      /** Project path before the edit. */
      readonly from: string;
      /** Project path after the edit. */
      readonly to: string;
    }
  | {
      readonly kind: "key";
      readonly objectPath: Path;
      /** Project path before the edit. */
      readonly from: string;
      /** Project path after the edit. */
      readonly to: string;
    };

export type KeyEdit = Extract<RefEdit, { readonly kind: "key" }>;
export type ValueEdit = Extract<RefEdit, { readonly kind: "value" }>;

/** Deduplicates a combined list of `RefEdit`s. */
export function uniqueEdits(edits: readonly RefEdit[]): RefEdit[] {
  const seen = new Set<string>();
  const out: RefEdit[] = [];
  for (const edit of edits) {
    const key =
      edit.kind === "value"
        ? JSON.stringify(["v", edit.path, edit.refKind, edit.slot, edit.from, edit.to])
        : JSON.stringify(["k", edit.objectPath, edit.from, edit.to]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(edit);
  }
  return out;
}

const isSame = (a: Path, b: Path) => a.length === b.length && isWithin(a, b);

/** Project path as written relative to `assetsDir`. */
export function assetKeyOf(file: string, assetsDir: string): string {
  const folder = assetsDir === "" ? "" : `${assetsDir}/`;
  return folder !== "" && file.startsWith(folder) ? file.slice(folder.length) : file;
}

/**
 * `data`, which is at `at` in its file, with other names for the keys of `objects`. Where an object has the new one too, `onBoth`
 * is called and it stays.
 */
export function withKeys(
  data: DataValue,
  objects: readonly Path[],
  change: ChangePath,
  at: Path = [],
  onBoth: (path: Path, firstKey: string, secondKey: string, targetKey: string) => void = () => {},
): DataValue {
  // From the inside out: the paths go through the old keys.
  return objects
    .filter((path) => isWithin(at, path))
    .sort((a, b) => b.length - a.length)
    .reduce((now, path) => {
      const inside = path.slice(at.length);
      const object = getData(now as DataRoot, inside);
      if (!isDataObject(object)) return now;
      const seen = new Map<string, string>();
      const entries: [string, DataValue][] = [];
      let changed = false;
      for (const [key, value] of Object.entries(object)) {
        const nextKey = change(key);
        if (nextKey !== key) changed = true;
        const prev = seen.get(nextKey);
        if (prev !== undefined) {
          onBoth(path, prev, key, nextKey);
          return now;
        }
        seen.set(nextKey, key);
        entries.push([nextKey, value]);
      }
      if (!changed) return now;
      const renamed = Object.fromEntries(entries);
      return inside.length === 0
        ? renamed
        : (setData(now as DataRoot, inside, renamed)?.data as DataValue);
    }, data);
}

/** Where a path leads after the key edits in `edits`. */
export function pathAfterEdits(path: Path, edits: readonly RefEdit[], assetsDir: string): string[] {
  const keys = edits.filter((e): e is KeyEdit => e.kind === "key");
  if (keys.length === 0) return [...path];
  return path.map((segment, i) => {
    const parent = path.slice(0, i);
    const hit = keys.find(
      (e) => isSame(e.objectPath, parent) && assetKeyOf(e.from, assetsDir) === segment,
    );
    return hit ? assetKeyOf(hit.to, assetsDir) : segment;
  });
}

/** Reverses a batch of `RefEdit`s (mapping paths to post-edit coordinates and swapping `from`/`to`). */
export function invertRefEdits(edits: readonly RefEdit[], assetsDir: string): RefEdit[] {
  if (edits.length === 0) return [];
  return edits.map((edit) =>
    edit.kind === "value"
      ? {
          ...edit,
          path: pathAfterEdits(edit.path, edits, assetsDir),
          from: edit.to,
          to: edit.from,
        }
      : {
          ...edit,
          objectPath: pathAfterEdits(edit.objectPath, edits, assetsDir),
          from: edit.to,
          to: edit.from,
        },
  );
}

/**
 * Applies `edits` to a partial `DataValue` rooted at `at` (which may be a fragment from `base` or `back`).
 * Non-matching values/keys are left untouched.
 */
export function partAfterEdits<T extends DataValue | undefined>(
  part: T,
  at: Path,
  edits: readonly RefEdit[],
  assetsDir: string,
): T {
  if (part === undefined || edits.length === 0) return part;
  let next: DataValue = part;

  // Value edits first (before key renames change paths).
  const valueGroups = new Map<
    string,
    { path: Path; refKind: Reference["kind"]; edits: ValueEdit[] }
  >();
  for (const e of edits) {
    if (e.kind !== "value" || !isWithin(at, e.path)) continue;
    const k = JSON.stringify(e.path);
    const group = valueGroups.get(k);
    if (group) group.edits.push(e);
    else valueGroups.set(k, { path: e.path, refKind: e.refKind, edits: [e] });
  }
  for (const { path, refKind, edits: group } of valueGroups.values()) {
    const inside = path.slice(at.length);
    const written = inside.length === 0 ? next : getData(next as DataRoot, inside);
    if (typeof written !== "string") continue;
    const after = changeFileSlots({ kind: refKind, written }, assetsDir, (file, slot) => {
      const hit = group.find((e) => e.slot === slot && e.from === file);
      return hit ? hit.to : file;
    });
    if (after !== written) {
      next =
        inside.length === 0 ? after : (setData(next as DataRoot, inside, after)?.data as DataValue);
    }
  }

  // Key edits deepest-first.
  const keyGroups = new Map<string, { objectPath: Path; map: Map<string, string> }>();
  for (const e of edits) {
    if (e.kind !== "key" || !isWithin(at, e.objectPath)) continue;
    const k = JSON.stringify(e.objectPath);
    let group = keyGroups.get(k);
    if (!group) {
      group = { objectPath: e.objectPath, map: new Map() };
      keyGroups.set(k, group);
    }
    group.map.set(assetKeyOf(e.from, assetsDir), assetKeyOf(e.to, assetsDir));
  }
  const ordered = [...keyGroups.values()].sort((a, b) => b.objectPath.length - a.objectPath.length);
  for (const { objectPath, map } of ordered) {
    next = withKeys(next, [objectPath], (k) => map.get(k) ?? k, at);
  }
  return next as T;
}
