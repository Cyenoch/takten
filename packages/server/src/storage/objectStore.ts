import { CryptoHasher } from "bun";
import { Clock, Context, Effect, Layer } from "effect";

import { StorageError } from "./s3Driver";

export interface ObjectMetadata {
  readonly key: string;
  readonly sha256: string;
  readonly etag: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly updatedAtMs: number;
}

export interface ObjectData extends ObjectMetadata {
  readonly bytes: Uint8Array;
}

export interface PutObjectOptions {
  readonly contentType?: string;
}

export interface ObjectStoreService {
  readonly put: (
    key: string,
    bytes: Uint8Array,
    options?: PutObjectOptions,
  ) => Effect.Effect<ObjectMetadata, StorageError>;
  readonly get: (key: string) => Effect.Effect<ObjectData | null, StorageError>;
  readonly head: (key: string) => Effect.Effect<ObjectMetadata | null, StorageError>;
  readonly delete: (key: string) => Effect.Effect<boolean, StorageError>;
  readonly list: (prefix?: string) => Effect.Effect<ReadonlyArray<ObjectMetadata>, StorageError>;
}

export class ObjectStore extends Context.Service<ObjectStore, ObjectStoreService>()(
  "@takten/server/storage/ObjectStore",
) {}

export interface MemoryObjectStoreSnapshot {
  readonly entries: ReadonlyMap<string, ObjectMetadata>;
  readonly blobs: ReadonlyMap<string, Uint8Array>;
}

export interface ObjectStoreSnapshotDiff {
  readonly added: ReadonlyArray<ObjectMetadata>;
  readonly removed: ReadonlyArray<ObjectMetadata>;
  readonly modified: ReadonlyArray<{
    readonly key: string;
    readonly before: ObjectMetadata;
    readonly after: ObjectMetadata;
  }>;
}

export interface MemoryObjectStoreInspectView {
  readonly entries: ReadonlyArray<ObjectMetadata>;
  readonly uniqueBlobCount: number;
  readonly totalLogicalBytes: number;
  readonly totalDeduplicatedBytes: number;
}

export interface MemoryObjectStoreOptions {
  readonly nowMs?: () => number;
}

export interface MemoryObjectStoreHandle {
  readonly layer: Layer.Layer<ObjectStore>;
  readonly store: ObjectStoreService;
  readonly captureSnapshot: () => MemoryObjectStoreSnapshot;
  readonly restoreSnapshot: (snapshot: MemoryObjectStoreSnapshot) => void;
  readonly inspect: () => MemoryObjectStoreInspectView;
}

function validateObjectKey(key: string, operation: string): Effect.Effect<string, StorageError> {
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    key.trim().length === 0 ||
    key.includes("\0") ||
    key.startsWith("/") ||
    key.includes("//")
  ) {
    return Effect.fail(
      new StorageError({
        operation,
        reason: "INVALID_KEY",
        detail: `Invalid object key "${key}"`,
      }),
    );
  }
  const segments = key.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return Effect.fail(
        new StorageError({
          operation,
          reason: "INVALID_KEY",
          detail: `Invalid path segment "${seg}" in object key "${key}"`,
        }),
      );
    }
  }
  return Effect.succeed(key);
}

function sha256Hex(bytes: Uint8Array): string {
  const hasher = new CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

/**
 * Computes a deterministic structural diff between two `MemoryObjectStoreSnapshot`s
 * using content SHA-256 digests.
 */
export function diffObjectStoreSnapshots(
  before: MemoryObjectStoreSnapshot,
  after: MemoryObjectStoreSnapshot,
): ObjectStoreSnapshotDiff {
  const added: Array<ObjectMetadata> = [];
  const removed: Array<ObjectMetadata> = [];
  const modified: Array<{
    readonly key: string;
    readonly before: ObjectMetadata;
    readonly after: ObjectMetadata;
  }> = [];

  for (const [key, beforeMeta] of before.entries) {
    const afterMeta = after.entries.get(key);
    if (afterMeta === undefined) {
      removed.push(beforeMeta);
    } else if (
      beforeMeta.sha256 !== afterMeta.sha256 ||
      beforeMeta.contentType !== afterMeta.contentType
    ) {
      modified.push({ key, before: beforeMeta, after: afterMeta });
    }
  }

  for (const [key, afterMeta] of after.entries) {
    if (!before.entries.has(key)) {
      added.push(afterMeta);
    }
  }

  added.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  removed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  modified.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  return { added, removed, modified };
}

/**
 * In-memory content-addressed (SHA-256 deduplicated) `ObjectStore` with
 * copy-on-write snapshot capture & restore for sandbox time-travel.
 */
export function createMemoryObjectStore(
  options: MemoryObjectStoreOptions = {},
): MemoryObjectStoreHandle {
  let entries = new Map<string, ObjectMetadata>();
  let blobs = new Map<string, Uint8Array>();

  const readNowMs: Effect.Effect<number> = options.nowMs
    ? Effect.sync(options.nowMs)
    : Clock.currentTimeMillis;

  const isShaReferenced = (sha256: string): boolean => {
    for (const meta of entries.values()) {
      if (meta.sha256 === sha256) return true;
    }
    return false;
  };

  const store: ObjectStoreService = {
    put: Effect.fn("MemoryObjectStore.put")(function* (
      key: string,
      bytes: Uint8Array,
      putOptions?: PutObjectOptions,
    ) {
      yield* validateObjectKey(key, "objectStore.put");
      if (!(bytes instanceof Uint8Array)) {
        return yield* new StorageError({
          operation: "objectStore.put",
          reason: "INVALID_KEY",
          detail: "Object payload must be a Uint8Array",
        });
      }
      const nowMs = yield* readNowMs;
      const copy = bytes.slice();
      const sha256 = sha256Hex(copy);
      if (!blobs.has(sha256)) {
        blobs.set(sha256, copy);
      }

      const prevMeta = entries.get(key);
      const metadata: ObjectMetadata = {
        key,
        sha256,
        etag: `"${sha256.slice(0, 32)}"`,
        byteLength: copy.byteLength,
        contentType: putOptions?.contentType ?? "application/octet-stream",
        updatedAtMs: nowMs,
      };
      entries.set(key, metadata);

      if (
        prevMeta !== undefined &&
        prevMeta.sha256 !== sha256 &&
        !isShaReferenced(prevMeta.sha256)
      ) {
        blobs.delete(prevMeta.sha256);
      }
      return metadata;
    }),

    get: Effect.fn("MemoryObjectStore.get")(function* (key: string) {
      yield* validateObjectKey(key, "objectStore.get");
      const meta = entries.get(key);
      if (meta === undefined) return null;
      const blob = blobs.get(meta.sha256);
      if (blob === undefined) {
        return yield* new StorageError({
          operation: "objectStore.get",
          reason: "UNKNOWN_COMMIT",
          detail: `Missing content-addressed blob "${meta.sha256}" for key "${key}"`,
        });
      }
      return {
        ...meta,
        bytes: blob.slice(),
      };
    }),

    head: Effect.fn("MemoryObjectStore.head")(function* (key: string) {
      yield* validateObjectKey(key, "objectStore.head");
      return entries.get(key) ?? null;
    }),

    delete: Effect.fn("MemoryObjectStore.delete")(function* (key: string) {
      yield* validateObjectKey(key, "objectStore.delete");
      const prevMeta = entries.get(key);
      if (prevMeta === undefined) return false;
      entries.delete(key);
      if (!isShaReferenced(prevMeta.sha256)) {
        blobs.delete(prevMeta.sha256);
      }
      return true;
    }),

    list: (prefix?: string) =>
      Effect.sync(() => {
        const out: Array<ObjectMetadata> = [];
        for (const meta of entries.values()) {
          if (prefix === undefined || meta.key.startsWith(prefix)) {
            out.push(meta);
          }
        }
        out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        return out;
      }).pipe(Effect.withSpan("MemoryObjectStore.list")),
  };

  const captureSnapshot = (): MemoryObjectStoreSnapshot => ({
    entries: new Map(entries),
    blobs: new Map(blobs),
  });

  const restoreSnapshot = (snapshot: MemoryObjectStoreSnapshot): void => {
    entries = new Map(snapshot.entries);
    blobs = new Map(snapshot.blobs);
  };

  const inspect = (): MemoryObjectStoreInspectView => {
    const sorted = Array.from(entries.values()).sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    );
    let totalLogicalBytes = 0;
    for (const m of sorted) {
      totalLogicalBytes += m.byteLength;
    }
    let totalDeduplicatedBytes = 0;
    for (const b of blobs.values()) {
      totalDeduplicatedBytes += b.byteLength;
    }
    return {
      entries: sorted,
      uniqueBlobCount: blobs.size,
      totalLogicalBytes,
      totalDeduplicatedBytes,
    };
  };

  return {
    layer: Layer.succeed(ObjectStore, store),
    store,
    captureSnapshot,
    restoreSnapshot,
    inspect,
  };
}

export const memoryObjectStoreLayer = (
  options: MemoryObjectStoreOptions = {},
): Layer.Layer<ObjectStore> => createMemoryObjectStore(options).layer;
