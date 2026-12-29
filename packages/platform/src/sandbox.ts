import {
  SandboxRegistry,
  type JsonValue,
  type SandboxParticipant,
  type SandboxRegistryApi,
} from "@takten/core";
import { Effect, Layer, Option, type Scope } from "effect";

import { DownloadError } from "./downloadError";
import { PlatformError } from "./errors";
import {
  MINI_GAME_MAX_ITEM_BYTES,
  Platform,
  type PlatformApi,
  type PlatformClipboard,
  type PlatformFileStore,
  type PlatformHttpSend,
  type PlatformSocket,
  type PlatformStorage,
  type SocketOptions,
} from "./types";
import { utf8Length } from "./utf8";

/** WeChat mini-game single-key UTF-8 limit (`1 MiB` = `1,048,576 B`). */
export const WECHAT_MAX_ITEM_BYTES = MINI_GAME_MAX_ITEM_BYTES;
/** Soft DevTools warning threshold (`800 KiB` = `819,200 B`). */
export const WECHAT_WARNING_ITEM_BYTES = 800 * 1024;
/** WeChat mini-game total storage UTF-8 limit (`10 MiB` = `10,485,760 B`). */
export const WECHAT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
/** Default mini-game user file store cap (`200 MiB`). */
export const SANDBOX_MAX_FILE_STORE_BYTES = 200 * 1024 * 1024;

export interface SandboxStorageSnapshot {
  readonly entries: ReadonlyMap<string, string>;
  readonly usedBytes: number;
}

/** Writes between two captures, by key: what the earlier and the later one hold, null where one holds nothing. */
type SandboxStorageChanges = ReadonlyMap<
  string,
  { readonly from: string | null; readonly to: string | null }
>;

export interface SandboxStorageOptions {
  readonly id?: string;
  readonly maxItemBytes?: number;
  readonly warningItemBytes?: number;
  readonly maxTotalBytes?: number;
  readonly initial?: Readonly<Record<string, string>>;
}

export interface SandboxStorage
  extends PlatformStorage, SandboxParticipant<SandboxStorageSnapshot> {
  readonly usedBytes: number;
  readonly maxItemBytes: number;
  readonly warningItemBytes: number;
  readonly maxTotalBytes: number;
  entries(): ReadonlyMap<string, string>;
  /** Simulates a full storage device (`reason: "quota"` on subsequent writes). */
  injectQuotaFull(enabled: boolean): void;
  /**
   * Simulates a power-loss torn write: after `afterWrites` normal writes (default `0`), the target `set()`
   * persists only the first half of `value`, fails with `reason: "io"`, and refuses subsequent writes/removals
   * until `clearFaults()` or `restore(checkpoint)` runs.
   */
  injectNextHalfWrite(afterWrites?: number): void;
  /** Clears any active fault injections (`quotaFull`, armed half-write, or post-power-loss lockup). */
  clearFaults(): void;
  /** Resets storage contents to empty and clears faults. */
  reset(): void;
}

export function createSandboxStorage(options: SandboxStorageOptions = {}): SandboxStorage {
  const id = options.id ?? "@takten/platform/storage";
  const maxItemBytes = options.maxItemBytes ?? WECHAT_MAX_ITEM_BYTES;
  const warningItemBytes = options.warningItemBytes ?? WECHAT_WARNING_ITEM_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? WECHAT_MAX_TOTAL_BYTES;

  let entries = new Map<string, string>();
  let usedBytes = 0;
  let shared = false;

  if (options.initial) {
    for (const [k, v] of Object.entries(options.initial)) {
      entries.set(k, v);
      usedBytes += utf8Length(v);
    }
  }

  let quotaFull = false;
  let halfWriteAfter: number | undefined;
  let powerLost = false;

  const ensureWritableMap = (): Map<string, string> => {
    if (shared) {
      entries = new Map(entries);
      shared = false;
    }
    return entries;
  };

  const putEntry = (key: string, value: string): void => {
    const map = ensureWritableMap();
    const prev = map.get(key);
    const prevBytes = prev !== undefined ? utf8Length(prev) : 0;
    const nextBytes = utf8Length(value);
    map.set(key, value);
    usedBytes += nextBytes - prevBytes;
  };

  return {
    id,
    maxItemBytes,
    warningItemBytes,
    maxTotalBytes,
    get usedBytes() {
      return usedBytes;
    },
    entries() {
      return entries;
    },
    listKeys: () => Effect.sync(() => [...entries.keys()]),
    get: Effect.fn("SandboxStorage.get")((key: string) =>
      Effect.sync(() => entries.get(key) ?? null),
    ),
    set: Effect.fn("SandboxStorage.set")((key: string, value: string) =>
      Effect.try({
        try: () => {
          if (powerLost) {
            throw new PlatformError({
              detail: `[platform/sandbox] storage unavailable after injected power loss (writing "${key}")`,
              reason: "io",
            });
          }
          const valueBytes = utf8Length(value);
          // Single-key limit is checked before total quota so oversized items never masquerade as quota exhaustion.
          if (valueBytes > maxItemBytes) {
            throw new PlatformError({
              detail: `setStorage:fail exceed storage item max length (${valueBytes} > ${maxItemBytes} bytes for "${key}")`,
              reason: "item-too-large",
            });
          }
          const existing = entries.get(key);
          const prevBytes = existing !== undefined ? utf8Length(existing) : 0;
          const nextTotal = usedBytes - prevBytes + valueBytes;
          if (quotaFull || nextTotal > maxTotalBytes) {
            const detail = quotaFull
              ? `setStorage:fail exceed storage max size (injected QuotaFull fault; ${nextTotal} / ${maxTotalBytes} bytes)`
              : `setStorage:fail exceed storage max size (${nextTotal} > ${maxTotalBytes} bytes)`;
            throw new PlatformError({
              detail,
              reason: "quota",
            });
          }
          if (halfWriteAfter !== undefined) {
            if (halfWriteAfter > 0) {
              halfWriteAfter -= 1;
            } else {
              halfWriteAfter = undefined;
              powerLost = true;
              const torn = value.length <= 1 ? "\0" : value.slice(0, Math.floor(value.length / 2));
              putEntry(key, torn);
              throw new PlatformError({
                detail: `[platform/sandbox] injected half-write power loss on "${key}"`,
                reason: "io",
              });
            }
          }
          putEntry(key, value);
        },
        catch: (cause) =>
          cause instanceof PlatformError
            ? cause
            : new PlatformError({
                detail: cause instanceof Error ? cause.message : String(cause),
                reason: "io",
                cause,
              }),
      }),
    ),
    remove: Effect.fn("SandboxStorage.remove")((key: string) =>
      Effect.try({
        try: () => {
          if (powerLost) {
            throw new PlatformError({
              detail: `[platform/sandbox] storage unavailable after injected power loss (removing "${key}")`,
              reason: "io",
            });
          }
          const existing = entries.get(key);
          if (existing === undefined) return;
          const map = ensureWritableMap();
          map.delete(key);
          usedBytes -= utf8Length(existing);
        },
        catch: (cause) =>
          cause instanceof PlatformError
            ? cause
            : new PlatformError({
                detail: cause instanceof Error ? cause.message : String(cause),
                reason: "io",
                cause,
              }),
      }),
    ),
    injectQuotaFull(enabled: boolean): void {
      quotaFull = enabled;
    },
    injectNextHalfWrite(afterWrites = 0): void {
      if (!Number.isInteger(afterWrites) || afterWrites < 0) {
        throw new RangeError(
          `[platform/sandbox] injectNextHalfWrite afterWrites must be a non-negative integer, got ${afterWrites}`,
        );
      }
      halfWriteAfter = afterWrites;
      powerLost = false;
    },
    clearFaults(): void {
      quotaFull = false;
      halfWriteAfter = undefined;
      powerLost = false;
    },
    reset(): void {
      entries = new Map();
      usedBytes = 0;
      shared = false;
      quotaFull = false;
      halfWriteAfter = undefined;
      powerLost = false;
    },
    capture(): SandboxStorageSnapshot {
      shared = true;
      return { entries, usedBytes };
    },
    restore(snapshot: SandboxStorageSnapshot): void {
      entries = snapshot.entries as Map<string, string>;
      usedBytes = snapshot.usedBytes;
      shared = true;
      halfWriteAfter = undefined;
      powerLost = false;
    },
    changes(
      from: SandboxStorageSnapshot,
      to: SandboxStorageSnapshot,
    ): SandboxStorageChanges | null {
      if (from.entries === to.entries) return null;
      const changed = new Map<string, { from: string | null; to: string | null }>();
      for (const [key, value] of to.entries) {
        const before = from.entries.get(key) ?? null;
        if (before !== value) changed.set(key, { from: before, to: value });
      }
      for (const [key, before] of from.entries) {
        if (!to.entries.has(key)) changed.set(key, { from: before, to: null });
      }
      return changed.size > 0 ? changed : null;
    },
    apply(changes: unknown): void {
      // They were within the limits when the game wrote them: made again as they were, past limits and faults.
      for (const [key, { from, to }] of changes as SandboxStorageChanges) {
        const existing = entries.get(key);
        // Something else wrote the key since: a step of an edited game. Its outcome stays.
        if ((existing ?? null) !== from) continue;
        if (to !== null) {
          putEntry(key, to);
        } else if (existing !== undefined) {
          ensureWritableMap().delete(key);
          usedBytes -= utf8Length(existing);
        }
      }
    },
    inspect(): JsonValue {
      const items: Record<string, JsonValue> = {};
      const sortedKeys = [...entries.keys()].sort();
      for (const k of sortedKeys) {
        const text = entries.get(k)!;
        const bytes = utf8Length(text);
        items[k] = {
          bytes,
          warning: bytes >= warningItemBytes,
          preview: text.length > 256 ? `${text.slice(0, 256)}…` : text,
        };
      }
      return {
        usedBytes,
        maxItemBytes,
        warningItemBytes,
        maxTotalBytes,
        keyCount: entries.size,
        faults: {
          quotaFull,
          halfWriteArmed: halfWriteAfter !== undefined,
          powerLost,
        },
        items,
      };
    },
  };
}

export interface SandboxFileStoreSnapshot {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly usedBytes: number;
}

export interface SandboxFileStoreOptions {
  readonly id?: string;
  readonly maxTotalBytes?: number;
  readonly pathPrefix?: string;
  readonly download?: (
    url: string,
  ) => Effect.Effect<{ readonly bytes: Uint8Array; readonly status: number }, DownloadError>;
}

export interface SandboxFileStore
  extends PlatformFileStore, SandboxParticipant<SandboxFileStoreSnapshot> {
  readonly usedBytes: number;
  readonly maxTotalBytes: number;
  readBytes(nameOrPath: string): Uint8Array | undefined;
}

export function createSandboxFileStore(options: SandboxFileStoreOptions = {}): SandboxFileStore {
  const id = options.id ?? "@takten/platform/fileStore";
  const maxTotalBytes = options.maxTotalBytes ?? SANDBOX_MAX_FILE_STORE_BYTES;
  const prefix = options.pathPrefix ?? "sandbox://files/";

  let files = new Map<string, Uint8Array>();
  let usedBytes = 0;
  let shared = false;
  let tempSeq = 0;
  const temps = new Map<string, Uint8Array>();

  const ensureWritable = (): Map<string, Uint8Array> => {
    if (shared) {
      files = new Map(files);
      shared = false;
    }
    return files;
  };

  return {
    id,
    maxTotalBytes,
    get usedBytes() {
      return usedBytes;
    },
    path(name: string): string {
      return `${prefix}${name}`;
    },
    readBytes(nameOrPath: string): Uint8Array | undefined {
      const normalized = nameOrPath.startsWith(prefix)
        ? nameOrPath.slice(prefix.length)
        : nameOrPath;
      return files.get(normalized) ?? temps.get(nameOrPath);
    },
    list: Effect.fn("SandboxFileStore.list")(() =>
      Effect.sync(() => {
        const out = new Map<string, number>();
        for (const [name, bytes] of files) out.set(name, bytes.byteLength);
        return out;
      }),
    ),
    download: Effect.fn("SandboxFileStore.download")(function* (
      url: string,
      onProgress?: (bytes: number) => void,
    ) {
      const fetched = options.download
        ? yield* options.download(url)
        : { bytes: new Uint8Array(0), status: 200 };
      const copy = fetched.bytes.slice();
      onProgress?.(copy.byteLength);
      const tempPath = `sandbox://tmp/${++tempSeq}`;
      temps.set(tempPath, copy);
      return { path: tempPath, status: fetched.status };
    }),
    keep: Effect.fn("SandboxFileStore.keep")((tempPath: string, name: string) =>
      Effect.try({
        try: () => {
          const data = temps.get(tempPath);
          if (!data) {
            throw new DownloadError({
              problem: "storage",
              passing: false,
              detail: `[platform/sandbox] temporary file "${tempPath}" does not exist`,
            });
          }
          const prev = files.get(name);
          const nextTotal = usedBytes - (prev?.byteLength ?? 0) + data.byteLength;
          if (nextTotal > maxTotalBytes) {
            throw new DownloadError({
              problem: "storage",
              passing: false,
              detail: `[platform/sandbox] fileStore "${name}" exceeded maxTotalBytes (${nextTotal} > ${maxTotalBytes})`,
            });
          }
          temps.delete(tempPath);
          ensureWritable().set(name, data);
          usedBytes = nextTotal;
        },
        catch: (cause) =>
          cause instanceof DownloadError
            ? cause
            : new DownloadError({
                problem: "storage",
                passing: false,
                detail: `[platform/sandbox] fileStore "${name}": ${cause instanceof Error ? cause.message : String(cause)}`,
                cause,
              }),
      }),
    ),
    remove: Effect.fn("SandboxFileStore.remove")((name: string) =>
      Effect.sync(() => {
        const existing = files.get(name);
        if (!existing) return;
        ensureWritable().delete(name);
        usedBytes -= existing.byteLength;
      }),
    ),
    capture(): SandboxFileStoreSnapshot {
      shared = true;
      return { files, usedBytes };
    },
    restore(snapshot: SandboxFileStoreSnapshot): void {
      files = snapshot.files as Map<string, Uint8Array>;
      usedBytes = snapshot.usedBytes;
      shared = true;
    },
    inspect(): JsonValue {
      const sizes: Record<string, number> = {};
      for (const name of [...files.keys()].sort()) {
        sizes[name] = files.get(name)!.byteLength;
      }
      return {
        usedBytes,
        maxTotalBytes,
        fileCount: files.size,
        files: sizes,
      };
    },
  };
}

export interface SandboxClipboard extends PlatformClipboard, SandboxParticipant<string> {
  readonly text: string;
}

export function createSandboxClipboard(
  options: { readonly id?: string; readonly initial?: string } = {},
): SandboxClipboard {
  const id = options.id ?? "@takten/platform/clipboard";
  let text = options.initial ?? "";

  return {
    id,
    get text() {
      return text;
    },
    readText: Effect.fn("SandboxClipboard.readText")(() => Effect.sync(() => text)),
    writeText: Effect.fn("SandboxClipboard.writeText")((next: string) =>
      Effect.sync(() => {
        text = next;
      }),
    ),
    capture(): string {
      return text;
    },
    restore(snapshot: string): void {
      text = snapshot;
    },
    inspect(): JsonValue {
      return { text, bytes: utf8Length(text) };
    },
  };
}

export interface WithSandboxPlatformOptions {
  readonly registry?: SandboxRegistryApi;
  readonly storage?: SandboxStorage;
  readonly fileStore?: SandboxFileStore;
  readonly clipboard?: SandboxClipboard;
  readonly httpSend?: PlatformHttpSend;
  readonly connectSocket?: (
    url: string,
    options?: SocketOptions,
  ) => Effect.Effect<PlatformSocket, never, Scope.Scope>;
}

/** Wraps an existing `PlatformApi` with CoW sandbox storage, file store, clipboard, and optional network overrides. */
export function wrapPlatformWithSandbox(
  base: PlatformApi,
  options: WithSandboxPlatformOptions = {},
): {
  readonly platform: PlatformApi;
  readonly storage: SandboxStorage;
  readonly fileStore: SandboxFileStore;
  readonly clipboard: SandboxClipboard;
  readonly unregister: () => void;
} {
  const storage = options.storage ?? createSandboxStorage();
  const fileStore =
    options.fileStore ??
    createSandboxFileStore({
      download: (url) =>
        base.fetchBytes(url).pipe(
          Effect.map((bytes) => ({ bytes, status: 200 })),
          Effect.mapError((cause) =>
            cause instanceof DownloadError
              ? cause
              : new DownloadError({
                  problem: "network",
                  passing: false,
                  detail: `[platform/sandbox] download "${url}" failed: ${cause.message}`,
                  cause,
                }),
          ),
        ),
    });
  const clipboard = options.clipboard ?? createSandboxClipboard();
  const cleanups: (() => void)[] = [];
  if (options.registry) {
    cleanups.push(options.registry.register(storage));
    cleanups.push(options.registry.register(fileStore));
    cleanups.push(options.registry.register(clipboard));
  }

  const httpSend = options.httpSend;
  const connectSocket = options.connectSocket;
  const platform = Object.defineProperties(Object.create(base) as PlatformApi, {
    storage: { value: storage, enumerable: true, writable: true, configurable: true },
    fileStore: { value: fileStore, enumerable: true, writable: true, configurable: true },
    clipboard: { value: clipboard, enumerable: true, writable: true, configurable: true },
    ...(httpSend !== undefined
      ? { httpSend: { value: httpSend, enumerable: true, writable: true, configurable: true } }
      : {}),
    ...(connectSocket !== undefined
      ? {
          connectSocket: {
            value: connectSocket,
            enumerable: true,
            writable: true,
            configurable: true,
          },
        }
      : {}),
  });

  return {
    platform,
    storage,
    fileStore,
    clipboard,
    unregister() {
      for (const fn of cleanups.splice(0)) fn();
    },
  };
}

/**
 * Layer transformer replacing a host `Platform`'s `storage`, `fileStore`, `clipboard` (and optional network
 * transports) with deterministic CoW sandbox counterparts, auto-registering them with `SandboxRegistry` when present.
 */
export function withSandboxPlatform(
  options: WithSandboxPlatformOptions = {},
): Layer.Layer<Platform, never, Platform> {
  return Layer.effect(
    Platform,
    Effect.gen(function* () {
      const base = yield* Platform;
      const ambientRegistry = Option.getOrUndefined(yield* Effect.serviceOption(SandboxRegistry));
      const registry = options.registry ?? ambientRegistry;
      const wrapped = wrapPlatformWithSandbox(base, {
        ...options,
        ...(registry ? { registry } : {}),
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => wrapped.unregister()));
      return wrapped.platform;
    }),
  );
}
