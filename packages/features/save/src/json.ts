export type Path = readonly (string | number)[];
export type JsonObject = Record<string, unknown>;

export const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Text cannot hold this value. */
export class NotJsonError extends TypeError {}

/** A deep copy, without undefined fields. Throws `NotJsonError` for what text cannot hold, where JSON would write something else. */
export function toJson(value: unknown, path: Path = []): unknown {
  const refuse = (what: string): never => {
    throw new NotJsonError(`${formatPath(path) || "the value"}: ${what} cannot be saved`);
  };
  switch (typeof value) {
    case "undefined":
    case "string":
    case "boolean":
      return value;
    case "number":
      // Without the sign of -0, which JSON does not keep.
      return Number.isFinite(value) ? value + 0 : refuse(String(value));
    case "object":
      break;
    default:
      return refuse(`a ${typeof value}`);
  }
  if (value === null) return null;
  if (Array.isArray(value)) {
    return Array.from(value, (item, i) => {
      const at = [...path, i];
      if (item === undefined)
        throw new NotJsonError(`${formatPath(at)}: undefined cannot be saved`);
      return toJson(item, at);
    });
  }
  const type = Object.prototype.toString.call(value).slice(8, -1);
  if (type !== "Object") refuse(`a ${type}`);
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      item === undefined ? [] : [[key, toJson(item, [...path, key])]],
    ),
  );
}

/** Only own fields: a record may have an entry called "constructor". */
export function get(container: unknown, key: string | number): unknown {
  return typeof container === "object" && container !== null && Object.hasOwn(container, key)
    ? (container as JsonObject)[key]
    : undefined;
}

export function getAt(root: unknown, path: Path): unknown {
  return path.reduce(get, root);
}

/** Creates the objects on the way. `root` must be an object unless the path is empty; returns the new root. */
export function setAt(root: unknown, path: Path, value: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return value;
  const container = (typeof root === "object" && root !== null ? root : {}) as JsonObject;
  container[key] = setAt(get(container, key), rest, value);
  return container;
}

/** Removes a field or list element; false if it was not there. */
export function removeAt(root: unknown, path: Path): boolean {
  const key = path.at(-1);
  const container = getAt(root, path.slice(0, -1));
  if (key === undefined || get(container, key) === undefined) return false;
  if (Array.isArray(container)) container.splice(Number(key), 1);
  else delete (container as JsonObject)[key];
  return true;
}

export const startsWith = (path: Path, prefix: Path): boolean =>
  prefix.every((key, i) => String(key) === String(path[i]));

/** `heroes.ann.items[2]` */
export function formatPath(path: Path): string {
  return path.reduce<string>(
    (text, key) => (typeof key === "number" ? `${text}[${key}]` : `${text}${text && "."}${key}`),
    "",
  );
}

/** Equal as JSON, whatever the order of the fields. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, i) => same(value, b[i]));
  }
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
  );
}
