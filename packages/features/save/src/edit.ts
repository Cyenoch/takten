import { fill, leftOut, schemaAt, storedPath, type Sparse } from "./defaults";
import { getAt, removeAt, setAt, startsWith, toJson, type JsonObject, type Path } from "./json";
import type { DeepMutable, Schema } from "./parse";

/** Makes a field follow its default again: `reset(draft.audio, "music")`. */
export type Reset = <T extends object>(target: T, key: keyof T) => void;

/**
 * Runs `change` on a copy of `value` and returns the stored data with exactly what it did: each assignment counts as
 * set, also to the same value, and nothing else does.
 */
export function editSparse<T>(
  schema: Schema,
  sparse: Sparse,
  value: T,
  change: (draft: DeepMutable<T>, reset: Reset) => void,
): Sparse {
  const rootAst = schema.ast;
  const root = toJson(value) as JsonObject;
  /** The last thing done to each stored path, in order. */
  const changes = new Map<string, { readonly path: Path; readonly reset: boolean }>();
  const drafts = new WeakMap<object, object>();
  const paths = new WeakMap<object, { readonly path: Path; readonly target: JsonObject }>();

  const record = (path: Path, reset: boolean) => {
    const stored = storedPath(rootAst, path);
    const key = JSON.stringify(stored.map(String));
    changes.delete(key);
    // Part of a list has no default of its own.
    changes.set(key, { path: stored, reset: reset && stored.length === path.length });
  };
  const write = (target: JsonObject, key: string, next: unknown) => {
    if (next === undefined) delete target[key];
    else target[key] = next;
  };

  const draftOf = (target: JsonObject, path: Path): object => {
    const known = drafts.get(target);
    if (known) return known;
    const draft = new Proxy(target, {
      get(_, key) {
        const inner: unknown = Reflect.get(target, key);
        return typeof key === "string" && typeof inner === "object" && inner !== null
          ? draftOf(inner as JsonObject, [...path, key])
          : inner;
      },
      set(_, key, next: unknown) {
        // A copy: the draft must not change when the caller goes on using the value.
        write(target, key as string, toJson(next, [...path, key as string]));
        record([...path, key as string], false);
        return true;
      },
      deleteProperty(_, key) {
        delete target[key as string];
        record([...path, key as string], false);
        return true;
      },
    });
    drafts.set(target, draft);
    paths.set(draft, { path, target });
    return draft;
  };

  change(draftOf(root, []) as DeepMutable<T>, (draft, key) => {
    const place = paths.get(draft);
    if (!place) throw new Error("[save] reset() needs an object of the draft");
    const path = [...place.path, key as string];
    const at =
      schemaAt(rootAst, path, undefined, root) ?? schemaAt(rootAst, path, undefined, value);
    write(place.target, key as string, at && fill(at.schema, undefined, [], at.fallback));
    record(path, true);
  });

  let data = toJson(sparse.data);
  let removed = [...sparse.removed];
  for (const { path, reset } of changes.values()) {
    removed = removed.filter((r) => !startsWith(r, path));
    const next = reset ? undefined : toJson(getAt(root, path));
    if (next !== undefined) {
      data = setAt(data, path, next);
      const at =
        schemaAt(rootAst, path, undefined, root) ?? schemaAt(rootAst, path, undefined, value);
      if (at) removed.push(...leftOut(at.schema, next, at.fallback, path));
      continue;
    }
    removeAt(data, path);
    const at =
      schemaAt(rootAst, path, undefined, root) ?? schemaAt(rootAst, path, undefined, value);
    if (!reset && at?.fallback !== undefined) removed.push(path);
  }
  return { data, removed };
}
