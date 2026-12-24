import {
  changedKeys,
  isObject,
  isReservedKey,
  jsonEqual,
  own,
  type DocumentSet,
  type EntitySource,
  type JsonObject,
  type JsonValue,
  type SourceDocument,
} from "@takten/scene";

import { getData, type DataValue } from "./data";

/** One changed value. An absent `before` or `after` means the value does not exist on that side. */
export interface DocumentOp {
  readonly file: string;
  /** Keys from the top of the document; empty for the whole document. */
  readonly path: readonly string[];
  readonly before?: DataValue;
  readonly after?: DataValue;
}

type NodeKind =
  | "document"
  | "entities"
  | "entity"
  | "component"
  | "leaf"
  // The rest only exist to hold something: created on demand, dropped when empty.
  | "presentation"
  | "visualOverride"
  | "overrides"
  | "overriddenEntity"
  | "overriddenComponent"
  | "added"
  | "addedComponents"
  | "removed"
  | "removedComponents"
  | "list";

const HARD: ReadonlySet<NodeKind> = new Set([
  "document",
  "entities",
  "entity",
  "component",
  "leaf",
]);

function childKind(kind: NodeKind, key: string, value: JsonValue | undefined): NodeKind {
  switch (kind) {
    case "document":
      if (key === "entities") return "entities";
      return key === "overrides" || key === "added" || key === "removed" ? key : "leaf";
    case "entities":
      return "entity";
    case "presentation":
      return "addedComponents";
    case "visualOverride":
      return "overriddenEntity";
    case "entity":
      if (key === "presentation") return "presentation";
      if (key === "overrides" || key === "added" || key === "removed") return key;
      return isReservedKey(key) ? "leaf" : "component";
    case "added":
      return isObject(value) && Object.hasOwn(value, "parent") ? "entity" : "addedComponents";
    case "addedComponents":
      if (key === "presentation") return "presentation";
      return "component";
    case "overrides":
      return "overriddenEntity";
    case "overriddenEntity":
      if (key === "presentation") return "visualOverride";
      return "overriddenComponent";
    case "removedComponents":
      return key === "presentation" || key === "components" ? "removedComponents" : "leaf";
    case "removed":
      return value === true ? "leaf" : "removedComponents";
    case "component":
    case "overriddenComponent":
      return isObject(value) ? "list" : "leaf";
    default:
      return "leaf";
  }
}

function diff(
  file: string,
  start: NodeKind,
  at: readonly string[],
  before: JsonValue | undefined,
  after: JsonValue | undefined,
): DocumentOp[] {
  const ops: DocumentOp[] = [];
  const visit = (
    kind: NodeKind,
    path: readonly string[],
    a: JsonValue | undefined,
    b: JsonValue | undefined,
  ) => {
    if (a === b) return;
    const container =
      (isObject(a) && isObject(b)) ||
      (!HARD.has(kind) && (a === undefined || isObject(a)) && (b === undefined || isObject(b)));
    if (container) {
      const left = (a ?? {}) as JsonObject;
      const right = (b ?? {}) as JsonObject;
      for (const key of changedKeys(left, right)) {
        const [va, vb] = [own(left, key), own(right, key)];
        visit(childKind(kind, key, va ?? vb), [...path, key], va, vb);
      }
    } else if (!jsonEqual(a, b)) {
      ops.push({
        file,
        path,
        ...(a === undefined ? {} : { before: a }),
        ...(b === undefined ? {} : { after: b }),
      });
    }
  };
  visit(start, at, before, after);
  return ops;
}

/**
 * The smallest changes from `before` to `after`. Two sources that override different fields of one
 * instance get separate paths, even if the first of them created `overrides`.
 */
export const diffDocument = (
  file: string,
  before: SourceDocument | undefined,
  after: SourceDocument | undefined,
): DocumentOp[] => diff(file, "document", [], before, after);

/** `diffDocument` for one entity of `entities`. */
export const diffEntity = (
  file: string,
  id: string,
  before: EntitySource | undefined,
  after: EntitySource | undefined,
): DocumentOp[] => diff(file, "entity", ["entities", id], before, after);

export function invertOps(ops: readonly DocumentOp[]): DocumentOp[] {
  return ops.map(({ file, path, before, after }) => ({
    file,
    path,
    ...(after === undefined ? {} : { before: after }),
    ...(before === undefined ? {} : { after: before }),
  }));
}

export function getAt(
  doc: SourceDocument | undefined,
  path: readonly string[],
): JsonValue | undefined {
  return getData(doc, path) as JsonValue | undefined;
}

/**
 * Returns the document with one value set (or removed), or null if the entity or component that
 * should hold it does not exist. Objects in `fresh` are changed in place; those it creates are added.
 */
export function setAt(
  doc: SourceDocument | undefined,
  path: readonly string[],
  value: JsonValue | undefined,
  fresh?: WeakSet<object>,
): { readonly document: SourceDocument | undefined } | null {
  let missing = false;
  const write = (
    kind: NodeKind,
    at: JsonValue | undefined,
    depth: number,
  ): JsonValue | undefined => {
    if (depth === path.length) return value;
    if (!isObject(at) && (at !== undefined || HARD.has(kind))) {
      missing = true;
      return at;
    }
    const key = path[depth] as string;
    const copy: Record<string, JsonValue> = at && fresh?.has(at) ? at : { ...at };
    fresh?.add(copy);
    const child = own(copy, key);
    // A missing value on the way to a deeper one will be an object.
    const shape = child ?? (depth + 1 < path.length ? {} : undefined);
    const next = write(childKind(kind, key, shape), child, depth + 1);
    if (next === undefined) delete copy[key];
    else copy[key] = next;
    return Object.keys(copy).length === 0 && !HARD.has(kind) ? undefined : copy;
  };
  const document = write("document", doc, 0) as SourceDocument | undefined;
  return missing ? null : { document };
}

/** Writes the `after` of every change, or returns the first one that does not fit. */
export function writeOps(
  documents: DocumentSet,
  ops: readonly DocumentOp[],
): { readonly documents: DocumentSet } | { readonly failed: DocumentOp } {
  const next = new Map(documents);
  // Copying the list of entities for every change would make many changes slow.
  const fresh = new WeakSet<object>();
  for (const op of ops) {
    const after = op.after as JsonValue | undefined;
    const result = setAt(next.get(op.file), op.path, after, fresh);
    if (!result) return { failed: op };
    if (result.document) next.set(op.file, result.document);
    else next.delete(op.file);
  }
  return { documents: next };
}

/**
 * The documents with the `after` of every change, for a client that has the documents before it. Entities that
 * did not change stay the same objects. Changes to data files have to be left out. Throws if a change does not fit.
 */
export function applyDocumentOps(documents: DocumentSet, ops: readonly DocumentOp[]): DocumentSet {
  const result = writeOps(documents, ops);
  if ("documents" in result) return result.documents;
  const { file, path } = result.failed;
  throw new Error(`[commands] ${file} has nothing at ${path.join(" > ")}`);
}

/** Whether `inner` is, or leads to, something in the place of `outer`. */
export const isWithin = (outer: readonly string[], inner: readonly string[]): boolean =>
  outer.length <= inner.length && outer.every((key, i) => key === inner[i]);

/** True if one of the two writes contains, or is, the place the other writes. */
export function opsOverlap(a: DocumentOp, b: DocumentOp): boolean {
  return a.file === b.file && (isWithin(a.path, b.path) || isWithin(b.path, a.path));
}
