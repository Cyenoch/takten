import { Cause, Effect, Queue, Result, Schema, Stream, type Scope } from "effect";

import {
  mergeFileChanges,
  watchFolder,
  type ChangedPaths,
  type FileChange,
  type WatchOptions,
} from "./watch";

/** Raised when a folder watcher fails to start (for example, when the directory does not exist). */
export class WatchStreamError extends Schema.TaggedError<WatchStreamError>()("WatchStreamError", {
  dir: Schema.String,
  cause: Schema.Defect(),
  message: Schema.String,
}) {}

/** One coalesced batch of filesystem changes reported by `watchFolderStream`. */
export interface WatchBatch {
  /** Relative paths with forward slashes (`""` when the OS did not name a specific file). */
  readonly paths: ChangedPaths;
  /** Per-file change kinds (`created` / `changed` / `deleted`), sorted by path. */
  readonly changes: readonly FileChange[];
}

/**
 * Per-subscriber coalescing subscription over filesystem change batches.
 * Pending batches merge by path while the consumer is busy, bounding memory without dropping paths.
 */
export interface WatchSubscription {
  /** Suspends until the next coalesced `WatchBatch` arrives, or completes with `Cause.Done` when closed. */
  readonly take: Effect.Effect<WatchBatch, Cause.Done>;
  /** Stream view of coalesced `WatchBatch` values until the subscription ends. */
  readonly stream: Stream.Stream<WatchBatch>;
}

/** Producer/consumer handle for a single-slot coalescing watch queue. */
export interface CoalescingWatchQueue {
  readonly offer: (paths: ChangedPaths, changes: readonly FileChange[]) => void;
  readonly end: () => Effect.Effect<void>;
  readonly subscription: WatchSubscription;
}

interface PendingBatch {
  readonly paths: Set<string>;
  changes: FileChange[];
}

/**
 * Creates a 1-slot coalescing queue for filesystem change batches.
 * Reused by `watchFolderStream` and `ProjectServiceKey` so slow subscribers coalesce intermediate
 * batches via `mergeFileChanges` instead of accumulating unbounded queues or dropping paths.
 */
export const makeCoalescingWatchQueue = (): Effect.Effect<CoalescingWatchQueue> =>
  Effect.gen(function* () {
    let pending: PendingBatch | null = null;
    let ended = false;
    const signal = yield* Queue.bounded<void, Cause.Done>(1);

    const drainPending = (): WatchBatch | null => {
      const batch = pending;
      if (batch === null) return null;
      pending = null;
      return { paths: batch.paths, changes: batch.changes };
    };

    const offer = (paths: ChangedPaths, changes: readonly FileChange[]): void => {
      if (ended) return;
      if (pending === null) {
        pending = { paths: new Set(paths), changes: [...changes] };
      } else {
        for (const path of paths) pending.paths.add(path);
        pending.changes = mergeFileChanges(pending.changes, changes);
      }
      Queue.offerUnsafe(signal, undefined);
    };

    const end = (): Effect.Effect<void> =>
      Effect.sync(() => {
        ended = true;
        pending = null;
        Queue.endUnsafe(signal);
      }).pipe(Effect.andThen(Queue.shutdown(signal)), Effect.asVoid);

    const take: Effect.Effect<WatchBatch, Cause.Done> = Effect.gen(function* () {
      while (true) {
        yield* Queue.take(signal);
        const batch = drainPending();
        if (batch !== null) return batch;
      }
    });

    const stream: Stream.Stream<WatchBatch> = Stream.fromQueue(signal).pipe(
      Stream.filterMap(() => {
        const batch = drainPending();
        return batch === null ? Result.failVoid : Result.succeed(batch);
      }),
    );

    return {
      offer,
      end,
      subscription: { take, stream },
    };
  });

/**
 * Acquires a `watchFolder` instance immediately in the caller's `Scope` and returns a `Stream` of
 * coalesced `WatchBatch` events. Useful when callers must guarantee the OS watcher is active before
 * proceeding (before forking stream consumption).
 */
export function acquireWatchFolder(
  dir: string,
  options?: WatchOptions,
): Effect.Effect<Stream.Stream<WatchBatch>, WatchStreamError, Scope.Scope> {
  return Effect.gen(function* () {
    const queue = yield* makeCoalescingWatchQueue();

    yield* Effect.acquireRelease(
      Effect.try({
        try: () => watchFolder(dir, queue.offer, options),
        catch: (cause) =>
          new WatchStreamError({
            dir,
            cause,
            message: `[watch] failed to watch "${dir}": ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      }),
      (stop) =>
        Effect.sync(() => {
          stop();
        }).pipe(Effect.andThen(queue.end())),
    );

    return queue.subscription.stream;
  });
}

/**
 * Wraps `watchFolder` as a scoped, interruptible Effect `Stream` with coalescing backpressure.
 *
 * When downstream consumes slower than filesystem events arrive, intermediate batches are coalesced
 * via `mergeFileChanges` behind a 1-slot wakeup queue so memory stays bounded without dropping paths.
 * Closing the stream or interrupting the consumer stops the underlying OS watcher immediately.
 */
export function watchFolderStream(
  dir: string,
  options?: WatchOptions,
): Stream.Stream<WatchBatch, WatchStreamError> {
  return Stream.unwrap(acquireWatchFolder(dir, options));
}
