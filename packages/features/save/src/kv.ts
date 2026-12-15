import type { PlatformError } from "@takten/platform";
import { Effect } from "effect";

import { pinned, withDefault } from "./defaults";
import { DualRecord, exclusively, type SaveHost } from "./directory";
import { editSparse, type Reset } from "./edit";
import { SaveError, saveError, type SaveErrorCode } from "./errors";
import { kindInternal } from "./internal";
import { isObject, NotJsonError, type Path } from "./json";
import { defineSave, type KindOptions, type MigrationContext, type SaveKind } from "./kind";
import type { DeepMutable, Input, Output, Schema, SparseInput } from "./parse";
import { repairWith, type SaveChange } from "./repair";
import { isFull, isItemTooLarge } from "./store";

export {
  SaveError,
  defineSave,
  pinned,
  repairWith,
  withDefault,
  type KindOptions,
  type MigrationContext,
  type Reset,
  type SaveChange,
  type SaveErrorCode,
  type SaveKind,
  type Schema,
  type SparseInput,
};

/** Discriminated load outcome for a single-key versioned KV entry; never mutates storage. */
export type KvLoadResult<T> =
  | { readonly status: "empty" }
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "migrated"; readonly value: T; readonly fromVersion: number }
  | { readonly status: "repaired"; readonly value: T; readonly changes: readonly SaveChange[] }
  | { readonly status: "newer"; readonly version: number }
  | { readonly status: "unreadable"; readonly error: SaveError };

export interface KvOptions {
  /** Key prefix in storage. Default `"kv"`. */
  readonly prefix?: string;
}

export interface KvSlot<S extends Schema> {
  readonly kind: SaveKind<S>;
  /** Pure read: validates, fills defaults, runs `.next()` migrations and proposes repairs without writing. */
  load(): Effect.Effect<KvLoadResult<Output<S>>, SaveError | PlatformError>;
  /** Validates and atomically persists `data` via `DualRecord`. Refuses overwriting `newer` unless `overwrite: true`. */
  save(
    data: Input<S> | SparseInput<Input<S>>,
    options?: { readonly overwrite?: boolean },
  ): Effect.Effect<Output<S>, SaveError | PlatformError>;
  /**
   * Serialized read-modify-write: loads the current value (or defaults/initial when empty), applies `change` via
   * `editSparse`, validates and commits atomically. Explicitly fails on `newer`, `unreadable`, or `repaired` (unless
   * `repair: true`). A mirror `PlatformError` can follow a committed update. Reload before retrying a
   * non-idempotent change.
   */
  update(
    change: (draft: DeepMutable<Output<S>>, reset: Reset) => void,
    options?: {
      readonly repair?: boolean;
      readonly initial?: Input<S> | SparseInput<Input<S>>;
    },
  ): Effect.Effect<Output<S>, SaveError | PlatformError>;
  /** Removes both `DualRecord` copies. Refuses deleting `newer` unless `overwrite: true`. */
  remove(options?: {
    readonly overwrite?: boolean;
  }): Effect.Effect<void, SaveError | PlatformError>;
}

interface StoredKv {
  readonly version: number;
  readonly data: unknown;
  readonly removed: readonly Path[];
}

function readStored(raw: unknown): StoredKv | undefined {
  if (!isObject(raw)) return undefined;
  const { version, data, removed } = raw;
  if (
    !Number.isInteger(version) ||
    !Array.isArray(removed) ||
    !removed.every(
      (path) =>
        Array.isArray(path) && path.every((k) => typeof k === "string" || typeof k === "number"),
    )
  ) {
    return undefined;
  }
  return { version: version as number, data, removed: removed as Path[] };
}

function mapWriteError(where: string) {
  return (cause: SaveError | PlatformError): Effect.Effect<never, SaveError | PlatformError> => {
    if (cause instanceof SaveError) return Effect.fail(cause);
    if (isItemTooLarge(cause)) {
      return Effect.fail(
        saveError("TOO_LARGE", where, "the value exceeded the host's single-key size limit", cause),
      );
    }
    if (isFull(cause)) {
      return Effect.fail(saveError("FULL", where, "the storage of this device is full", cause));
    }
    return Effect.fail(cause);
  };
}

/**
 * Opens a lightweight single-key versioned store backed by `DualRecord` (two mirrored checksummed keys for
 * interruption-safe atomic writes) and reusing `SaveKind`'s `.next()` migration chain and sparse defaults.
 */
export function openKv<S extends Schema>(
  host: Pick<SaveHost, "storage" | "lock">,
  kind: SaveKind<S>,
  options: KvOptions = {},
): KvSlot<S> {
  const prefix = options.prefix ?? "kv";
  const key = `${prefix}/${encodeURIComponent(kind.name)}`;
  const where = `${prefix}/${kind.name}`;
  const record = new DualRecord<StoredKv | null>(host.storage, key, where, null);
  const ki = kindInternal(kind);

  const inspect = (
    stored: StoredKv | null,
  ): {
    readonly result: KvLoadResult<Output<S>>;
    readonly sparse?: { readonly data: unknown; readonly removed: readonly Path[] };
  } => {
    if (stored === null) return { result: { status: "empty" } };
    const valid = readStored(stored);
    if (!valid) {
      return {
        result: {
          status: "unreadable",
          error: saveError("CORRUPT", where, "the stored record is malformed"),
        },
      };
    }
    if (valid.version > kind.version) {
      return { result: { status: "newer", version: valid.version } };
    }
    const read = ki.read(valid.version, { data: valid.data, removed: valid.removed }, true);
    if (!read.ok) {
      return {
        result: {
          status: "unreadable",
          error: saveError(read.code, where, read.message, read.cause),
        },
      };
    }
    if (read.changes.length > 0) {
      return {
        result: { status: "repaired", value: read.value, changes: read.changes },
        sparse: read.sparse,
      };
    }
    if (valid.version < kind.version) {
      return {
        result: { status: "migrated", value: read.value, fromVersion: valid.version },
        sparse: read.sparse,
      };
    }
    return { result: { status: "ok", value: read.value }, sparse: read.sparse };
  };

  return {
    kind,
    load: Effect.fn("KvSlot.load")(function* () {
      return yield* exclusively(
        host,
        record.read().pipe(Effect.map((copies) => inspect(copies.newest.content).result)),
        `engine-save-kv:${key}`,
      );
    }),
    save: Effect.fn("KvSlot.save")(function* (data, { overwrite = false } = {}) {
      const checked = yield* Effect.try({
        try: () => {
          const sparse = ki.encode(data, where);
          return ki.check(sparse, where);
        },
        catch: (error) => {
          if (error instanceof SaveError) return error;
          throw error;
        },
      });
      return yield* exclusively(
        host,
        Effect.gen(function* () {
          const copies = yield* record.read();
          const current = readStored(copies.newest.content);
          if (!overwrite && current && current.version > kind.version) {
            return yield* saveError(
              "NEWER",
              where,
              `version ${current.version} of a newer game is not replaced by version ${kind.version}`,
            );
          }
          const written = yield* record.write(copies, {
            version: kind.version,
            data: checked.sparse.data,
            removed: checked.sparse.removed,
          });
          if (written.status === "degraded") return yield* written.error;
          return checked.value;
        }).pipe(Effect.catch(mapWriteError(where))),
        `engine-save-kv:${key}`,
      );
    }),
    update: Effect.fn("KvSlot.update")(function* (change, { repair = false, initial } = {}) {
      return yield* exclusively(
        host,
        Effect.gen(function* () {
          const copies = yield* record.read();
          const { result, sparse } = inspect(copies.newest.content);
          if (result.status === "newer") {
            return yield* saveError(
              "NEWER",
              where,
              `version ${result.version} is newer than this game, which reads up to ${kind.version}`,
            );
          }
          if (result.status === "unreadable") return yield* result.error;
          if (result.status === "repaired" && !repair) {
            const list = result.changes.map(
              ({ path, problem }) => `${path || "the save"}: ${problem}`,
            );
            return yield* saveError("DAMAGED", where, `it needs a repair: ${list.join("; ")}`);
          }
          const base = yield* Effect.try({
            try: () => {
              if (sparse) return ki.check(sparse, where);
              const startSparse =
                initial !== undefined
                  ? ki.encode(initial, where)
                  : { data: {}, removed: [] as readonly Path[] };
              return ki.check(startSparse, where);
            },
            catch: (error) => {
              if (error instanceof SaveError) return error;
              throw error;
            },
          });
          const next = yield* Effect.try({
            try: () => {
              const edited = editSparse(kind.schema, base.sparse, base.value, change);
              return ki.check(edited, where);
            },
            catch: (cause) => {
              if (cause instanceof SaveError) return cause;
              if (cause instanceof NotJsonError)
                return saveError("INVALID", where, cause.message, cause);
              throw cause;
            },
          });
          const written = yield* record.write(copies, {
            version: kind.version,
            data: next.sparse.data,
            removed: next.sparse.removed,
          });
          if (written.status === "degraded") return yield* written.error;
          return next.value;
        }).pipe(Effect.catch(mapWriteError(where))),
        `engine-save-kv:${key}`,
      );
    }),
    remove: Effect.fn("KvSlot.remove")(function* ({ overwrite = false } = {}) {
      return yield* exclusively(
        host,
        Effect.gen(function* () {
          let copies = yield* record.read();
          const current = readStored(copies.newest.content);
          if (!overwrite && current && current.version > kind.version) {
            return yield* saveError(
              "NEWER",
              where,
              `version ${current.version} of a newer game is not removed by version ${kind.version}`,
            );
          }
          // Commit a `null` tombstone first, then remove the older copy before the tombstone so a partial I/O failure
          // can never resurrect an earlier value.
          if (copies.newest.content !== null) {
            const written = yield* record.write(copies, null);
            if (written.status === "degraded") return yield* written.error;
            copies = written.copies;
          }
          yield* record.remove(copies);
        }).pipe(Effect.catch(mapWriteError(where))),
        `engine-save-kv:${key}`,
      );
    }),
  };
}
