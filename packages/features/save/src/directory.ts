import { PlatformError, type PlatformLifecycle, type PlatformStorage } from "@takten/platform";
import { Deferred, Effect, Exit, Semaphore } from "effect";

import { saveError, type SaveError } from "./errors";
import { isObject } from "./json";
import { seal, unseal } from "./text";

/** The part of the platform saves need. Pass the platform itself. */
export interface SaveHost {
  readonly storage: PlatformStorage;
  /** Without it nothing is stored when the game goes to the background. */
  readonly lifecycle?: Pick<PlatformLifecycle, "onHide">;
  /**
   * Runs `task` while nobody else who uses this storage holds the lock.
   * Default: the Web Locks API, where it exists. Pass `"none"` for isolated synchronous in-memory sandboxes.
   */
  readonly lock?: "none" | (<T>(name: string, task: () => Promise<T>) => Promise<T>);
}

/** What a slot list shows of a save without loading it. Together at most 16 KB, as all lists of a profile are one text. */
export interface SaveDetails {
  /** E.g. the name of the level. */
  readonly label?: string;
  /** Milliseconds played, counted by the game. */
  readonly playTime?: number;
  /** Progress in a few values, e.g. `{ level: 3, hero: "ann" }`. */
  readonly summary?: Readonly<Record<string, string | number | boolean>>;
  /** A small picture as a `data:` URL. The history does not list it. */
  readonly thumbnail?: string;
}

export interface SaveMeta extends SaveDetails {
  /** Identifies this state of the slot. Grows with every write to the profile. */
  readonly rev: number;
  /** When it was written, from the store's `now` or `Clock`. */
  readonly time: number;
  readonly label: string;
  /** Version of the kind it was written with. */
  readonly version: number;
}

/** One stored version of a slot. */
export interface Entry extends SaveMeta {
  /** Number of the payload that holds it. */
  readonly at: number;
  readonly chunks: number;
  /** Bytes in storage, as UTF-8. */
  readonly size: number;
  /** Hash of the payload's content: the number may have been used again since. */
  readonly hash: number;
  /** Rebuild found occupied storage whose payload could not be read. */
  readonly unreadable?: true;
}

export interface SlotRecord {
  /** Payload numbers below this one were used; a write cut off by a crash may have left the number itself. */
  readonly top: number;
  /** Payload numbers reserved during salvage until the slot is deleted. */
  readonly salvageFloor?: number;
  readonly current?: Entry;
  /** Newest first. */
  readonly history: readonly Entry[];
  /** Originals of repaired saves, newest first. */
  readonly damaged: readonly Entry[];
  /**
   * Names the last write that did not go on from the save before: a repair of damage, an older version, an import, a
   * copy, a save replaced or deleted unseen. How it differs from the last synced save is not what the player did since.
   * Only compared: usually a revision, after a rebuild a random number.
   */
  readonly rewound?: number;
  /**
   * Names the last time the player began anew: the revision at which the slot was deleted or all of it was replaced. What
   * comes after is another game and is not merged with the one before. Only compared.
   */
  readonly begun?: number;
}

/** Everything stored for one profile, by `<kind>/<slot>`. */
export type Directory = Readonly<Record<string, SlotRecord>>;

/** Changes only when this layout does. */
const FORMAT = 1;

interface Copy<T> {
  readonly key: string;
  readonly generation: number;
  readonly content: T;
  /** Undefined only for the synthetic empty record. */
  readonly mirrored?: boolean;
  readonly text?: string;
}

export type Copies<T> = { readonly newest: Copy<T> } & (
  | { readonly sibling: "intact"; readonly older: Copy<T> }
  | { readonly sibling: "missing" | "corrupt"; readonly older?: undefined }
);

type Publication<T> =
  | { readonly status: "mirrored"; readonly copies: Copies<T> }
  | { readonly status: "degraded"; readonly error: PlatformError };

interface PreparedRecord<T> {
  readonly generation: number;
  readonly content: T;
  readonly text: string;
}

/** Size checks and publication must use the same bytes, including the generation and checksum. */
export function prepareRecord<T>(generation: number, content: T): PreparedRecord<T> {
  const { text } = seal(JSON.stringify({ format: FORMAT, generation, content, mirrored: true }));
  return { generation, content, text };
}

/**
 * A small value mirrored under two keys. The first write commits the new generation while the current copy is
 * intact. The second write restores redundancy while the new copy is intact.
 */
export class DualRecord<T> {
  private readonly keys: readonly [string, string];

  constructor(
    private readonly storage: SaveHost["storage"],
    key: string,
    private readonly where: string,
    private readonly empty: T,
  ) {
    this.keys = [`${key}/0`, `${key}/1`];
  }

  read(previous?: Copies<T>): Effect.Effect<Copies<T>, SaveError | PlatformError> {
    const keys = this.keys;
    const storage = this.storage;
    const where = this.where;
    const empty = this.empty;
    return Effect.gen(function* () {
      const [, second] = keys;
      const copies: Copy<T>[] = [];
      let secondPresent = false;
      let corrupt = false;
      for (const key of keys) {
        const text = yield* storage.get(key);
        if (text === null) continue;
        if (key === second) secondPresent = true;
        // Reuse the verified value for identical mirrors and checks during a write.
        const known = previous?.newest.text === text ? previous.newest : copies[0];
        if (known?.text === text) {
          copies.push({ ...known, key });
          continue;
        }
        const sealed = unseal(text);
        if (!sealed?.intact || !isObject(sealed.body)) {
          corrupt = true;
          continue;
        }
        const { format, generation, content, mirrored } = sealed.body;
        if (format !== FORMAT) {
          return yield* saveError("NEWER", where, `storage layout ${String(format)} is not known`);
        }
        copies.push({
          key,
          text,
          generation: generation as number,
          content: content as T,
          mirrored: mirrored === true,
        });
      }
      const [a, b] = copies;
      if (a && b) {
        return b.generation > a.generation
          ? { newest: b, older: a, sibling: "intact" }
          : { newest: a, older: b, sibling: "intact" };
      }
      if (a) return { newest: a, sibling: corrupt ? "corrupt" : "missing" };
      // Initialization writes /0 first. A lone torn /0 is indistinguishable from an interrupted first write.
      if (secondPresent)
        return yield* saveError("CORRUPT", where, "neither record copy is readable");
      return {
        newest: { key: second, generation: 0, content: empty },
        sibling: corrupt ? "corrupt" : "missing",
      };
    });
  }

  /** After the first set succeeds, the commit is durable even if the mirror set fails. */
  write(after: Copies<T>, content: T): Effect.Effect<Publication<T>, PlatformError> {
    const { key, generation } = after.newest;
    return this.replace(content, generation + 1, key);
  }

  /** Replaces both copies, whatever state they are in. */
  replace(
    content: T,
    generation: number,
    live = this.keys[1],
    onPublished?: () => void,
  ): Effect.Effect<Publication<T>, PlatformError> {
    return this.publish(prepareRecord(generation, content), live, onPublished);
  }

  publish(
    { content, generation, text }: PreparedRecord<T>,
    live: string,
    onPublished?: () => void,
  ): Effect.Effect<Publication<T>, PlatformError> {
    const [first, second] = this.keys;
    const other = live === first ? second : first;
    const { storage } = this;
    return Effect.uninterruptible(
      Effect.gen(function* () {
        yield* storage.set(other, text);
        onPublished?.();
        const mirror = yield* Effect.result(
          storage.set(live, text).pipe(
            Effect.mapError(
              (cause) =>
                new PlatformError({
                  detail: `${live}: committed generation ${generation} but could not mirror it: ${cause.message}`,
                  reason: "io",
                  cause,
                }),
            ),
          ),
        );
        if (mirror._tag === "Failure")
          return { status: "degraded", error: mirror.failure } as const;
        const committed = { generation, content, text, mirrored: true };
        return {
          status: "mirrored",
          copies: {
            newest: { ...committed, key: first },
            older: { ...committed, key: second },
            sibling: "intact",
          },
        } as const;
      }),
    );
  }

  /** Restores the other key without changing the live key or generation. */
  heal({ newest }: Copies<T>): Effect.Effect<void, PlatformError> {
    const [first, second] = this.keys;
    const { text } = prepareRecord(newest.generation, newest.content);
    return Effect.uninterruptible(this.storage.set(newest.key === first ? second : first, text));
  }

  /**
   * For content that is gone already: removes the older/other key first when `after` is given so no partial I/O
   * failure can ever expose an older generation.
   */
  remove(after?: Copies<T>): Effect.Effect<void, PlatformError> {
    const [first, second] = this.keys;
    const keys = after
      ? after.newest.generation === 0
        ? [second, first]
        : [after.newest.key === first ? second : first, after.newest.key]
      : [second, first];
    const storage = this.storage;
    return Effect.uninterruptible(
      Effect.forEach(keys, (key) => storage.remove(key), { discard: true }),
    );
  }
}

const semaphores = new WeakMap<object, Semaphore.Semaphore>();

function semaphoreOf(storage: object): Semaphore.Semaphore {
  let sem = semaphores.get(storage);
  if (!sem) {
    sem = Semaphore.makeUnsafe(1);
    semaphores.set(storage, sem);
  }
  return sem;
}

type CrossTabAcquire = (
  signal: AbortSignal,
  onGranted: (release: () => void) => void,
  onError: (error: unknown) => void,
) => Promise<void>;

/**
 * Holds a Promise-based cross-tab lock across an Effect using `Deferred` + `uninterruptibleMask`, with zero
 * `Effect.run*`. Waiting for the lock is interruptible: native Web Locks abort via `signal`, and custom non-cancellable
 * locks immediately release if granted after cancellation.
 */
function withCrossTabLock<A, E, R>(
  acquire: CrossTabAcquire,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const acquired = yield* Deferred.make<void>();
      const controller = new AbortController();
      let cancelled = false;
      let releaseLock: (() => void) | undefined;

      const settled = acquire(
        controller.signal,
        (release) => {
          if (cancelled) {
            release();
            return;
          }
          releaseLock = release;
          Deferred.doneUnsafe(acquired, Exit.void);
        },
        (error) => {
          if (!cancelled) Deferred.doneUnsafe(acquired, Exit.die(error));
        },
      );

      const waitExit = yield* Effect.exit(restore(Deferred.await(acquired)));
      if (Exit.isFailure(waitExit)) {
        cancelled = true;
        controller.abort();
        if (releaseLock) {
          releaseLock();
          yield* Effect.promise(() => settled.catch(() => undefined));
        }
        return yield* Effect.failCause(waitExit.cause);
      }

      return yield* restore(effect).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            releaseLock?.();
            await settled.catch(() => undefined);
          }),
        ),
      );
    }),
  );
}

/** One at a time per storage (via `Semaphore(1)`), also across stores, and across tabs where the host can lock. */
export function exclusively<A, E, R>(
  host: Pick<SaveHost, "storage" | "lock">,
  task: Effect.Effect<A, E, R>,
  lockName = "engine-save",
): Effect.Effect<A, E, R> {
  return withStorageLock(host, () => task, lockName);
}

/** The storage semaphore covers a single handle. Only a granted host lock covers other handles. */
export function withStorageLock<A, E, R>(
  { storage, lock }: Pick<SaveHost, "storage" | "lock">,
  task: (locked: boolean) => Effect.Effect<A, E, R>,
  lockName = "engine-save",
): Effect.Effect<A, E, R> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  const acquire: CrossTabAcquire | undefined =
    lock === "none"
      ? undefined
      : lock
        ? (_signal, onGranted, onError) => {
            try {
              return lock(
                lockName,
                () =>
                  new Promise<void>((resolve) => {
                    onGranted(resolve);
                  }),
              ).catch(onError);
            } catch (error) {
              onError(error);
              return Promise.resolve();
            }
          }
        : locks
          ? (signal, onGranted, onError) => {
              try {
                return locks
                  .request(
                    lockName,
                    { signal },
                    () =>
                      new Promise<void>((resolve) => {
                        onGranted(resolve);
                      }),
                  )
                  .catch(onError);
              } catch (error) {
                onError(error);
                return Promise.resolve();
              }
            }
          : undefined;
  const guarded = acquire ? withCrossTabLock(acquire, task(true)) : task(false);
  return semaphoreOf(storage).withPermits(1)(guarded);
}
