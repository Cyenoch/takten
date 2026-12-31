import { type SchemaAST, SchemaIssue } from "effect";

import { fill, schemaAt, storedPath, unwrap, unwrapBranch, type Sparse } from "./defaults";
import { formatPath, getAt, removeAt, same, setAt, startsWith, toJson, type Path } from "./json";
import { mark, markOf } from "./marks";
import { parse, parseAst, type Input, type Schema } from "./parse";

export interface SaveChange {
  /** Where, e.g. `heroes.ann.level`; empty for the save as a whole. */
  readonly path: string;
  /** What was wrong, from the schema. */
  readonly problem: string;
  /**
   * `default`: follows the default again. `clamped`: moved into its limits, a list by dropping its last elements. `custom`: from `repairWith`. `removed`: a
   * list element, a record entry or an unknown field was dropped. `kept`: damaged text that still fits the schema.
   * `older`: an earlier version of the whole save is used.
   */
  readonly action: "default" | "clamped" | "custom" | "removed" | "kept" | "older";
  readonly before?: unknown;
  readonly after?: unknown;
}

export const CHANGED_TEXT: SaveChange = {
  path: "",
  problem: "the text was changed after it was written",
  action: "kept",
};

type Custom = (broken: unknown) => unknown;

/**
 * How to repair a broken value here; returns a marked copy of the schema. Without it a number outside its limits is
 * clamped, a list that is too long keeps its first elements, and anything else goes back to its default; without a
 * default the list element or record entry it belongs to is dropped.
 */
export function repairWith<S extends Schema>(
  schema: S,
  how: "default" | ((broken: unknown) => Input<S>),
): S {
  return mark(schema, { repair: how });
}

/** One given around a union wins over one on the member that failed, at every union on the way in. */
function strategyOf(ast: SchemaAST.AST, members: readonly number[] = []) {
  for (let depth = 0; depth <= members.length; depth++) {
    const how = markOf(unwrapBranch(ast, undefined, members.slice(0, depth)).wrappers, "repair");
    if (how !== undefined) return how as "default" | Custom;
  }
  return undefined;
}

interface FilterRepresentation {
  readonly id?: string;
  readonly payload?: {
    readonly minimum?: number;
    readonly maximum?: number;
    readonly exclusiveMinimum?: boolean;
    readonly exclusiveMaximum?: boolean;
    readonly maxLength?: number;
  };
}

function clampAll(issues: readonly SchemaIssue.Issue[], value: unknown): unknown {
  if (Array.isArray(value)) {
    let minMax = Infinity;
    for (const issue of issues) {
      if (issue._tag !== "Filter") continue;
      const rep = issue.filter.annotations?.representation as FilterRepresentation | undefined;
      const payload = rep?.payload;
      if (!rep || !payload) continue;
      const max =
        rep.id === "effect/schema/isMaxLength"
          ? payload.maxLength
          : rep.id === "effect/schema/isBetweenLength" &&
              typeof payload.minimum === "number" &&
              typeof payload.maximum === "number" &&
              payload.maximum >= payload.minimum
            ? payload.maximum
            : undefined;
      if (typeof max === "number" && max < minMax) minMax = max;
    }
    return minMax < value.length ? value.slice(0, minMax) : undefined;
  }
  if (typeof value !== "number") return undefined;
  let lo = -Infinity;
  let hi = Infinity;
  let bounded = false;
  for (const issue of issues) {
    if (issue._tag !== "Filter") continue;
    const rep = issue.filter.annotations?.representation as FilterRepresentation | undefined;
    const payload = rep?.payload;
    if (!rep || !payload) continue;
    if (rep.id === "effect/schema/isGreaterThanOrEqualTo" && typeof payload.minimum === "number") {
      lo = Math.max(lo, payload.minimum);
      bounded = true;
    } else if (
      rep.id === "effect/schema/isLessThanOrEqualTo" &&
      typeof payload.maximum === "number"
    ) {
      hi = Math.min(hi, payload.maximum);
      bounded = true;
    } else if (
      rep.id === "effect/schema/isBetween" &&
      typeof payload.minimum === "number" &&
      typeof payload.maximum === "number" &&
      payload.minimum <= payload.maximum
    ) {
      if (!payload.exclusiveMinimum) {
        lo = Math.max(lo, payload.minimum);
        bounded = true;
      }
      if (!payload.exclusiveMaximum) {
        hi = Math.min(hi, payload.maximum);
        bounded = true;
      }
    }
  }
  if (!bounded || lo > hi) return undefined;
  const clamped = Math.min(hi, Math.max(lo, value));
  return clamped !== value ? clamped : undefined;
}

interface LeafIssue {
  readonly path: Path;
  readonly issue: SchemaIssue.Issue;
  readonly message: string;
  /** Where Effect could try only one union member: its index, for each union met at a depth of the path. */
  readonly branches: ReadonlyMap<number, readonly number[]>;
}

const formatStandard = /* @__PURE__ */ SchemaIssue.makeFormatterStandardSchemaV1();

function collectLeafIssues(
  issue: SchemaIssue.Issue,
  prefix: Path = [],
  branches: ReadonlyMap<number, readonly number[]> = new Map(),
  out: LeafIssue[] = [],
): LeafIssue[] {
  if (issue._tag === "Pointer") {
    const step = issue.path.map((k) => (typeof k === "symbol" ? String(k) : k));
    return collectLeafIssues(issue.issue, [...prefix, ...step], branches, out);
  }
  if (issue._tag === "Encoding") {
    return collectLeafIssues(issue.issue, prefix, branches, out);
  }
  if (issue._tag === "Composite") {
    for (const child of issue.issues) collectLeafIssues(child, prefix, branches, out);
    return out;
  }
  if (issue._tag === "AnyOf" && issue.issues.length === 1) {
    // Effect tried only one member, by the value's type and tags; unless that failed on the type too, what is wrong is
    // inside it. The issue names the member of the union Effect parsed, which is derived from the schema's, so only
    // its index carries over.
    const only = issue.issues[0]!;
    const index =
      "ast" in only && only._tag !== "InvalidType" ? issue.ast.types.indexOf(only.ast) : -1;
    if (index !== -1) {
      const taken = [...(branches.get(prefix.length) ?? []), index];
      return collectLeafIssues(only, prefix, new Map(branches).set(prefix.length, taken), out);
    }
  }
  const message = formatStandard(issue)
    .issues.map((i) => i.message)
    .join("; ");
  out.push({ path: prefix, issue, message, branches });
  return out;
}

/** Replaces only what does not fit the schema. Undefined if that would be the save as a whole. */
export function repairSparse(
  schema: Schema,
  sparse: Sparse,
): { readonly sparse: Sparse; readonly changes: readonly SaveChange[] } | undefined {
  const rootAst = schema.ast;
  let data: unknown = toJson(sparse.data) ?? {};
  const { removed } = sparse;
  const changes: SaveChange[] = [];
  /** Places where a custom repair already ran. */
  const triedCustom = new Set<string>();
  /** Clamped values already tried at each path, so chained tighter bounds still converge while contradictions stop. */
  const triedClamps = new Map<string, unknown[]>();

  const note = (path: Path, problem: string, action: SaveChange["action"], before: unknown) =>
    changes.push({
      path: formatPath(path),
      problem,
      action,
      before,
      after: action === "removed" ? undefined : getAt(fill(rootAst, data, removed), path),
    });

  /** Returns the place that was changed. */
  const fix = (
    leaf: LeafIssue,
    samePathIssues: readonly SchemaIssue.Issue[],
    currentFilled: unknown,
  ): Path | undefined => {
    let { path } = leaf;
    // Repairing individual fields of a World image could discard evidence of a required scene.
    for (let depth = 0; depth <= path.length; depth++) {
      const ancestor = schemaAt(rootAst, path.slice(0, depth), leaf.branches);
      if (!ancestor) continue;
      const branch = unwrapBranch(ancestor.schema, ancestor.fallback, leaf.branches.get(depth));
      if (markOf(branch.wrappers, "atomic")) return undefined;
    }
    if (leaf.issue._tag === "UnexpectedKey") {
      const before = getAt(data, path);
      // A key the stored data does not have came from a default that no longer fits the schema: nothing to repair.
      if (!removeAt(data, path)) return undefined;
      note(path, leaf.message, "removed", before);
      return path;
    }
    const { branches } = leaf;
    const at = schemaAt(rootAst, path, branches);
    const strategy = at && strategyOf(at.schema, branches.get(path.length));
    const before = getAt(currentFilled, path);
    const key = formatPath(path);
    if (path.length > 0) {
      const custom = typeof strategy === "function";
      if (custom && !triedCustom.has(key)) {
        const value = toJson(strategy(before));
        if (value !== undefined) {
          triedCustom.add(key);
          data = setAt(data, path, value);
          note(path, leaf.message, "custom", before);
          return path;
        }
      } else if (!strategy) {
        const value = clampAll(samePathIssues, before);
        const seen = triedClamps.get(key) ?? [];
        if (value !== undefined && !seen.some((prev) => same(prev, value))) {
          triedClamps.set(key, [...seen, value]);
          data = setAt(data, path, value);
          note(path, leaf.message, "clamped", before);
          return path;
        }
      }
    }
    for (; path.length > 0; path = path.slice(0, -1)) {
      const old = getAt(data, path);
      const place = schemaAt(rootAst, path, branches);
      const parent = schemaAt(rootAst, path.slice(0, -1), branches);
      const container =
        parent &&
        unwrapBranch(parent.schema, parent.fallback, branches.get(path.length - 1)).def.type;
      const filled = place && fill(place.schema, undefined, [], place.fallback);
      const replaceable =
        place !== undefined &&
        // Without an element a list has no place for a default.
        container !== "array" &&
        ((filled === undefined && container === "object" && unwrap(place.schema).optional) ||
          parseAst(place.schema, filled).success);
      const fromAround = place !== undefined && !same(filled, fill(place.schema, undefined, []));
      if (replaceable && fromAround && storedPath(rootAst, path).length < path.length) {
        // Inside a value stored whole only a place's own default shows through; one from around it is written in.
        if (same(old, filled)) continue;
        data = setAt(data, path, filled);
        note(path, leaf.message, "default", old);
        return path;
      }
      if (old === undefined) continue;
      if (!replaceable && container !== "array" && container !== "record") continue;
      removeAt(data, path);
      note(path, leaf.message, replaceable ? "default" : "removed", old);
      return path;
    }
    return undefined;
  };

  for (;;) {
    const currentFilled = fill(rootAst, data, removed);
    const parsed = parse(schema, currentFilled);
    if (parsed.success) return { sparse: { data, removed }, changes };
    const issues = collectLeafIssues(parsed.issue);
    const done: Path[] = [];
    // Last to first, so that dropping a list element does not move the ones still to be looked at.
    for (const issue of [...issues].reverse()) {
      const { path } = issue;
      if (done.some((d) => startsWith(d, path) || startsWith(path, d))) continue;
      const key = formatPath(path);
      const samePath = issues.filter((other) => formatPath(other.path) === key).map((i) => i.issue);
      const fixed = fix(issue, samePath, currentFilled);
      if (!fixed) return undefined;
      done.push(fixed);
    }
  }
}
