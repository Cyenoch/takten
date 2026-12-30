import {
  type ComponentRegistry,
  DocumentError,
  type DocumentIssue,
  type DocumentSet,
  type SceneData,
  isObject,
  own,
  sortedKeys,
} from "@takten/scene";
import { Schema } from "effect";

import type { DataAsset } from "./assetUses";
import type { Command } from "./command";
import type { Draft } from "./draft";
import type { DocumentOp } from "./ops";

/** JSON as data files hold it: unlike scenes, with lists. */
export type DataValue = string | number | boolean | null | readonly DataValue[] | DataObject;
export interface DataObject {
  readonly [key: string]: DataValue;
}
/** A whole data file. */
export type DataRoot = DataObject | readonly DataValue[];
export type DataSet = ReadonlyMap<string, DataRoot>;

/** Key insertion order can differ after applying a patch. Keep list order and emit identical file bytes. */
export function serializeDataJson(data: DataRoot): string {
  return (
    JSON.stringify(data, (_, value: unknown) =>
      isObject(value)
        ? Object.fromEntries(sortedKeys(value).map((key) => [key, value[key]]))
        : value,
    ) + "\n"
  );
}

export type ProjectView = Readonly<
  Pick<Draft, "assetsDir" | "data" | "documents" | "registry" | "resolve" | "get" | "document">
>;
export type RemovalCheck = (final: ProjectView, historyGoal?: ProjectView) => void;

/** Globally addressable content key defined by a data file (table row ID or source message key). */
export type ContentTarget =
  | { readonly kind: "table"; readonly table: string; readonly key: string }
  | { readonly kind: "message"; readonly key: string };

/** Static reference from a data file or scene document to a {@link ContentTarget}. */
export interface ContentRef {
  readonly target: ContentTarget;
  readonly file: string;
  readonly path: readonly string[];
  readonly label?: string;
}

/** Serializable optimistic-concurrency expectation for conditional writes (never drops `undefined` over JSON). */
export const expectedValueSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("absent") }),
  Schema.Struct({ kind: Schema.Literal("value"), value: Schema.Json }),
]);

export type ExpectedValue =
  { readonly kind: "absent" } | { readonly kind: "value"; readonly value: DataValue };

/** A JSON or text format besides scenes and prefabs, e.g. tile sets, CSV tables, or message catalogs. */
export interface DataKind {
  /** End of the file name, e.g. `.tileset.json` or `.csv`. The longest matching one wins. */
  readonly suffix: string;
  /** Wire serialization format for tools such as MCP `read`; defaults to `"json"` when omitted. */
  readonly format?: "csv" | "json";
  /** Optional project-relative path filter (e.g. only `tables/<name>.csv` or `locales/*.messages`). */
  matches?(file: string): boolean;
  /** Optional custom text parser (e.g. CSV); defaults to `JSON.parse` when omitted. */
  parse?(text: string, file: string): unknown;
  /**
   * Checks a file and returns its canonical form, or throws `DocumentError`. Runs after every command, so a
   * format with big files should return the parts that are `===` in `previous`, which is canonical, as they are.
   */
  normalize(raw: unknown, file: string, previous?: DataRoot): DataRoot;
  /** Check each normalized authoring step, including those inside a batch. Disk refreshes bypass this check. */
  checkWrite?(
    file: string,
    before: DataRoot | undefined,
    after: DataRoot | undefined,
    command: string,
  ): void;
  /** Commands reserved for externally owned documents. */
  readonly importCommands?: readonly string[];
  /** The external source and explicit editing routes for an imported document. */
  importSource?(data: DataRoot): { owner: string; commands: readonly string[] } | undefined;
  /** The text of the file. */
  serialize(data: DataRoot): string;
  /** Project the registry for a particular editable revision without changing the build registry. */
  editingRegistry?(base: ComponentRegistry, files: DataSet): ComponentRegistry;
  /** Check links in either direction when saving data or its scene/prefab targets. */
  documentSaveIssue?(
    data: DataRoot,
    previous: DataRoot | undefined,
    before: DocumentSet,
    after: DocumentSet,
  ): DocumentIssue | undefined;
  /** For formats that hold names of the project's lists, e.g. of audio buses; see `names.rename`. */
  renameName?(data: DataRoot, names: string, from: string, to: string): DataRoot;
  /** For formats that name other files; see `asset.rename` and `assetUses`. */
  assets?(data: DataRoot): readonly DataAsset[];
  /** Whether a component field (e.g. Component.asset) can consume this revision or template. */
  readonly assetIssues?: Readonly<
    Record<string, (data: DataRoot | undefined) => string | undefined>
  >;
  /** Capture removed identifiers per step. Check their users only after the entire edit is normalized. */
  removalCheck?(before: DataRoot, after: DataRoot | undefined): RemovalCheck | undefined;
  /** Validate a changed file and its consumers against the normalized transaction, including undo. */
  checkEdit?(
    final: ProjectView,
    file: string,
    original: DataRoot | undefined,
    report?: (impact: import("./impact").DependencyImpact) => void,
  ): void;
  /** Globally addressable keys defined by this file (table row IDs, source-locale message keys). */
  definedTargets?(data: DataRoot, file: string): readonly ContentTarget[];
  /** Static references from this data file to table rows or message keys. */
  references?(data: DataRoot, file: string): readonly ContentRef[];
  /** Canonical runtime-affecting content (e.g. strips `$row` and `devNote`) for deterministic replay hashing. */
  runtimeContent?(data: DataRoot): DataValue;
  /** Pair with runtimeContent to capture the declared inputs of fixed steps. */
  readonly simulationAssets?: {
    /** Asset-relative inputs read independently of placed parts. */
    readonly sources: readonly string[];
    /** Canonical simulation fields per part. Use null for geometry supplied entirely by the scene. */
    placements(scene: SceneData): readonly (DataObject & { readonly source: string | null })[];
  };
  /** Enables anchor-based drift-free row-order 3-way merge and atomic concurrent same-PK insertion conflicts. */
  readonly rowOrdered?: boolean;
  /** Editing commands guaranteed by this format alone; derived automatically by sessions, editor, CLI and MCP. */
  readonly commands?: readonly Command[];
}

/** Rules shared by the asset picker and committed scene references. */
export function assetIssueFor(kinds: readonly DataKind[], field: string) {
  for (const kind of kinds) {
    const check = kind.assetIssues?.[field];
    if (check) return check;
  }
  return undefined;
}

const registries = new WeakMap<
  DataSet,
  { base: ComponentRegistry; kinds: readonly DataKind[]; registry: ComponentRegistry }
>();

export function editingRegistry(
  base: ComponentRegistry,
  data: DataSet,
  kinds: readonly DataKind[] = [],
) {
  if (!kinds.some((kind) => kind.editingRegistry)) return base;
  const cached = registries.get(data);
  if (
    cached?.base === base &&
    (cached.kinds === kinds ||
      (cached.kinds.length === kinds.length &&
        kinds.every((kind, index) => cached.kinds[index] === kind)))
  )
    return cached.registry;
  let registry = base;
  for (const kind of kinds) {
    if (!kind.editingRegistry) continue;
    const files = new Map<string, DataRoot>();
    for (const [file, value] of data)
      if (findDataKind(kinds, file) === kind) files.set(file, value);
    registry = kind.editingRegistry(registry, files);
  }
  registries.set(data, { base, kinds, registry });
  return registry;
}

/** Finds the winning `DataKind` for a project-relative file path: longest suffix first, filtered by `matches`. */
export function findDataKind(kinds: readonly DataKind[], file: string): DataKind | undefined {
  let best: DataKind | undefined;
  for (const kind of kinds) {
    if (best && kind.suffix.length <= best.suffix.length) continue;
    if (file.endsWith(kind.suffix) && (kind.matches?.(file) ?? true)) {
      best = kind;
    }
  }
  return best;
}

/** Reads the text of a data file; throws `DocumentError`. */
export function parseData(kind: DataKind, text: string, file: string): DataRoot {
  let raw: unknown;
  if (kind.parse) {
    try {
      raw = kind.parse(text, file);
    } catch (cause) {
      if (cause instanceof DocumentError) throw cause;
      throw new DocumentError({ issues: [{ file, path: "", message: String(cause) }] });
    }
  } else {
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      throw new DocumentError({
        issues: [{ file, path: "", message: `not valid JSON: ${String(cause)}` }],
      });
    }
  }
  return kind.normalize(raw, file);
}

/** Wraps an optional `DataValue` as a JSON-safe {@link ExpectedValue}. */
export function expectedValueOf(value: DataValue | undefined): ExpectedValue {
  return value === undefined ? { kind: "absent" } : { kind: "value", value };
}

/** Checks whether a current `DataValue | undefined` matches a serializable {@link ExpectedValue}. */
export function expectedValueMatches(
  current: DataValue | undefined,
  expected: ExpectedValue,
): boolean {
  return expected.kind === "absent"
    ? current === undefined
    : current !== undefined && dataEqual(current, expected.value);
}

/** Stable string key for a {@link ContentTarget}, usable in Sets and Maps. */
export function contentTargetKey(target: ContentTarget): string {
  return target.kind === "table" ? `table:${target.table}:${target.key}` : `message:${target.key}`;
}

export const isList = (value: DataValue | undefined): value is readonly DataValue[] =>
  Array.isArray(value);
export const isDataObject = (value: DataValue | undefined): value is DataObject => isObject(value);

function child(at: DataValue | undefined, key: string): DataValue | undefined {
  if (isList(at)) return /^(0|[1-9]\d*)$/.test(key) ? at[Number(key)] : undefined;
  return isDataObject(at) ? own(at, key) : undefined;
}

export function getData(
  data: DataRoot | undefined,
  path: readonly string[],
): DataValue | undefined {
  return path.reduce<DataValue | undefined>(child, data);
}

/** `at` with one value set or, with undefined, removed; null if nothing can hold it. Lists keep their length. */
function write(
  at: DataValue | undefined,
  path: readonly string[],
  value: DataValue | undefined,
  fresh?: WeakSet<object>,
  depth = 0,
): { readonly value: DataValue | undefined } | null {
  const key = path[depth];
  if (key === undefined) return { value };
  const before = child(at, key);
  const next = write(before, path, value, fresh, depth + 1);
  if (!next) return null;
  if (isList(at)) {
    if (before === undefined || next.value === undefined) return null;
    const items = fresh?.has(at) ? (at as DataValue[]) : [...at];
    fresh?.add(items);
    items[Number(key)] = next.value;
    return { value: items };
  }
  if (!isDataObject(at)) return null;
  const copy: Record<string, DataValue> = fresh?.has(at) ? at : { ...at };
  fresh?.add(copy);
  if (next.value === undefined) delete copy[key];
  else if (!Object.is(before, next.value)) {
    // Data keys such as "__proto__" must always create ordinary own properties.
    Object.defineProperty(copy, key, {
      value: next.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return { value: copy };
}

export function setData(
  data: DataRoot | undefined,
  path: readonly string[],
  value: DataValue | undefined,
): { readonly data: DataRoot | undefined } | null {
  const result = write(data, path, value);
  return result && { data: result.value as DataRoot | undefined };
}

/** `after`, with every part that equals the one in `before` replaced by it; `before` itself if all is equal. */
export function shareData<T extends DataValue>(before: DataValue | undefined, after: T): T {
  if (before === after) return after;
  if (isList(before) && isList(after)) {
    const items = after.map((item, i) => shareData(before[i], item));
    const equal = items.length === before.length && items.every((item, i) => item === before[i]);
    return (equal ? before : items) as T;
  }
  if (isDataObject(before) && isDataObject(after)) {
    const entries = Object.entries(after).map(
      ([key, value]) => [key, shareData(own(before, key), value)] as const,
    );
    const equal =
      entries.length === Object.keys(before).length &&
      entries.every(([key, value]) => own(before, key) === value);
    return (equal ? before : Object.fromEntries(entries)) as T;
  }
  return after;
}

export const dataEqual = (a: DataValue | undefined, b: DataValue | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && shareData(a, b) === a);

/** The smallest changes: objects by key, lists by index. A list whose length changed is one change. */
export function diffData(
  file: string,
  before: DataRoot | undefined,
  after: DataRoot | undefined,
): DocumentOp[] {
  const ops: DocumentOp[] = [];
  const visit = (
    path: readonly string[],
    a: DataValue | undefined,
    b: DataValue | undefined,
  ): void => {
    if (a === b) return;
    if (isList(a) && isList(b) && a.length === b.length) {
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) visit([...path, String(i)], a[i], b[i]);
      }
    } else if (isDataObject(a) && isDataObject(b)) {
      for (const key of sortedKeys({ ...a, ...b })) visit([...path, key], own(a, key), own(b, key));
    } else {
      ops.push({
        file,
        path,
        ...(a !== undefined && { before: a }),
        ...(b !== undefined && { after: b }),
      });
    }
  };
  visit([], before, after);
  return ops;
}

/** Like writeOps for scenes. Only copies made in this batch may be edited in place. */
export function writeDataOps(
  data: DataSet,
  ops: readonly DocumentOp[],
): { readonly data: DataSet } | { readonly failed: DocumentOp } {
  const next = new Map(data);
  const fresh = new WeakSet<object>();
  for (const op of ops) {
    const result = write(next.get(op.file), op.path, op.after, fresh);
    if (!result) return { failed: op };
    if (result.value) next.set(op.file, result.value as DataRoot);
    else next.delete(op.file);
  }
  return { data: next };
}

/**
 * The files with the `after` of every change, for a client that has the files before it. Changes to other files
 * than data files have to be left out. Throws if a change does not fit.
 */
export function applyDataOps(data: DataSet, ops: readonly DocumentOp[]): DataSet {
  const result = writeDataOps(data, ops);
  if ("data" in result) return result.data;
  const { file, path } = result.failed;
  throw new Error(`[commands] ${file} has nothing at ${path.join(" > ")}`);
}
