import { Effect, Option, Schema as EffectSchema, SchemaAST, SchemaGetter } from "effect";

import { get, isObject, startsWith, toJson, type JsonObject, type Path } from "./json";
import { mark, markOf } from "./marks";
import { parseAst, type Input, type Schema } from "./parse";

/**
 * What a save holds: only the values that were set. Everything else comes from the schema's defaults each time it is
 * loaded, so a changed default reaches every player who never chose a value.
 */
export interface Sparse {
  readonly data: unknown;
  /** Entries the defaults contain and the player removed. */
  readonly removed: readonly Path[];
}

/**
 * Data that must never follow its defaults: from the first save on it is stored in full, lists included, as if the
 * player had set it. For what belongs to a game in progress, such as the starting coins. Returns a marked copy.
 */
export function pinned<S extends Schema>(schema: S): S {
  return mark(schema, { pinned: true });
}

/**
 * Gives a field (or nested struct) a decoding default without `Effect.succeed` boilerplate. Object and array defaults
 * are validated as JSON at definition time and deep-cloned on each decode so mutating a loaded save never pollutes the
 * schema default. Supports both `withDefault(schema, value)` and `schema.pipe(withDefault(value))`.
 */
export function withDefault<S extends EffectSchema.Top>(
  schema: S,
  value: NoInfer<S["Encoded"]> | (() => NoInfer<S["Encoded"]>),
): EffectSchema.withDecodingDefaultKey<S>;
export function withDefault<const V>(
  value: V | (() => V),
): <S extends EffectSchema.Top>(
  schema: S & ([V] extends [S["Encoded"]] ? unknown : never),
) => EffectSchema.withDecodingDefaultKey<S>;
export function withDefault(...args: readonly [Schema, unknown] | readonly [unknown]): unknown {
  const apply = <S extends Schema>(schema: S, value: unknown) => {
    const effect =
      typeof value === "function"
        ? Effect.sync(() => toJson((value as () => Input<S>)()) as Input<S>)
        : typeof value === "object" && value !== null
          ? (() => {
              const snapshot = toJson(value);
              return Effect.sync(() => toJson(snapshot) as Input<S>);
            })()
          : Effect.succeed(toJson(value) as Input<S>);
    return schema.pipe(EffectSchema.withDecodingDefaultKey(effect));
  };
  return args.length === 2 ? apply(args[0], args[1]) : (schema: Schema) => apply(schema, args[0]);
}

/** What each schema's default was, while `withSameDefaults` runs. */
let known: Map<SchemaAST.AST, Option.Option<unknown>> | undefined;

/** Asks every default made by a function only once, so that two saves without a value get the same one. */
export function withSameDefaults<T>(run: () => T): T {
  const before = known;
  known = new Map();
  try {
    return run();
  } finally {
    known = before;
  }
}

const SENTINEL = Symbol("@takten/save/probe");

function isDefaultEncoding(encoding: SchemaAST.Encoding): boolean {
  for (const link of encoding) {
    if (link.to.encoding && !isDefaultEncoding(link.to.encoding)) return false;
    if (link.transformation._tag !== "Transformation") return false;
    const { decode } = link.transformation;
    if (decode._tag === "Passthrough") continue;
    if (decode._tag !== "TransformOptional" && decode._tag !== "TransformOptionalEffect") {
      return false;
    }
    const probe = Effect.runSyncExit(
      SchemaGetter.run(decode as SchemaGetter.Getter<unknown, unknown>, Option.some(SENTINEL), {}),
    );
    if (probe._tag !== "Success" || Option.isNone(probe.value) || probe.value.value !== SENTINEL) {
      return false;
    }
  }
  return true;
}

function evalDefaultEncoding(encoding: SchemaAST.Encoding): Option.Option<unknown> {
  let current: Option.Option<unknown> = Option.none();
  for (let i = encoding.length - 1; i >= 0; i--) {
    const link = encoding[i] as SchemaAST.Link;
    if (Option.isNone(current) && link.to.encoding) {
      current = evalDefaultEncoding(link.to.encoding);
    }
    if (link.transformation._tag !== "Transformation") return Option.none();
    const exit = Effect.runSyncExit(
      SchemaGetter.run(
        link.transformation.decode as SchemaGetter.Getter<unknown, unknown>,
        current,
        {},
      ),
    );
    if (exit._tag !== "Success") return Option.none();
    current = exit.value;
  }
  return current;
}

function defaultOf(node: SchemaAST.AST): Option.Option<unknown> {
  if (!node.encoding) return Option.none();
  if (!known) return evalDefaultEncoding(node.encoding);
  let cached = known.get(node);
  if (!cached) {
    cached = evalDefaultEncoding(node.encoding);
    known.set(node, cached);
  }
  return cached;
}

export type NodeDef =
  | {
      readonly type: "object";
      readonly shape: Readonly<Record<string, SchemaAST.AST>>;
      readonly catchall?: SchemaAST.AST | undefined;
    }
  | { readonly type: "record"; readonly valueType: SchemaAST.AST }
  | { readonly type: "array"; readonly element: SchemaAST.AST }
  | {
      readonly type: "tuple";
      readonly items: readonly SchemaAST.AST[];
      readonly rest?: SchemaAST.AST | undefined;
    }
  | { readonly type: "union"; readonly options: readonly SchemaAST.AST[] }
  | { readonly type: "lazy"; readonly getter: () => SchemaAST.AST }
  | { readonly type: string };

function defOf(ast: SchemaAST.AST, ignoreEncoding: boolean): NodeDef {
  if (!ignoreEncoding && ast.encoding && ast.encoding.length > 0) return { type: "transform" };
  switch (ast._tag) {
    case "Objects": {
      if (
        ast.propertySignatures.length === 0 &&
        ast.indexSignatures.length === 1 &&
        ast.indexSignatures[0]!.type._tag !== "Never"
      ) {
        return { type: "record", valueType: ast.indexSignatures[0]!.type };
      }
      const shape: Record<string, SchemaAST.AST> = {};
      for (const ps of ast.propertySignatures) shape[String(ps.name)] = ps.type;
      const indexType = ast.indexSignatures[0]?.type;
      const catchall = indexType && indexType._tag !== "Never" ? indexType : undefined;
      return { type: "object", shape, catchall };
    }
    case "Arrays":
      if (ast.elements.length === 0 && ast.rest.length === 1) {
        return { type: "array", element: ast.rest[0]! };
      }
      return { type: "tuple", items: ast.elements, rest: ast.rest[0] };
    case "Union":
      return { type: "union", options: ast.types };
    case "Suspend":
      return { type: "lazy", getter: ast.thunk };
    case "Number":
      return { type: "number" };
    case "String":
    case "TemplateLiteral":
      return { type: "string" };
    case "Boolean":
      return { type: "boolean" };
    case "Null":
      return { type: "null" };
    case "Literal":
      return { type: typeof ast.literal === "bigint" ? "bigint" : "literal" };
    case "Enum":
      return { type: "enum" };
    case "BigInt":
      return { type: "bigint" };
    case "Symbol":
    case "UniqueSymbol":
      return { type: "symbol" };
    case "Undefined":
    case "Void":
      return { type: "undefined" };
    case "Declaration": {
      const repId = (ast.annotations?.representation as { readonly id?: string } | undefined)?.id;
      if (repId === "effect/schema/ReadonlySet") return { type: "set" };
      if (repId === "effect/schema/ReadonlyMap") return { type: "map" };
      if (repId === "effect/schema/Date") return { type: "date" };
      return { type: "declaration" };
    }
    default:
      return { type: ast._tag.toLowerCase() };
  }
}

export interface Layer {
  readonly ast: SchemaAST.AST;
  readonly def: NodeDef;
  /** Every AST node around and including this one, outermost first. */
  readonly wrappers: readonly SchemaAST.AST[];
  readonly fallback: unknown;
  readonly optional: boolean;
  readonly pinned: boolean;
}

/** Looks through decoding defaults, `optional` and `NullOr`. `fallback` is what a default further out gives for this place. */
export function unwrap(ast: SchemaAST.AST, fallback?: unknown): Layer {
  const wrappers: SchemaAST.AST[] = [];
  let optional = false;
  let strippedDefault = false;
  let node = ast;
  for (;;) {
    if (!strippedDefault) {
      wrappers.push(node);
      if (node.context?.isOptional) optional = true;
      if (node.encoding && isDefaultEncoding(node.encoding)) {
        for (const link of node.encoding) wrappers.push(link.to);
        if (fallback === undefined) {
          const resolved = defaultOf(node);
          if (Option.isSome(resolved)) fallback = resolved.value;
        }
        strippedDefault = true;
        continue;
      }
    }
    const hasEncoding = !strippedDefault && Boolean(node.encoding?.length);
    if (!hasEncoding && node._tag === "Union" && node.types.length === 2) {
      const undefIdx = node.types.findIndex(
        (t) => t._tag === "Undefined" && !t.encoding && !t.checks?.length,
      );
      if (undefIdx !== -1) {
        optional = true;
        strippedDefault = false;
        node = node.types[1 - undefIdx] as SchemaAST.AST;
        continue;
      }
      const nullIdx = node.types.findIndex(
        (t) =>
          ((t._tag === "Literal" && t.literal === null) || t._tag === "Null") &&
          !t.encoding &&
          !t.checks?.length,
      );
      if (nullIdx !== -1) {
        strippedDefault = false;
        node = node.types[1 - nullIdx] as SchemaAST.AST;
        continue;
      }
    }
    const isPinned = markOf(wrappers, "pinned") === true || markOf(wrappers, "rule") === "sum";
    return {
      ast: node,
      def: defOf(node, strippedDefault),
      wrappers,
      fallback,
      optional,
      pinned: isPinned,
    };
  }
}

/** The schemas inside one, with the key they are at; `*` for any. */
export function children(def: NodeDef): (readonly [key: string | number, schema: SchemaAST.AST])[] {
  switch (def.type) {
    case "object": {
      const obj = def as Extract<NodeDef, { readonly type: "object" }>;
      return [
        ...Object.entries(obj.shape),
        ...(obj.catchall ? ([["*", obj.catchall]] as const) : []),
      ];
    }
    case "record":
      return [["*", (def as Extract<NodeDef, { readonly type: "record" }>).valueType]];
    case "array":
      return [["*", (def as Extract<NodeDef, { readonly type: "array" }>).element]];
    case "tuple": {
      const tup = def as Extract<NodeDef, { readonly type: "tuple" }>;
      return [
        ...tup.items.map((item, i) => [i, item] as const),
        ...(tup.rest ? ([["*", tup.rest]] as const) : []),
      ];
    }
    case "union":
      return (def as Extract<NodeDef, { readonly type: "union" }>).options.map(
        (option) => ["*", option] as const,
      );
    case "lazy":
      return [["*", (def as Extract<NodeDef, { readonly type: "lazy" }>).getter()]];
    default:
      return [];
  }
}

const withPinned = new WeakMap<SchemaAST.AST, boolean>();

/** Whether anything in it is pinned. Lists without need not be looked through. */
function hasPinned(ast: SchemaAST.AST): boolean {
  let found = withPinned.get(ast);
  if (found === undefined) {
    const seen = new Set<SchemaAST.AST>();
    const search = (node: SchemaAST.AST): boolean => {
      if (seen.has(node)) return false;
      seen.add(node);
      const at = unwrap(node);
      return at.pinned || children(at.def).some(([, inner]) => search(inner));
    };
    found = search(ast);
    withPinned.set(ast, found);
  }
  return found;
}

/**
 * Like `unwrap`, after stepping into union members: `members` holds the index of the member to take at each union met,
 * outermost first. A union's default goes along only if it decodes as that member.
 */
export function unwrapBranch(
  ast: SchemaAST.AST,
  fallback?: unknown,
  members: readonly number[] = [],
): Layer {
  let node = ast;
  for (const index of members) {
    const member = node._tag === "Union" ? node.types[index] : undefined;
    if (!member) return unwrap(ast, fallback);
    const around = unwrap(node, fallback).fallback;
    fallback = around !== undefined && parseAst(member, around).success ? around : undefined;
    node = member;
  }
  return unwrap(node, fallback);
}

/** Calls `visit` for every element of a list, or for the option of a union that fits. */
function inside(
  def: NodeDef,
  data: unknown,
  visit: (schema: SchemaAST.AST, value: unknown) => unknown,
): unknown {
  if (def.type === "union") {
    const { options } = def as Extract<NodeDef, { readonly type: "union" }>;
    const option = options.find((o) => parseAst(o, data).success);
    return option ? visit(option, data) : data;
  }
  if (!Array.isArray(data)) return data;
  if (def.type === "array") {
    const { element } = def as Extract<NodeDef, { readonly type: "array" }>;
    return data.map((item) => visit(element, item));
  }
  if (def.type !== "tuple") return data;
  const tup = def as Extract<NodeDef, { readonly type: "tuple" }>;
  return data.map((item, i) => {
    const schema = tup.items[i] ?? tup.rest;
    return schema ? visit(schema, item) : item;
  });
}

const isRemoved = (removed: readonly Path[], path: Path): boolean =>
  removed.some((r) => r.length === path.length && startsWith(r, path));

const entryKeys = (...parts: unknown[]): string[] => [
  ...new Set(parts.flatMap((part) => (isObject(part) ? Object.keys(part) : []))),
];

/**
 * Puts the defaults under the stored data: field by field in objects, entry by entry in records. Anything else, lists
 * and unions included, is taken whole from one or the other; the schema adds the defaults in it, unless it is pinned and stored in full.
 */
export function fill(
  ast: SchemaAST.AST,
  data: unknown,
  removed: readonly Path[],
  fallback?: unknown,
  path: Path = [],
  inPinned = false,
): unknown {
  const at = unwrap(ast, fallback);
  const { def } = at;
  const stored = data !== undefined;
  if (def.type !== "object" && def.type !== "record") {
    if (!stored) return toJson(at.fallback);
    if (!inPinned && !at.pinned) return data;
    return inside(def, data, (node, item) => fill(node, item, [], undefined, [], true));
  }
  if (stored && !isObject(data)) return data;
  const missing = def.type === "record" || at.optional;
  if (!stored && (at.fallback === null || (missing && at.fallback === undefined))) {
    return at.fallback;
  }
  const pinnedHere = inPinned || (at.pinned && stored);
  const keep = (key: string) => !isRemoved(removed, [...path, key]);
  const child = (key: string, node: SchemaAST.AST, from: unknown) =>
    fill(node, get(data, key), removed, get(from, key), [...path, key], pinnedHere);

  // Fields the schema does not know are kept, for the schema to judge.
  const out: JsonObject = def.type === "object" && isObject(data) ? { ...data } : {};
  if (def.type === "object") {
    const obj = def as Extract<NodeDef, { readonly type: "object" }>;
    for (const [key, node] of Object.entries(obj.shape)) {
      const value = keep(key) ? child(key, node, at.fallback) : undefined;
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  const rec = def as Extract<NodeDef, { readonly type: "record" }>;
  // Entries of a pinned record are all stored; a new default entry must not join them.
  const base = pinnedHere && stored ? undefined : at.fallback;
  for (const key of entryKeys(base, data)) {
    if (keep(key)) out[key] = child(key, rec.valueType, base);
  }
  return out;
}

/** Writes out everything that is `pinned`. */
export function storePinned(
  ast: SchemaAST.AST,
  data: unknown,
  removed: readonly Path[],
  fallback?: unknown,
  path: Path = [],
): unknown {
  const at = unwrap(ast, fallback);
  const { def } = at;
  if (at.pinned) return toJson(fill(ast, data, removed, fallback, path));
  if (def.type !== "object" && def.type !== "record") {
    if (data === undefined || !hasPinned(ast)) return data;
    return inside(def, data, (node, item) => storePinned(node, item, []));
  }
  if (data === undefined ? at.fallback === null || at.optional : !isObject(data)) return data;
  const out: JsonObject = isObject(data) ? { ...data } : {};
  const obj =
    def.type === "object" ? (def as Extract<NodeDef, { readonly type: "object" }>) : undefined;
  const rec =
    def.type === "record" ? (def as Extract<NodeDef, { readonly type: "record" }>) : undefined;
  const keys = obj ? Object.keys(obj.shape) : entryKeys(at.fallback, data);
  for (const key of keys) {
    const node = obj ? (obj.shape[key] as SchemaAST.AST) : (rec!.valueType as SchemaAST.AST);
    const inner = [...path, key];
    if (isRemoved(removed, inner)) continue;
    const value = storePinned(node, get(data, key), removed, get(at.fallback, key), inner);
    if (value !== undefined) out[key] = value;
  }
  return data === undefined && Object.keys(out).length === 0 ? undefined : out;
}

/** Default entries and optional fields that data given as a whole leaves out: whoever wrote it did without them. */
export function leftOut(
  ast: SchemaAST.AST,
  data: unknown,
  fallback?: unknown,
  path: Path = [],
): Path[] {
  const at = unwrap(ast, fallback);
  const { def } = at;
  if (!isObject(data) || (def.type !== "object" && def.type !== "record")) return [];
  if (def.type === "object") {
    const obj = def as Extract<NodeDef, { readonly type: "object" }>;
    return Object.entries(obj.shape).flatMap(([key, node]) => {
      const from = get(at.fallback, key);
      const own = unwrap(node);
      // Only what is around it gives it a default, so leaving it out means to do without.
      const without = own.optional && own.fallback === undefined && from !== undefined;
      return without && get(data, key) === undefined
        ? [[...path, key]]
        : leftOut(node, get(data, key), from, [...path, key]);
    });
  }
  const rec = def as Extract<NodeDef, { readonly type: "record" }>;
  return entryKeys(at.fallback, data).flatMap((key) =>
    get(data, key) === undefined
      ? [[...path, key]]
      : leftOut(rec.valueType, get(data, key), get(at.fallback, key), [...path, key]),
  );
}

/**
 * Picks the union member matching `value`: first tries full schema decode (so overlapping specialized + general
 * members resolve accurately for valid values), and only when the draft is temporarily invalid falls back to a unique
 * discriminant-literal match.
 */
function matchUnionMember(
  options: readonly SchemaAST.AST[],
  value: unknown,
): SchemaAST.AST | undefined {
  const exact = options.find((o) => parseAst(o, value).success);
  if (exact) return exact;
  if (isObject(value)) {
    const tagged: SchemaAST.AST[] = [];
    for (const option of options) {
      const { def } = unwrap(option);
      if (def.type !== "object") continue;
      const { shape } = def as Extract<NodeDef, { readonly type: "object" }>;
      let matched = false;
      let mismatch = false;
      for (const [k, fieldAst] of Object.entries(shape)) {
        const inner = unwrap(fieldAst).ast;
        if (inner._tag === "Literal") {
          if (get(value, k) === inner.literal) matched = true;
          else {
            mismatch = true;
            break;
          }
        }
      }
      if (matched && !mismatch) tagged.push(option);
    }
    if (tagged.length === 1) return tagged[0];
  }
  return undefined;
}

/**
 * The schema AST of the value at a path, and what the defaults around it say about it. A union on the way is looked
 * through with `branches` (the member indices from a decode issue) or, when `value` is given, by matching the runtime
 * sub-value at that depth.
 */
export function schemaAt(
  ast: SchemaAST.AST,
  path: Path,
  branches?: ReadonlyMap<number, readonly number[]>,
  value?: unknown,
): { readonly schema: SchemaAST.AST; readonly fallback: unknown } | undefined {
  let at: { schema: SchemaAST.AST; readonly fallback: unknown } = {
    schema: ast,
    fallback: undefined,
  };
  let curValue = value;
  for (const [depth, key] of path.entries()) {
    let layer = unwrapBranch(at.schema, at.fallback, branches?.get(depth));
    while (layer.def.type === "union" && curValue !== undefined) {
      const { options } = layer.def as Extract<NodeDef, { readonly type: "union" }>;
      const option = matchUnionMember(options, curValue);
      if (!option) break;
      const fallback =
        layer.fallback !== undefined && parseAst(option, layer.fallback).success
          ? layer.fallback
          : undefined;
      layer = unwrap(option, fallback);
    }
    const { def, fallback } = layer;
    let next: SchemaAST.AST | undefined;
    if (def.type === "object") {
      next = get((def as Extract<NodeDef, { readonly type: "object" }>).shape, key) as
        SchemaAST.AST | undefined;
    } else if (def.type === "record") {
      next = (def as Extract<NodeDef, { readonly type: "record" }>).valueType;
    } else if (def.type === "array") {
      next = (def as Extract<NodeDef, { readonly type: "array" }>).element;
    } else if (def.type === "tuple") {
      const tup = def as Extract<NodeDef, { readonly type: "tuple" }>;
      next = typeof key === "number" ? (tup.items[key] ?? tup.rest) : undefined;
    }
    if (!next) return undefined;
    at = {
      schema: next,
      fallback: def.type === "array" || def.type === "tuple" ? undefined : get(fallback, key),
    };
    curValue = get(curValue, key);
  }
  return at;
}

/** The part of the path that is stored on its own: up to the first list or other value taken whole. */
export function storedPath(ast: SchemaAST.AST, path: Path): Path {
  let node = ast;
  for (const [i, key] of path.entries()) {
    const { def } = unwrap(node);
    if (def.type === "record") {
      node = (def as Extract<NodeDef, { readonly type: "record" }>).valueType;
    } else if (def.type === "object") {
      const next = get((def as Extract<NodeDef, { readonly type: "object" }>).shape, key) as
        SchemaAST.AST | undefined;
      if (!next) return path.slice(0, i + 1);
      node = next;
    } else return path.slice(0, i);
  }
  return path;
}
