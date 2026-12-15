import type { SaveDetails } from "./directory";
import { saveError, type SaveError, type SaveErrorCode } from "./errors";
import { kindInternal } from "./internal";
import { formatPath, get, type Path } from "./json";
import type { SaveKind } from "./kind";
import type { Input, Output, Schema, SparseInput } from "./parse";
import { CHANGED_TEXT, type SaveChange } from "./repair";
import { cleanDetails, problemOfDetails, readBody, seal, unseal, type SaveBody } from "./text";

/** What exported text says about itself. No kind is needed. */
export interface Inspection extends SaveBody {
  /** False if the text was changed after it was written. */
  readonly intact: boolean;
}

/** Undefined if the text is not a save at all. */
export function inspectSave(text: string): Inspection | undefined {
  const sealed = unseal(text.trim());
  const body = readBody(sealed?.body);
  return sealed && body && { ...body, intact: sealed.intact };
}

export type TextResult<T> =
  | {
      readonly status: "ok" | "migrated";
      readonly value: T;
      /** The same save in the current version. */
      readonly text: string;
    }
  | {
      readonly status: "repaired";
      readonly value: T;
      readonly text: string;
      readonly changes: readonly SaveChange[];
    }
  | { readonly status: "unreadable"; readonly error: SaveError }
  | { readonly status: "newer"; readonly version: number };

/** Validates, migrates and repairs exported text as `load` would, without a store. Signatures are not checked. */
export function readSave<S extends Schema>(kind: SaveKind<S>, text: string): TextResult<Output<S>> {
  const unreadable = (code: SaveErrorCode, message: string, cause?: unknown) =>
    ({
      status: "unreadable",
      error: saveError(code, `${kind.name} (text)`, message, cause),
    }) as const;
  const found = inspectSave(text);
  if (!found) return unreadable("CORRUPT", "the text is damaged or is not a save");
  const { intact, ...body } = found;
  if (body.save !== kind.name) return unreadable("CORRUPT", `this is a "${body.save}" save`);
  if (body.version > kind.version) return { status: "newer", version: body.version };
  const read = kindInternal(kind).read(body.version, body, true);
  if (!read.ok) return unreadable(read.code, read.message, read.cause);
  const { value, sparse } = read;
  const current = seal(JSON.stringify({ ...body, version: kind.version, ...sparse })).text;
  const changes: readonly SaveChange[] = intact ? read.changes : [CHANGED_TEXT, ...read.changes];
  if (changes.length > 0) return { status: "repaired", value, text: current, changes };
  const status = body.version === kind.version ? "ok" : "migrated";
  return { status, value, text: current };
}

/** Makes the text of a save from data, e.g. for tests or support. `import` takes it. */
export function writeSave<S extends Schema>(
  kind: SaveKind<S>,
  data: Input<S> | SparseInput<Input<S>>,
  details: SaveDetails & { readonly time: number },
): string {
  const where = `${kind.name} (text)`;
  if (!Number.isFinite(details.time)) {
    throw saveError("INVALID", where, `time is ${String(details.time)}`);
  }
  const { time, ...rest } = details;
  const cleaned = cleanDetails(rest);
  const problem = problemOfDetails(cleaned);
  if (problem !== undefined) throw saveError("INVALID", where, problem);
  const sparse = kindInternal(kind).encode(data, where);
  const { name: save, version } = kind;
  const body: SaveBody = { save, rev: 0, version, time, label: "", ...cleaned, ...sparse };
  return seal(JSON.stringify(body)).text;
}

export interface SaveDifference {
  /** `heroes.ann.items[2]` */
  readonly path: string;
  /** Undefined where only the second save has something. */
  readonly before: unknown;
  readonly after: unknown;
}

/** Where the values of two saves differ, defaults included, once both are in the current version. */
export function diffSaves<S extends Schema>(
  kind: SaveKind<S>,
  before: string,
  after: string,
): SaveDifference[] {
  const [a, b] = [before, after].map((text) => {
    const read = readSave(kind, text);
    if (read.status === "unreadable") throw read.error;
    if (read.status === "newer") {
      const message = `version ${read.version} is newer than ${kind.version}`;
      throw saveError("NEWER", `${kind.name} (text)`, message);
    }
    return read.value;
  });
  const differences: SaveDifference[] = [];
  collect(a, b, [], differences);
  return differences;
}

function collect(before: unknown, after: unknown, path: Path, found: SaveDifference[]): void {
  if (Object.is(before, after)) return;
  const nested =
    typeof before === "object" &&
    typeof after === "object" &&
    before &&
    after &&
    Array.isArray(before) === Array.isArray(after);
  if (!nested) {
    found.push({ path: formatPath(path), before, after });
    return;
  }
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const key = Array.isArray(before) ? Number(name) : name;
    collect(get(before, key), get(after, key), [...path, key], found);
  }
}
