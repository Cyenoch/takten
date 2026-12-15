import { xxHash32Words } from "@takten/math";
import {
  downloadError,
  downloadErrorIn,
  retryDownload,
  statusError,
  type DownloadError,
  type PlatformApi,
  type PlatformFileStore,
} from "@takten/platform";
import { Cause, Deferred, Effect, Exit, type Scope } from "effect";

import type { PublishedAssets } from "./assetPaths";

/** Subpackages that are on the game's own server. */
export interface RemoteFiles {
  /** Ends with a slash. */
  readonly url: string;
  /** Names from `remoteName`. The game never asks for a list, so a version always gets the files it was built with. */
  readonly subpackages: Readonly<Record<string, readonly string[]>>;
}

/** Of the bytes as 8 hexadecimal digits. Files that only differ in trailing zeros have different ones. */
export function contentHash(content: Uint8Array): string {
  const words = new Uint32Array(Math.ceil(content.length / 4) + 1);
  new Uint8Array(words.buffer).set(content);
  // The padding is zeros, so the length tells them apart.
  words[words.length - 1] = content.length;
  return xxHash32Words(words).toString(16).padStart(8, "0");
}

/**
 * `1a2b3c4d-5120.png`: equal files have one name, and everything that the download has to be is in it. All of it is
 * lower case, so `map.TXT` and `map.txt` with the same content are one file, as they are on many file systems.
 */
export const remoteName = (content: Uint8Array, extension: string): string =>
  `${contentHash(content)}-${content.length}${extension.toLowerCase()}`;

/** Whether `content` is the file that `name` names. A name that `remoteName` would not write names no file. */
export function isRemoteFile(name: string, content: Uint8Array): boolean {
  const dot = name.indexOf(".");
  return remoteName(content, dot < 0 ? "" : name.slice(dot)) === name;
}

const sizeOf = (name: string): number => Number.parseInt(name.slice(9), 10);

/** Runs `work` in `scope`, sharing an in-flight attempt and keeping only a successful value. */
class Shared<K, A, E> {
  private readonly values = new Map<K, A>();
  private readonly running = new Map<K, Deferred.Deferred<A, E>>();

  constructor(
    private readonly scope: Scope.Scope,
    private readonly retryJoinedFailure = false,
  ) {}

  get(key: K, work: () => Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.gen({ self: this }, function* () {
      if (this.values.has(key)) return this.values.get(key) as A;
      const joined = this.running.get(key);
      // It began before this call, maybe without a network. If it fails, all calls that waited for it share the next one.
      if (joined) {
        const exit = yield* Effect.exit(Deferred.await(joined));
        if (Exit.isSuccess(exit)) return exit.value;
        if (!this.retryJoinedFailure || Cause.hasInterruptsOnly(exit.cause)) {
          return yield* Exit.failCause(exit.cause);
        }
        if (this.values.has(key)) return this.values.get(key) as A;
      }
      let pending = this.running.get(key);
      if (!pending) {
        const current = Deferred.makeUnsafe<A, E>();
        this.running.set(key, current);
        const fiber = yield* Effect.forkIn(work(), this.scope);
        fiber.addObserver((exit) => {
          if (this.running.get(key) === current) this.running.delete(key);
          if (Exit.isSuccess(exit)) this.values.set(key, exit.value);
          Deferred.doneUnsafe(current, exit);
        });
        pending = current;
      }
      return yield* Deferred.await(pending);
    });
  }
}

/** Keeps what the subpackages of this version need on the device, and nothing else. */
class Downloads {
  private readonly stored: Shared<undefined, Set<string>, DownloadError>;
  private readonly files: Shared<string, void, DownloadError>;
  private readonly received = new Map<string, number>();
  /** Why a file is being tried again. */
  private readonly problems = new Map<string, DownloadError>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly platform: PlatformApi,
    private readonly store: PlatformFileStore,
    private readonly remote: RemoteFiles,
    scope: Scope.Scope,
  ) {
    this.stored = new Shared(scope);
    this.files = new Shared(scope, true);
  }

  load(
    names: readonly string[],
    onProgress: Parameters<PlatformApi["loadSubpackage"]>[1],
  ): Effect.Effect<void, DownloadError> {
    const total = names.reduce((sum, name) => sum + sizeOf(name), 0);
    const report = () => {
      const [problem] = names.flatMap((name) => this.problems.get(name) ?? []);
      onProgress?.({
        loaded: names.reduce((sum, name) => sum + (this.received.get(name) ?? 0), 0),
        total,
        ...(problem && { problem }),
      });
    };
    return Effect.acquireUseRelease(
      Effect.sync(() => void this.listeners.add(report)),
      () =>
        Effect.forEach(names, (name) => this.ensure(name), {
          concurrency: "unbounded",
          discard: true,
        }),
      () => Effect.sync(() => void this.listeners.delete(report)),
    );
  }

  private ensure(name: string): Effect.Effect<void, DownloadError> {
    return this.files.get(name, () => this.fetch(name));
  }

  private count(name: string, bytes: number, problem?: DownloadError): void {
    this.received.set(name, bytes);
    if (problem) this.problems.set(name, problem);
    else this.problems.delete(name);
    for (const listener of this.listeners) listener();
  }

  /** The names that are there with the right size; whatever else is in the store makes room first. */
  private clean(): Effect.Effect<Set<string>, DownloadError> {
    return Effect.gen({ self: this }, function* () {
      const wanted = new Set(Object.values(this.remote.subpackages).flat());
      const found = yield* this.store.list();
      const good = new Set<string>();
      for (const [name, bytes] of found) {
        // A phone that was switched off while it wrote can leave a part of a file.
        if (wanted.has(name) && bytes === sizeOf(name)) good.add(name);
        else yield* this.store.remove(name);
      }
      return good;
    });
  }

  private fetch(name: string): Effect.Effect<void, DownloadError> {
    return Effect.gen({ self: this }, function* () {
      const stored = yield* this.stored.get(undefined, () => this.clean());
      if (!stored.has(name)) {
        const path = yield* this.download(name);
        yield* this.store.keep(path, name);
        stored.add(name);
      }
      this.count(name, sizeOf(name));
    });
  }

  /** The path of a temporary file with the right content. */
  private download(name: string): Effect.Effect<string, DownloadError> {
    const url = this.remote.url + name;
    return retryDownload(this.attempt(name, url), {
      signals: this.platform,
      onFailure: (error) => this.count(name, 0, downloadErrorIn(error)),
    }).pipe(Effect.tapError(() => Effect.sync(() => this.count(name, 0))));
  }

  private attempt(name: string, url: string): Effect.Effect<string, DownloadError> {
    return Effect.gen({ self: this }, function* () {
      const { path, status } = yield* this.store.download(url, (bytes) => this.count(name, bytes));
      if (status !== 200) return yield* statusError(`[assets] ${url}`, status);
      const content = yield* this.platform
        .fetchBytes(path)
        .pipe(
          Effect.catchTag("PlatformError", (cause) =>
            Effect.fail(downloadError("storage", cause.message, { cause })),
          ),
        );
      if (isRemoteFile(name, content)) return path;
      // Some networks answer with a page of their own.
      const reason = `got ${content.length} bytes that are not this file`;
      return yield* downloadError("server", `[assets] ${url}: ${reason}`, { passing: true });
    });
  }
}

/**
 * Lets `loadSubpackage` get these subpackages from the game's server, for good: the next start needs no network for what
 * is there. Returns the arguments for `withAssetPaths`.
 * Only in the entry of games that have any. Bundled into games: no Bun APIs here.
 */
export function withRemoteFiles<P extends PlatformApi>(
  platform: P,
  remote: RemoteFiles,
  assets: PublishedAssets,
  scope: Scope.Scope,
): [P, PublishedAssets] {
  const store = platform.fileStore;
  if (!store) throw new Error(`[assets] ${platform.name} cannot keep files from a server`);
  const downloads = new Downloads(platform, store, remote, scope);
  const own: Pick<PlatformApi, "loadSubpackage"> = {
    loadSubpackage(name, onProgress) {
      const names = remote.subpackages[name];
      return names ? downloads.load(names, onProgress) : platform.loadSubpackage(name, onProgress);
    },
  };
  const files = Object.entries(assets.files).map(([path, file]) => {
    const subpackage = assets.subpackages?.[path];
    const isRemote = subpackage !== undefined && Object.hasOwn(remote.subpackages, subpackage);
    return [path, isRemote ? store.path(file) : file];
  });
  return [
    Object.assign(Object.create(platform) as P, own),
    { ...assets, files: Object.fromEntries(files) as PublishedAssets["files"] },
  ];
}
