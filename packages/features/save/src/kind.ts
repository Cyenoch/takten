import { fill, leftOut, storePinned, unwrap, type Sparse } from "./defaults";
import { describeIssues, saveError } from "./errors";
import { registerKind, type KindInternal, type ReadData, type VersionStep } from "./internal";
import { toJson, type Path } from "./json";
import { parse, type Input, type Output, type Schema, type SparseInput } from "./parse";
import { repairSparse, type SaveChange } from "./repair";
import { checkSchema, ruleOf } from "./rules";

export interface MigrationContext<T> {
  /** The old data with its defaults. Use it where the new format needs a value the player may never have set. */
  readonly filled: T;
  /** Default entries the player removed. Change the list if the migration moves or renames their record. */
  readonly removed: Path[];
}

export interface KindOptions {
  /** Earlier versions of a slot that are kept. Default 3. */
  readonly history?: number;
  /**
   * Least milliseconds between two versions in the history, so that frequent autosaves do not push out everything
   * older than a minute. Default 0: every version counts.
   */
  readonly historySpacing?: number;
}

/** One kind of save: its current format and the way there from every older one. `S` is the current schema. */
export interface SaveKind<S extends Schema> {
  readonly name: string;
  readonly version: number;
  readonly schema: S;
  readonly history: number;
  readonly historySpacing: number;
  /**
   * Adds the next version. `migrate` gets a copy of the stored sparse data, without the defaults: a field nobody set
   * is missing, and has to stay missing to follow the new default. Never edit a version that was released.
   */
  next<N extends Schema>(
    version: number,
    schema: N,
    migrate: (
      old: SparseInput<Input<S>>,
      context: MigrationContext<Output<S>>,
    ) => SparseInput<Input<N>>,
  ): SaveKind<N>;
}

function makeKind<S extends Schema>(
  name: string,
  versions: readonly [VersionStep, ...VersionStep[]],
  schema: S,
  history: number,
  historySpacing: number,
): SaveKind<S> {
  const version = (versions.at(-1) as VersionStep).version;

  const pin = ({ data, removed }: Sparse): Sparse => {
    const pinned = storePinned(schema.ast, data, removed);
    return { data: pinned === undefined ? {} : pinned, removed };
  };

  const check = (
    sparse: Sparse,
    where: string,
  ): { readonly value: Output<S>; readonly sparse: Sparse } => {
    // Pinned first: a default made by a function must be stored as it is shown.
    const stored = pin(sparse);
    const parsed = parse(schema, fill(schema.ast, stored.data, stored.removed));
    if (!parsed.success) {
      throw saveError("INVALID", where, describeIssues(parsed.issue));
    }
    return { value: parsed.data, sparse: stored };
  };

  const encode = (input: Input<S> | SparseInput<Input<S>>, where: string): Sparse => {
    let data: unknown;
    try {
      data = toJson(input);
    } catch (cause) {
      throw saveError("INVALID", where, (cause as Error).message, cause);
    }
    return check({ data, removed: leftOut(schema.ast, data) }, where).sparse;
  };

  const start = (sparse: Sparse = { data: {}, removed: [] }): Sparse | undefined => {
    if (ruleOf(unwrap(schema.ast).wrappers) !== "fields") return undefined;
    const pinnedStart = pin(sparse);
    return Object.keys(pinnedStart.data as object).length > 0 ? pinnedStart : undefined;
  };

  const read = (fromVersion: number, sparse: Sparse, repair: boolean): ReadData<Output<S>> => {
    const first = versions[0].version;
    if (fromVersion > version) {
      const message = `version ${fromVersion} is newer than this game, which reads up to ${version}`;
      return { ok: false, code: "NEWER", message };
    }
    if (fromVersion < first) {
      const message = `version ${fromVersion} is no longer supported (oldest: ${first})`;
      return { ok: false, code: "TOO_OLD", message };
    }
    let data = toJson(sparse.data);
    let removed: Path[] = sparse.removed.map((path) => [...path]);
    let filled: unknown;
    const changes: SaveChange[] = [];
    for (const { version: to, schema: stepSchema, migrate } of versions.slice(
      fromVersion - first,
    )) {
      if (to > fromVersion && migrate) {
        try {
          data = toJson(migrate(data, { filled, removed }));
        } catch (cause) {
          const message = `migration from version ${to - 1} to ${to} failed: ${String(cause)}`;
          return { ok: false, code: "MIGRATION", message, cause };
        }
      }
      let parsed = parse(stepSchema, fill(stepSchema.ast, data, removed));
      if (!parsed.success && repair) {
        const repaired = repairSparse(stepSchema, { data, removed });
        if (repaired) {
          data = repaired.sparse.data;
          removed = [...repaired.sparse.removed];
          changes.push(...repaired.changes);
          parsed = parse(stepSchema, fill(stepSchema.ast, data, removed));
        }
      }
      if (!parsed.success) {
        const origin = to > fromVersion ? ` after migrating from ${fromVersion}` : "";
        const message = `version ${to}${origin}: ${describeIssues(parsed.issue)}`;
        return { ok: false, code: "INVALID", message };
      }
      filled = parsed.data;
    }
    return { ok: true, value: filled as Output<S>, sparse: { data, removed }, changes };
  };

  const kind: SaveKind<S> = {
    name,
    version,
    schema,
    history,
    historySpacing,
    next<N extends Schema>(
      nextVersion: number,
      nextSchema: N,
      migrate: (
        old: SparseInput<Input<S>>,
        context: MigrationContext<Output<S>>,
      ) => SparseInput<Input<N>>,
    ): SaveKind<N> {
      if (nextVersion !== version + 1) {
        throw new Error(
          `[save] "${name}": version ${nextVersion} cannot follow version ${version}`,
        );
      }
      checkSchema(nextSchema, name);
      const step: VersionStep = {
        version: nextVersion,
        schema: nextSchema,
        migrate: migrate as VersionStep["migrate"],
      };
      const nextVersions = [...versions, step] as [VersionStep, ...VersionStep[]];
      return makeKind(name, nextVersions, nextSchema, history, historySpacing);
    },
  };

  const internal: KindInternal<S> = { versions, encode, check, pin, start, read };
  registerKind(kind, internal);
  return kind;
}

/**
 * Declares a kind of save, e.g. settings, progress or the current run. Defaults use `withDefault(schema, value)` (or
 * Effect Schema's `Schema.withDecodingDefaultKey`). `name` is part of the storage keys.
 */
export function defineSave<S extends Schema>(
  name: string,
  version: number,
  schema: S,
  { history = 3, historySpacing = 0 }: KindOptions = {},
): SaveKind<S> {
  if (name === "") throw new Error("[save] a kind of save needs a name");
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`[save] "${name}": version must be a whole number >= 1, got ${version}`);
  }
  if (!Number.isInteger(history) || history < 0 || history > 20) {
    throw new Error(
      `[save] "${name}": history must be a whole number from 0 to 20, got ${history}`,
    );
  }
  checkSchema(schema, name);
  return makeKind(name, [{ version, schema }], schema, history, historySpacing);
}
