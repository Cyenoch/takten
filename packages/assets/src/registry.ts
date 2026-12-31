import { logger } from "@takten/log";
import { hashString } from "@takten/math";
import { downloadErrorIn, retryDownload, type RetrySignals } from "@takten/platform";
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  FiberSet,
  Option,
  Scheduler,
  Schema,
  Scope,
} from "effect";

import { parseTexturePath, type RegionPath } from "./texturePath";

const log = logger("assets");

/** 0 means "no asset"; it is the default of every handle field. */
export const NO_ASSET = 0;

/**
 * Asset kind to the union of its paths. Empty here: the tools generate an augmentation for each project, which
 * makes a wrong path a type error. Kinds without an entry accept any string.
 */
// oxlint-disable-next-line typescript/no-empty-interface
export interface AssetPathMap {}

export type AssetPath<K extends string> = K extends keyof AssetPathMap
  ? K extends "texture"
    ? AssetPathMap[K] | RegionPath<AssetPathMap[K] & string>
    : AssetPathMap[K]
  : string;

export type AssetStatus =
  /** Also while it is tried again; see `failures`. */
  | { readonly state: "pending" }
  | { readonly state: "loaded" }
  /** Freed while nothing used it. Loads again as soon as something asks for it. */
  | { readonly state: "released" }
  | { readonly state: "failed"; readonly error: AssetLoadError };

export interface MissingAsset {
  readonly path: string;
  /** "it is still loading", or the error. */
  readonly reason: string;
}

/** A refused transfer can be reconsidered when its owner actually has room. */
export class AssetCapacityError extends Error {
  constructor(
    message: string,
    readonly canAdmit: () => boolean,
  ) {
    super(message);
  }
}

/** The App lacks the plugin for these files. Waiting for them would never end. */
export class NoLoaderError extends Schema.TaggedError<NoLoaderError>()("NoLoaderError", {
  files: Schema.Array(Schema.Struct({ kind: Schema.String, path: Schema.String })),
}) {
  override get message(): string {
    const each = this.files.map(
      ({ kind, path }) => `"${path}" cannot load: no backend loads assets of kind "${kind}"`,
    );
    return `[assets] ${each.join("\n")}`;
  }
}

export interface FailedAssetItem {
  readonly handle: number;
  readonly kind: string;
  readonly path: string;
  readonly reason: string;
  readonly cause?: unknown;
}

/** One or more assets failed to load after any applicable retries. */
export class AssetLoadError extends Schema.TaggedError<AssetLoadError>()("AssetLoadError", {
  kind: Schema.String,
  path: Schema.String,
  scene: Schema.optional(Schema.String),
  failures: Schema.Array(
    Schema.Struct({
      handle: Schema.Number,
      kind: Schema.String,
      path: Schema.String,
      reason: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }),
  ),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const detail = this.failures
      .map(({ kind, path, reason }) => `[assets] ${kind} "${path}" failed to load: ${reason}`)
      .join("\n");
    return this.scene ? `[scene] ${this.scene} cannot be prepared: ${detail}` : detail;
  }
}

const singleAssetError = (
  entry: { readonly handle: number; readonly kind: string; readonly path: string },
  cause: unknown,
): AssetLoadError => {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new AssetLoadError({
    kind: entry.kind,
    path: entry.path,
    failures: [
      {
        handle: entry.handle,
        kind: entry.kind,
        path: entry.path,
        reason,
        ...(cause !== undefined && { cause }),
      },
    ],
    ...(cause !== undefined && { cause }),
  });
};

const combineAssetErrors = (errors: readonly AssetLoadError[]): AssetLoadError => {
  if (errors.length === 1) return errors[0]!;
  const failures = errors.flatMap((e) => e.failures);
  const first = failures[0]!;
  return new AssetLoadError({
    kind: first.kind,
    path: first.path,
    failures,
    ...(first.cause !== undefined && { cause: first.cause }),
  });
};

/** A file that should be there and is not. */
export interface LoadFailure {
  readonly handle: number;
  readonly kind: string;
  readonly path: string;
  /** Of the last attempt. */
  readonly error: AssetLoadError;
  /** When the first attempt failed, as `Clock.currentTimeMillis`. */
  readonly since: number;
  /**
   * "retrying": another attempt runs or follows by itself. "stopped": a minute of attempts was in vain, and `retry` starts
   * another one. "broken": waiting does not help, e.g. the server has no such file, or it cannot be read.
   */
  readonly state: "retrying" | "stopped" | "broken";
}

/** A loader reads the strongest current reader when a transfer slot opens. */
export interface AssetDemand {
  readonly priority: "required" | "preparation" | "detail" | "speculative";
  readonly excess?: number;
}

const required: AssetDemand = { priority: "required" };
const speculative: AssetDemand = { priority: "speculative" };
const priority = { required: 0, preparation: 1, detail: 2, speculative: 3 };

export function compareAssetDemand(a: AssetDemand, b: AssetDemand) {
  const order = priority[a.priority] - priority[b.priority];
  // Unbounded projections both report Infinity and must tie for path ordering.
  if (order || a.excess === b.excess) return order;
  return (b.excess ?? 0) - (a.excess ?? 0);
}

/** How a backend turns a path into something it can use. `T` never leaves the backend. */
export interface AssetLoader<T, E = unknown, K extends string = string> {
  /**
   * A file that names others asks for them within `needs`, e.g. `needs(() => parse(text))`: `whenLoaded(handles)` then
   * waits for them as well. Only what is asked for before `needs` returns counts, so nothing is awaited in it.
   */
  load(
    path: string,
    needs: <R>(ask: () => R) => R,
    demand?: () => AssetDemand,
  ): Effect.Effect<T, E>;
  /** The value left the current revision. A pinned reader can delay unload. */
  retire?(value: T): void;
  unload(value: T): void;
  /**
   * Having this method means that values may be freed while the game runs. Only for what is seen or heard: the
   * simulation cannot wait for a file that has to be loaded again.
   *
   * A value counts as used in every frame in which `LoaderBinding.get` was called for it, so whoever keeps one longer
   * calls `get` each frame. This tells about use beyond that, e.g. by a sound that still plays.
   */
  inUse?(value: T): boolean;
  /**
   * Whether steps also read such files when another file names them, like the tile sets of a tile map and unlike its
   * pictures; see `missingInSteps`. Default: no. For a file that a component names, the hint of the field decides.
   */
  readonly readInSteps?: boolean;
  /**
   * Having this method means that `AssetRegistry.reload` works: whoever keeps a value asks for it again in every frame,
   * and the files need no others. Called when the file changed, so that later loads do not get what is shared for the
   * old one.
   */
  fileChanged?(file: string): void;
  /** Interrupt superseded or released reloads when the loader owns cleanup of partial results.
   * Otherwise let them finish and unload any stale value. */
  readonly interruptibleReload?: boolean;
  /** Capture the active device before I/O and stage its candidate privately. */
  stageReplacement?(previous: T): {
    current(): boolean;
    prepare(value: T, current: () => boolean): Promise<void>;
  };
  /** At the frame boundary, before publishing a reload. Throw to retain the current value. */
  validateReplacement?(handle: number, value: T, related?: AssetReplacement<K>["related"]): void;
  /** What values have in common and can only be freed together: the image of several regions. Default: nothing. */
  shared?(value: T): unknown;
  /** Optional resident byte estimate for soft memory ceilings such as Editor Play scene asset pinning. */
  byteSize?(value: T): number;
}

export interface LoaderBinding<T> {
  /** The loaded value, or undefined while it loads or after a failure. Counts as use and loads a released one again. */
  get(handle: number): T | undefined;
  /** Counts as use of the complete dependency set. Returns the value once the whole set is ready. */
  getReady(handle: number): T | undefined;
  /**
   * Puts what `make` returns in the place of the asset at this path, loaded or not, with what `make` asks for as what it
   * needs, plus any explicit dependencies resolved before the call. For content that does not come from `load`: written in code, or not saved yet in an editor. It is there at
   * once, so not during a step if steps read it, and the old value is unloaded at once, so not for what a frame may
   * still draw. A load that still runs no longer counts. If `make` throws, nothing changes.
   */
  replace(path: string, make: () => T, dependencies?: Iterable<number>): number;
  /** Unloads every value, including ones still on their way, and detaches the loader. */
  release(): void;
}

export interface AssetGroup {
  readonly id: string;
  readonly revision: string;
  readonly priority?: "preparation" | "speculative";
  readonly roots: readonly { readonly asset: string; readonly path: string }[];
}

export class PreparationFailure extends Schema.TaggedError<PreparationFailure>()(
  "PreparationFailure",
  {
    subject: Schema.String,
    reason: Schema.Literals(["capacity", "blocked", "capability", "invalidated", "execution"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.subject + ": " + this.detail;
  }
}

export type PreparationState<A> =
  | { readonly kind: "ready"; readonly evidence: A }
  | { readonly kind: "invalidated"; readonly reason: string };
export interface Prepared<A> {
  inspect(): PreparationState<A>;
}
export type Preparation<A> = Effect.Effect<
  Prepared<A>,
  AssetLoadError | NoLoaderError | PreparationFailure,
  Scope.Scope
>;

/** Close a partially acquired set immediately on failure or interruption. */
export function prepareScoped<A>(subject: string, acquire: Preparation<A>): Preparation<A> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const task = yield* restore(acquire).pipe(Scope.provide(scope), Effect.forkIn(scope));
      return yield* restore(Fiber.join(task)).pipe(
        Effect.flatMap((lease) => {
          const state = lease.inspect();
          return state.kind === "ready"
            ? Effect.succeed(lease)
            : Effect.fail(
                new PreparationFailure({ subject, reason: "invalidated", detail: state.reason }),
              );
        }),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      );
    }),
  );
}

/** Invalidation is terminal even if a later generation has identical inputs. */
export function prepared<A>(evidence: A, invalidated: () => string | undefined): Prepared<A> {
  let reason: string | undefined;
  return {
    inspect() {
      reason ??= invalidated();
      return reason === undefined ? { kind: "ready", evidence } : { kind: "invalidated", reason };
    },
  };
}

/**
 * Handles depend only on the kind and the name, never on the order of registration or on load timing,
 * so they are safe in components, state hashes and snapshots.
 * Simulation code must not branch on `status`: loading finishes at a different step on every machine.
 */
export interface AssetsApi {
  /** Handle of an image, or of a region of it (see `regionPath`). Starts loading on first use. */
  texture(path: AssetPath<"texture">): number;
  /** Handle of any other kind of file, e.g. `asset("sound", "jump.mp3")`. */
  asset<K extends string>(kind: K, path: AssetPath<K>): number;
  /** Handle of a path that comes from data (a document, markup, another file), so no type can check it. */
  byPath(kind: string, path: string, deferred?: boolean): number;
  /** Reserve a stable handle without starting I/O. */
  declare(kind: string, path: string): number;
  /** Hold one source generation, including transitive files, for the caller's scope. */
  prefetch(group: AssetGroup): Preparation<readonly number[]>;
  /** Names a list of texture paths, e.g. the frames of a walk cycle. Redefining it differently throws. */
  defineSequence(name: string, texturePaths: readonly AssetPath<"texture">[]): number;
  /** Whether a sequence with that name has been defined. */
  hasSequence(name: string): boolean;
  /** Handle of a defined sequence; throws if there is none with that name. */
  sequence(name: string): number;
  /** Texture handles of a sequence, or undefined if `handle` is not a sequence. */
  frames(handle: number): readonly number[] | undefined;
  /** The path or sequence name behind a handle. */
  nameOf(handle: number): string;
  status(handle: number): AssetStatus;
  /**
   * Keeps these assets and their current dependencies resident, including across replacements.
   * Restarts released files. Call the returned function to release this hold, e.g. on scene exit.
   */
  retain(handles: Iterable<number>, demand?: AssetDemand): () => void;
  /**
   * Frees these assets and what they need, e.g. of a scene that was left, after a whole frame in which nothing used them;
   * those that were used in it stay. So does `keep`, e.g. the next scene, with what it needs, used or not. If some of
   * `keep` still load, it waits for that. Handles stay valid, and a freed asset loads again when something asks for it, so
   * the World and its hash do not change. Only for kinds whose loader allows it; the others stay.
   */
  release(handles: Iterable<number>, keep?: Iterable<number>): void;
  /** Frees every asset that nothing used for `seconds`, default 1. Time in which no frames run does not count. */
  releaseUnused(seconds?: number): void;
  /**
   * What is missing because of an error, e.g. to show "no connection". Files that the network or the server fails to
   * deliver are tried again for a minute with growing pauses, and as soon as the player is back or online.
   * Everything else fails at once. `whenLoaded` fails with `AssetLoadError`.
   */
  failures(): readonly LoadFailure[];
  /** Loads a failed asset again, or now if an attempt is due later. Otherwise does nothing. */
  retry(handle: number): void;
  /**
   * Succeeds when nothing is pending; fails with `AssetLoadError` once nothing is tried again by itself,
   * and at once with `NoLoaderError` for a kind that nothing loads. With `handles`, only for these and what
   * they need, e.g. the images of a tile map, and it loads again what was released of them or had failed before.
   */
  whenLoaded(handles?: Iterable<number>): Effect.Effect<void, NoLoaderError | AssetLoadError>;
  /**
   * Which of these assets have not loaded, and of what they need, which of the kinds that steps read. What a file needs
   * is only known once it has loaded. Loads nothing and does not count as use. Only for throwing an error: a step must
   * not decide anything else by it.
   */
  missingInSteps(handles: Iterable<number>): readonly MissingAsset[];
  /** Total estimated resident bytes across all currently loaded assets (deduplicated by `loader.shared`). */
  retainedBytes(): number;
  /** Called by the backend that uses this kind of asset. A kind has one loader at a time. */
  setLoader<T, E = unknown, K extends string = string>(
    kind: K,
    loader: AssetLoader<T, E, K>,
  ): LoaderBinding<T>;
}

/** Loaders declare the related data they can validate by asset kind. */
// oxlint-disable-next-line typescript/no-empty-interface
export interface AssetReplacementMap {}

/** A tool may stage related data with a replacement. Commit runs after loader
 * validation, in the same frame as the swap. Throwing keeps the old asset. */
export interface AssetReplacement<K extends string = string> {
  readonly related?: K extends keyof AssetReplacementMap ? AssetReplacementMap[K] : unknown;
  ready(): void;
  commit(): boolean;
  failed(error: Error): void;
  /** A veto, release or newer request discarded the candidate. A thrown error
   * fails a waiting first read unless another request has taken ownership. */
  cancelled?(): void;
}

/** Each loader validates only the related data registered for its own asset kind. */
export interface AssetGroupReplacement extends Omit<AssetReplacement, "related"> {
  readonly related?: Partial<AssetReplacementMap>;
}

/** What `createAssets` gives to whoever runs the frames: `assetsPlugin`. */
export interface AssetRegistry extends AssetsApi {
  /** From now on they tell when the next attempt is worth it. */
  setSignals(signals: RetrySignals): void;
  /** At the start of every frame. */
  advance(realSeconds: number): void;
  /**
   * Wait for a tool's publication before admitting ordinary reads to the loader.
   * A pending first read keeps its waiters and gives up its loader slot. A staged
   * replacement supplies its own bytes. The newest registration wins and its
   * cleanup only affects future reads.
   */
  deferLoad(handle: number, until: Effect.Effect<unknown, unknown>): () => void;
  /**
   * For tools: the file changed, so everything made of it loads again, all regions of an image too. The old value is used
   * until the new one is there, and stays if that fails. False if the loader cannot reload this file or there is
   * no active handle for the staged data. A staged first load keeps waiters pending until `advance`.
   */
  reload<K extends string>(kind: K, file: string, replacement?: AssetReplacement<K>): boolean;
  /** Replace an installed group at one frame boundary. All roots and texture regions must be current. */
  reloadGroup(group: AssetGroup, replacement?: AssetGroupReplacement): boolean;
}

interface AssetReader {
  readonly demand: AssetDemand;
  readonly dependencies: Set<AssetEntry>;
}

interface AssetEntry {
  readonly handle: number;
  readonly kind: string;
  readonly path: string;
  status: AssetStatus;
  /** Waiters follow this handle across superseded loads until publication, failure or release. */
  settled: Deferred.Deferred<void> | undefined;
  deferral?: { readonly until: Effect.Effect<unknown, unknown> };
  /** Wakes a paused retry immediately when `retry(handle)` is called. */
  wakePause: (() => void) | undefined;
  /** Of the loader; only while loaded. */
  value: unknown;
  /** Counts loads. Only the latest one counts. */
  load: number;
  revision: number;
  speculative: boolean;
  readers?: Set<AssetReader>;
  replacement: ReplacementBatch | undefined;
  failure: LoadFailure | undefined;
  /** Handles it asked for while it loaded. */
  needs: ReadonlySet<number>;
  /** Dependencies discovered by the current load, before publication. */
  loadingNeeds: ReadonlySet<number> | undefined;
  usedFrame: number;
  /** Seconds. */
  usedAt: number;
}

interface SequenceEntry {
  readonly name: string;
  readonly frames: readonly number[];
}

const PENDING: AssetStatus = { state: "pending" };
const LOADED: AssetStatus = { state: "loaded" };
const RELEASED: AssetStatus = { state: "released" };

/** Unambiguous for any kind, path or name, so two assets only share a handle if their keys truly collide. */
const assetKey = (kind: string, path: string): string => JSON.stringify(["asset", kind, path]);
const sequenceKey = (name: string): string => JSON.stringify(["sequence", name]);

/**
 * Static and sequence `u32` handles occupy `0x0000_0001..0x7fff_ffff` (bit 31 clear, never `NO_ASSET`),
 * disjoint from runtime `CanvasTexture` handles (`0x8000_0000..0xffff_ffff`). Scenes, tables, and build
 * manifests persist string paths; raw ECS `WorldSnapshot` saves embed `u32` component fields and enforce
 * format compatibility via `WORLD_SNAPSHOT_VERSION` (`>= 2`) in `@takten/save`.
 */
const hashKey = (key: string): number => hashString(key) & 0x7fff_ffff || 1;

interface Starter {
  readonly loader: AssetLoader<unknown>;
  start(entry: AssetEntry, resumeRead?: Effect.Effect<unknown, unknown>): void;
  /** Loads a new value next to the one in use. */
  replace(entry: AssetEntry, replacement: ReplacementBatch): void;
  release(): void;
}

/** A value that takes the place of the old one. */
interface Swap {
  readonly entry: AssetEntry;
  readonly current?: () => boolean;
  readonly value: unknown;
  readonly needs: ReadonlySet<number>;
  readonly loader: AssetLoader<unknown>;
}

interface ReplacementBatch {
  readonly group?: { name: string; related?: Readonly<Record<string, unknown>> };
  readonly entries: readonly AssetEntry[];
  readonly observer?: AssetReplacement;
  /** A staged first load owns this read even if the tool unregisters before the frame. */
  firstRead?: Effect.Effect<unknown, unknown>;
  readonly swaps: Swap[];
  readonly dependencies: Map<AssetEntry, { revision: number; load: number }>;
  /** A loader that must finish its I/O can still stop waiting for other files. */
  cancelled?: Deferred.Deferred<void>;
}

/** A call of `release`. */
interface Leaving {
  readonly handles: readonly number[];
  readonly keep: readonly number[];
  readonly since: number;
}

export const createAssets: Effect.Effect<AssetRegistry, never, Scope.Scope> = Effect.gen(
  function* () {
    yield* Effect.annotateLogsScoped({ category: "assets" });
    const starters = new Map<string, Starter>();
    const clock = yield* Clock.Clock;
    // Let load fibers settle their waiters before unloading the values they owned.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const { release } of [...starters.values()].reverse()) release();
      }),
    );
    let closed = false;
    const fiberMap = yield* FiberMap.make<number>();
    const runInMap = yield* FiberMap.runtime(fiberMap)<never>();
    const runSwap = yield* FiberSet.makeRuntime<never>();
    // Dispatch all starts from a single request turn together. Separate root
    // fibers otherwise each schedule their own host task before admission.
    const starts = (yield* Scheduler.Scheduler).makeDispatcher();
    const nextLoad = Effect.callback<void>((resume) =>
      starts.scheduleTask(() => resume(Effect.void), 0),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
      }),
    );

    const keys = new Map<number, string>();
    const entries = new Map<number, AssetEntry>();
    const sequences = new Map<number, SequenceEntry>();
    /** Those with a `failure`. */
    const failing = new Set<AssetEntry>();
    const holds = new Set<readonly number[]>();
    // Ordinary holds follow reloads. A prepared reader pins the exact installed value.
    const pins = new Map<AssetEntry, Map<number, { readers: number; retire?: () => void }>>();
    const retire = <T>(entry: AssetEntry, loader: AssetLoader<T>, prior: T) => {
      loader.retire?.(prior);
      const pin = pins.get(entry)?.get(entry.revision - 1);
      if (pin) pin.retire = () => loader.unload(prior);
      else loader.unload(prior);
    };
    let signals: RetrySignals | undefined;
    let leaving: Leaving[] = [];
    /** For the start of the next frame: in between, the last one may be drawn again with the old values. */
    const ready = new Set<ReplacementBatch>();
    /** Of the file that asks for others right now. */
    let asking: { needs: Set<number>; owner?: AssetEntry } | undefined;
    let frame = 0;
    let now = 0;

    const claim = (key: string): number => {
      const handle = hashKey(key);
      const taken = keys.get(handle);
      if (taken !== undefined && taken !== key) {
        throw new Error(`[assets] ${key} and ${taken} hash to the same handle; rename one`);
      }
      keys.set(handle, key);
      return handle;
    };

    const touch = (entry: AssetEntry) => {
      entry.usedFrame = frame;
      entry.usedAt = now;
    };

    const hasFailed = ({ status }: AssetEntry) => status.state === "failed";

    const fail = (
      entry: AssetEntry,
      error: AssetLoadError,
      state: LoadFailure["state"],
      atMs: number,
    ) => {
      const { handle, kind, path, failure } = entry;
      entry.failure = { handle, kind, path, error, since: failure?.since ?? atMs, state };
      failing.add(entry);
    };

    const settle = (
      entry: AssetEntry,
      result: Effect.Effect<void> = closed ? Effect.interrupt : Effect.void,
    ) => {
      const { settled } = entry;
      entry.settled = undefined;
      if (settled) Deferred.doneUnsafe(settled, result);
    };

    const discardRequest = (entry: AssetEntry) => {
      const needs = entry.loadingNeeds;
      entry.loadingNeeds = undefined;
      // Cancellation already visits the whole graph before dropping its edges.
      if (needs?.size && entry.status !== RELEASED) cancelUnused(needs);
    };

    /** Invalidate the load before interrupting it. Its successor owns any pending waiters. */
    const detach = (entry: AssetEntry, next?: ReplacementBatch) => {
      const { replacement } = entry;
      entry.replacement = next;
      entry.load++;
      discardRequest(entry);
      entry.wakePause = undefined;
      const running = FiberMap.getUnsafe(fiberMap, entry.handle);
      if (Option.isSome(running)) {
        running.value.interruptUnsafe();
      }
      return replacement;
    };

    const abandon = (entry: AssetEntry) => {
      const replacement = detach(entry);
      if (replacement) discardBatch(replacement, entry);
    };

    const notifyCancellation = (batch: ReplacementBatch) => {
      try {
        batch.observer?.cancelled?.();
        return undefined;
      } catch (cause) {
        // Notification runs after detaching the batch. A cleanup error must
        // neither strand its readers nor interrupt a successor's publication.
        const error = singleAssetError(batch.entries[0]!, cause);
        log.error("Replacement cancellation failed: {error}", { error });
        return error;
      }
    };

    const discardBatch = (batch: ReplacementBatch, initiating?: AssetEntry, failure?: Error) => {
      ready.delete(batch);
      for (const member of batch.entries) {
        if (member.replacement !== batch) continue;
        member.replacement = undefined;
        if (member !== initiating) abandon(member);
        else discardRequest(member);
      }
      if (batch.cancelled) Deferred.doneUnsafe(batch.cancelled, Effect.void);
      const { observer } = batch;
      try {
        if (!failure) return notifyCancellation(batch);
        const error = batch.group
          ? new Error(batch.group.name + ": " + failure.message, { cause: failure })
          : failure;
        observer?.failed(error);
        // One file can supply many regions. Report each retained path with
        // the original cause, even when only one region failed validation.
        if (!batch.group && batch.entries.length > 1) {
          for (const { path } of batch.entries) {
            log.error("Keeping {path} after a failed reload: {error}", { path, error });
          }
        } else log.error("{error}", { error });
        return undefined;
      } finally {
        for (const { value, loader } of batch.swaps) loader.unload(value);
        batch.swaps.length = 0;
      }
    };

    const failFirstRead = (entry: AssetEntry, error: AssetLoadError) => {
      fail(entry, error, "broken", clock.currentTimeMillisUnsafe());
      entry.status = { state: "failed", error };
      settle(entry);
    };

    const rejectBatch = (
      batch: ReplacementBatch,
      failed: AssetEntry | undefined,
      cause: unknown,
    ) => {
      const entry = failed ?? batch.entries[0]!;
      if (entry.replacement !== batch) return;
      // A group observer validates shared data, independent of the last file to finish.
      if (!failed && batch.group) {
        discardBatch(batch, entry, cause instanceof Error ? cause : new Error(String(cause)));
        return;
      }
      const error = singleAssetError(entry, cause);
      if (entry.status === PENDING) failFirstRead(entry, error);
      discardBatch(batch, entry, error);
    };

    const releaseEntry = (entry: AssetEntry) => {
      entry.status = RELEASED;
      entry.value = undefined;
      entry.failure = undefined;
      failing.delete(entry);
      abandon(entry);
      settle(entry);
    };

    const startAgain = (
      entry: AssetEntry,
      replacement?: ReplacementBatch,
      resumeRead?: Effect.Effect<unknown, unknown>,
    ) => {
      const previous = detach(entry, replacement);
      if (previous) {
        const { load } = entry;
        discardBatch(previous, entry);
        if (entry.load !== load) return;
      }
      if (entry.failure) {
        entry.failure = { ...entry.failure, state: "retrying" };
      }
      entry.status = PENDING;
      starters.get(entry.kind)?.start(entry, resumeRead);
    };

    const retry = (entry: AssetEntry, speculative = false) => {
      if (hasFailed(entry)) {
        entry.speculative = speculative;
        startAgain(entry);
      } else entry.wakePause?.();
    };

    /** Runs `ask` and adds the handles it asks for to `needs`. */
    const collect = <R>(needs: Set<number>, ask: () => R, owner?: AssetEntry): R => {
      const outer = asking;
      asking = { needs, owner };
      try {
        return ask();
      } finally {
        asking = outer;
      }
    };

    const demandOf = (entry: AssetEntry) => {
      if (!entry.speculative) return required;
      let best = speculative;
      if (entry.readers)
        for (const { demand } of entry.readers)
          if (compareAssetDemand(demand, best) < 0) best = demand;
      return best;
    };

    const request = <T, E>(
      loader: AssetLoader<T, E>,
      entry: AssetEntry,
      load: number,
    ): Effect.Effect<{ readonly value: T; readonly needs: Set<number> }, E> =>
      Effect.suspend(() => {
        const needs = new Set<number>();
        if (entry.load === load) entry.loadingNeeds = needs;
        return loader
          .load(
            entry.path,
            (ask) => collect(needs, ask, entry),
            () => demandOf(entry),
          )
          .pipe(Effect.map((value) => ({ value, needs })));
      }).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            if (entry.load === load) discardRequest(entry);
          }),
        ),
      );

    /** These assets and everything they need. */
    const closure = (
      handles: Iterable<number>,
      versions: "installed" | "current" | "all" = "installed",
    ): Set<AssetEntry> => {
      const found = new Set<AssetEntry>();
      const visit = (handle: number) => {
        const frames = sequences.get(handle)?.frames;
        if (frames) return frames.forEach(visit);
        const entry = entries.get(handle);
        if (!entry) throw new Error(`[assets] unknown handle ${handle}`);
        if (found.has(entry)) return;
        found.add(entry);
        // A readiness check follows the displayed value during reload. For a
        // first transfer it also uses every dependency discovered so far.
        if (versions === "current" && entry.status !== LOADED) {
          entry.loadingNeeds?.forEach(visit);
        } else {
          entry.needs.forEach(visit);
          if (versions === "all") entry.loadingNeeds?.forEach(visit);
        }
      };
      for (const handle of handles) visit(handle);
      return found;
    };

    /** A request can lose its last owner when a scope closes or a dependency edge disappears. */
    const cancelUnused = (handles: Iterable<number>) => {
      let retained: Set<AssetEntry> | undefined;
      for (const entry of closure(handles, "all")) {
        if (!entry.speculative || entry.status !== PENDING) continue;
        retained ??= closure([...holds].flat(), "all");
        if (!retained.has(entry)) releaseEntry(entry);
      }
    };

    // Adopt an in-flight request together with work that its loader already started.
    // Later calls to needs() inherit the same demand when they run.
    const adopt = (entry: AssetEntry) => {
      if (!entry.speculative) return;
      entry.speculative = false;
      if (entry.needs.size || entry.loadingNeeds?.size) {
        for (const dependency of closure([entry.handle], "current")) dependency.speculative = false;
      }
    };

    const use = (entry: AssetEntry, speculative = false) => {
      touch(entry);
      if (entry.status === RELEASED) {
        entry.speculative = speculative;
        entry.status = PENDING;
        starters.get(entry.kind)?.start(entry);
      } else if (!speculative) adopt(entry);
    };

    /** Assets that can only go together: regions of one image, and the frames of a sequence, which take turns. */
    const groupsOf = (kind: string, loader: AssetLoader<unknown>): Map<number, number[]> => {
      const groups = new Map<number, number[]>();
      const join = (handles: readonly number[]) => {
        const joined = [...new Set(handles.flatMap((h) => groups.get(h) ?? []))];
        for (const handle of joined) groups.set(handle, joined);
      };
      const byShared = new Map<unknown, number[]>();
      for (const [handle, entry] of entries) {
        if (entry.kind !== kind || (entry.status !== LOADED && entry.status !== PENDING)) continue;
        groups.set(handle, [handle]);
        if (entry.status !== LOADED) continue;
        const shared = loader.shared?.(entry.value);
        if (shared === undefined) continue;
        const members = byShared.get(shared);
        if (members) members.push(handle);
        else byShared.set(shared, [handle]);
      }
      for (const members of byShared.values()) join(members);
      if (kind === "texture") for (const { frames } of sequences.values()) join(frames);
      return groups;
    };

    /** Frees the groups in which `isUnused` holds for every asset, interrupting in-flight loads too. */
    const free = (
      isUnused: (entry: AssetEntry) => boolean,
      among: (entry: AssetEntry) => boolean = () => true,
    ) => {
      // Resolve at eviction time so loads and replacements change what each owner keeps.
      const retained = closure([...holds].flat(), "all");
      for (const [kind, { loader }] of starters) {
        const { inUse } = loader;
        if (!inUse) continue;
        for (const group of new Set(groupsOf(kind, loader).values())) {
          const members = group.map((handle) => entries.get(handle) as AssetEntry);
          if (!members.some(among)) continue;
          if (
            members.some(
              (e) =>
                retained.has(e) ||
                pins.get(e)?.has(e.revision) ||
                !isUnused(e) ||
                (e.status === LOADED && inUse.call(loader, e.value)),
            )
          ) {
            continue;
          }
          for (const entry of members) {
            const { status, value } = entry;
            releaseEntry(entry);
            if (status === LOADED) loader.unload(value);
          }
        }
      }
    };

    const addEntry = (handle: number, kind: string, path: string): AssetEntry => {
      const entry: AssetEntry = {
        handle,
        kind,
        path,
        status: PENDING,
        settled: undefined,
        wakePause: undefined,
        value: undefined,
        load: 0,
        revision: 0,
        speculative: false,
        replacement: undefined,
        failure: undefined,
        needs: new Set(),
        loadingNeeds: undefined,
        usedFrame: frame,
        usedAt: now,
      };
      entries.set(handle, entry);
      return entry;
    };

    /** A value and what it needs always come together. */
    const install = (
      entry: AssetEntry,
      value: unknown,
      needs: ReadonlySet<number>,
      detached?: number[],
    ) => {
      const previous = entry.needs;
      entry.revision++;
      entry.value = value;
      entry.needs = needs;
      entry.loadingNeeds = undefined;
      entry.status = LOADED;
      entry.failure = undefined;
      failing.delete(entry);
      if (previous.size) {
        if (detached) for (const handle of previous) detached.push(handle);
        else cancelUnused(previous);
      }
    };

    const declare = (kind: string, path: string): number => {
      if (kind === "texture") parseTexturePath(path);
      const handle = claim(assetKey(kind, path));
      if (!entries.has(handle)) addEntry(handle, kind, path).status = RELEASED;
      return handle;
    };
    const byPath = (kind: string, path: string, deferred = false): number => {
      const handle = declare(kind, path);
      if (deferred) return handle;
      asking?.needs.add(handle);
      const entry = entries.get(handle)!;
      const owner = asking?.owner;
      if (owner?.speculative && owner.readers?.size) {
        // A loader can discover a dependency after its callers acquired their
        // holds. Promote shared queued work and detach it with the same hold.
        for (const child of closure([handle], "all"))
          for (const reader of owner.readers) {
            reader.dependencies.add(child);
            (child.readers ??= new Set()).add(reader);
          }
      }
      use(entry, owner?.speculative);
      return handle;
    };

    const texture = (path: string): number => byPath("texture", path);

    const waitLoaded = Effect.fn("Assets.whenLoaded")(function* (
      handles: Iterable<number> | undefined,
      speculative: boolean,
    ) {
      const wanted = handles && [...handles];
      // Each failed or already-released asset is started once at the beginning of this wait;
      // if an asset is explicitly released mid-flight while waiting, do not restart it.
      const failedBefore = new Set([...entries.values()].filter(hasFailed));
      const releasedAtStart = new Set([...entries.values()].filter((e) => e.status === RELEASED));
      let firstPass = true;
      let all: AssetEntry[];
      for (;;) {
        all = [...(wanted ? closure(wanted) : entries.values())];
        if (wanted) {
          for (const entry of all) {
            if (entry.status === RELEASED) {
              // Wake assets that were already released before this call, or newly discovered released dependencies.
              if (firstPass || releasedAtStart.delete(entry)) {
                releasedAtStart.delete(entry);
                use(entry, speculative);
              }
            } else {
              touch(entry);
              if (failedBefore.delete(entry)) retry(entry, speculative);
            }
          }
        }
        firstPass = false;
        const pending = all.filter((e) => e.status.state === "pending");
        // An ordinary waiter adopts the transfer even if a speculative reader started it.
        if (!speculative) for (const entry of pending) adopt(entry);
        if (pending.length === 0) break;
        const orphans = pending.filter((e) => !e.settled && !starters.has(e.kind));
        if (orphans.length > 0) {
          return yield* new NoLoaderError({
            files: orphans.map(({ kind, path }) => ({ kind, path })),
          });
        }
        if (pending.some((e) => !e.settled)) {
          return yield* Effect.interrupt;
        }
        const active = pending.flatMap((e) => (e.settled ? [e.settled] : []));
        yield* Effect.forEach(active, (d) => Deferred.await(d), {
          concurrency: "unbounded",
          discard: true,
        });
      }
      const errors = all.flatMap((e) => (e.status.state === "failed" ? [e.status.error] : []));
      if (errors.length > 0) {
        return yield* combineAssetErrors(errors);
      }
    });

    const hold = (handles: Iterable<number>, demand: AssetDemand = required) => {
      const roots = [...handles];
      const dependencies = closure(roots, "all");
      holds.add(roots);
      const reader = demand.priority === "required" ? undefined : { demand, dependencies };
      for (const entry of dependencies) {
        if (reader) (entry.readers ??= new Set()).add(reader);
        use(entry, !!reader);
      }
      return () => {
        if (!holds.delete(roots)) return;
        if (reader) for (const entry of dependencies) entry.readers?.delete(reader);
        cancelUnused(roots);
        leaving.push({ handles: roots, keep: [], since: frame });
      };
    };
    const matching = (kind: string, file: string) =>
      [...entries.values()].filter(
        (entry) =>
          entry.kind === kind &&
          (kind === "texture" ? parseTexturePath(entry.path).url : entry.path) === file,
      );

    const replaceLoaded = (
      members: AssetEntry[],
      observer?: AssetReplacement,
      group?: ReplacementBatch["group"],
    ) => {
      const batch: ReplacementBatch = {
        entries: members,
        observer,
        group,
        swaps: [],
        dependencies: new Map(),
      };
      // A cancellation callback can request a newer group immediately. Install
      // every owner before notifying observers or starting synchronous loaders.
      const superseded = new Set<ReplacementBatch>();
      for (const entry of members) {
        const previous = detach(entry, batch);
        if (previous) superseded.add(previous);
        entry.speculative = false;
      }
      for (const previous of superseded) discardBatch(previous);
      for (const entry of members) {
        if (entry.replacement !== batch) return;
        try {
          starters.get(entry.kind)!.replace(entry, batch);
        } catch (cause) {
          rejectBatch(batch, entry, cause);
          return;
        }
      }
    };

    const publish = (batch: ReplacementBatch) => {
      const { entries: members, swaps, observer, dependencies } = batch;
      const first = members[0]!;
      let validating: AssetEntry | undefined;
      let accepted: boolean;
      try {
        for (const [entry, { revision, load }] of dependencies) {
          if (
            entry.revision !== revision ||
            entry.load !== load ||
            entry.status !== LOADED ||
            entry.replacement
          ) {
            discardBatch(batch, first);
            return;
          }
        }
        for (const { entry, value, loader, current } of swaps) {
          validating = entry;
          if (current && !current()) {
            discardBatch(batch, entry);
            return;
          }
          const related = batch.group ? batch.group.related?.[entry.kind] : observer?.related;
          loader.validateReplacement?.(entry.handle, value, related);
          if (entry.replacement !== batch) return;
        }
        validating = undefined;
        accepted = !observer || observer.commit();
      } catch (cause) {
        rejectBatch(batch, validating, cause);
        return;
      }
      if (first.replacement !== batch) return;
      if (!accepted) {
        const { load } = first;
        const error = discardBatch(batch, first);
        // Cancellation can synchronously reload, release or install a value.
        if (first.load !== load || first.status !== PENDING) return;
        if (error) failFirstRead(first, error);
        else if (batch.firstRead) startAgain(first, undefined, batch.firstRead);
        else releaseEntry(first);
        return;
      }
      // No user code or retirement may observe a partly installed batch.
      const prior = swaps.map(({ entry }) => ({ value: entry.value, status: entry.status }));
      const detached: number[] = [];
      for (const { entry, value, needs } of swaps) {
        entry.replacement = undefined;
        install(entry, value, needs, detached);
      }
      for (const [i, { entry, loader }] of swaps.entries()) {
        const { value, status } = prior[i]!;
        if (status === LOADED) retire(entry, loader, value);
        else {
          touch(entry);
          settle(entry);
        }
      }
      if (detached.length) cancelUnused(detached);
    };

    return {
      declare,
      prefetch(group) {
        return prepareScoped(
          group.id,
          Effect.gen(function* () {
            const handles = group.roots.map(({ asset, path }) => declare(asset, path));
            const scope = yield* Effect.scope;
            yield* Effect.acquireRelease(
              Effect.sync(() => hold(handles, { priority: group.priority ?? "speculative" })),
              (release) => Effect.sync(release),
            );
            const requested = [...closure(handles, "current")].map((entry) => ({
              entry,
              revision: entry.revision + Number(entry.status !== LOADED),
              load: entry.status === PENDING ? entry.load : undefined,
            }));
            yield* waitLoaded(handles, true).pipe(
              Effect.mapError((cause) => {
                if (cause._tag === "AssetLoadError" && cause.cause instanceof AssetCapacityError)
                  return new PreparationFailure({
                    subject: group.id,
                    reason: "capacity",
                    detail: cause.message,
                    cause,
                  });
                return cause;
              }),
            );
            for (const { entry, revision, load } of requested) {
              if (entry.revision !== revision || (load !== undefined && entry.load !== load))
                return yield* new PreparationFailure({
                  subject: group.id,
                  reason: "invalidated",
                  detail: entry.path + ": source replaced during loading",
                });
            }
            const versions = yield* Effect.acquireRelease(
              Effect.sync(() =>
                [...closure(handles)].map((entry) => {
                  const revision = entry.revision;
                  let byVersion = pins.get(entry);
                  if (!byVersion) pins.set(entry, (byVersion = new Map()));
                  const pin = byVersion.get(revision) ?? { readers: 0 };
                  pin.readers++;
                  byVersion.set(revision, pin);
                  return { entry, revision, pin };
                }),
              ),
              (versions) =>
                Effect.sync(() => {
                  for (const { entry, revision, pin } of versions) {
                    if (--pin.readers) continue;
                    const byVersion = pins.get(entry)!;
                    byVersion.delete(revision);
                    if (!byVersion.size) pins.delete(entry);
                    pin.retire?.();
                  }
                }),
            );
            return prepared(handles, () => {
              if (closed || scope.state._tag === "Closed") return group.id + ": scope closed";
              for (const { entry, revision } of versions)
                if (entry.status !== LOADED || entry.revision !== revision)
                  return entry.path + ": residency changed";
              return undefined;
            });
          }),
        );
      },
      asset: byPath,
      texture,
      byPath,
      defineSequence(name, texturePaths) {
        if (texturePaths.length === 0) throw new Error(`[assets] sequence "${name}" has no frames`);
        const frames = texturePaths.map(texture);
        const handle = claim(sequenceKey(name));
        const existing = sequences.get(handle)?.frames;
        if (existing && existing.join() !== frames.join()) {
          throw new Error(`[assets] sequence "${name}" is already defined with other frames`);
        }
        sequences.set(handle, { name, frames });
        return handle;
      },
      hasSequence: (name) => sequences.get(hashKey(sequenceKey(name)))?.name === name,
      sequence(name) {
        const handle = hashKey(sequenceKey(name));
        if (sequences.get(handle)?.name !== name) {
          throw new Error(`[assets] no sequence named "${name}"; call defineSequence first`);
        }
        asking?.needs.add(handle);
        return handle;
      },
      frames: (handle) => sequences.get(handle)?.frames,
      nameOf(handle) {
        const name = entries.get(handle)?.path ?? sequences.get(handle)?.name;
        if (name === undefined) throw new Error(`[assets] unknown handle ${handle}`);
        return name;
      },
      status(handle) {
        const entry = entries.get(handle);
        if (!entry) throw new Error(`[assets] handle ${handle} is not a loadable asset`);
        return entry.status;
      },
      retain: hold,
      release(handles, keep = []) {
        const call = { handles: [...handles], keep: [...keep], since: frame };
        // An unknown handle throws here and not in a later frame.
        closure([...call.handles, ...call.keep]);
        leaving.push(call);
      },
      releaseUnused(seconds = 1) {
        // What the last frame drew is in use, however long that frame took.
        free((entry) => entry.usedFrame < frame - 1 && now - entry.usedAt >= seconds);
      },
      advance(realSeconds) {
        frame++;
        now += realSeconds;
        if (ready.size) {
          // A commit can supersede a later group or synchronously stage a new one.
          // Only groups ready on entry are eligible for this frame.
          const publishing = Array.from(ready);
          for (const batch of publishing) if (ready.delete(batch)) publish(batch);
        }
        leaving = leaving.filter(({ handles, keep, since }) => {
          // The frame after the call has to be over.
          if (frame < since + 2) return true;
          const going = closure(handles);
          const kept = closure(keep);
          // Only what has loaded tells what `keep` needs.
          if ([...kept].some((e) => e.status === PENDING && e.settled)) return true;
          free(
            (entry) => entry.usedFrame < frame - 1 && !kept.has(entry),
            (entry) => going.has(entry),
          );
          return false;
        });
      },
      failures: () => [...failing].map((entry) => entry.failure as LoadFailure),
      setSignals(next) {
        signals = next;
      },
      retry(handle) {
        const entry = entries.get(handle);
        if (!entry) throw new Error(`[assets] handle ${handle} is not a loadable asset`);
        retry(entry, entry.speculative && !!entry.readers?.size);
      },
      deferLoad(handle, until) {
        const entry = entries.get(handle);
        if (!entry) throw new Error(`[assets] handle ${handle} is not a loadable asset`);
        const deferral = { until };
        entry.deferral = deferral;
        if (entry.status === PENDING) startAgain(entry);
        return () => {
          if (entry.deferral === deferral) delete entry.deferral;
        };
      },
      reload(kind, file, replacement) {
        const starter = starters.get(kind);
        if (!starter?.loader.fileChanged) return false;
        const own = matching(kind, file);
        if (own.length === 0) return false;
        if (replacement && own.length !== 1) {
          throw new Error(`[assets] ${file}: a staged replacement needs a single asset handle`);
        }
        starter.loader.fileChanged(file);
        if (replacement && own[0]!.status === RELEASED) return false;
        const active = own.filter((entry) => entry.status === LOADED);
        if (active.length) replaceLoaded(active, replacement);
        for (const entry of own)
          if (entry.status !== LOADED && entry.status !== RELEASED)
            startAgain(
              entry,
              replacement && {
                entries: [entry],
                observer: replacement,
                swaps: [],
                dependencies: new Map(),
              },
            );
        return true;
      },
      reloadGroup({ id, revision, roots }, observer) {
        if (!roots.length || !id.trim() || !revision.trim())
          throw new Error("[assets] expected a named, versioned replacement group");
        const members = new Set<AssetEntry>();
        const changed = new Map<string, () => void>();
        for (const { asset, path } of roots) {
          const loader = starters.get(asset)?.loader;
          if (!loader?.fileChanged) return false;
          const file = asset === "texture" ? parseTexturePath(path).url : path;
          const own = matching(asset, file).filter((entry) => entry.status !== RELEASED);
          if (!own.length || own.some((entry) => entry.status !== LOADED)) return false;
          for (const entry of own) members.add(entry);
          changed.set(assetKey(asset, file), () => loader.fileChanged!(file));
        }
        for (const invalidate of changed.values()) invalidate();
        replaceLoaded([...members], observer, {
          name: id + "@" + revision,
          related: observer?.related,
        });
        return true;
      },
      whenLoaded: (handles) => waitLoaded(handles, false),
      retainedBytes() {
        let total = 0;
        const seenShared = new Set<unknown>();
        for (const entry of entries.values()) {
          if (entry.status !== LOADED) continue;
          const loader = starters.get(entry.kind)?.loader;
          if (!loader?.byteSize) continue;
          if (loader.shared) {
            const key = loader.shared(entry.value);
            if (key !== undefined) {
              if (seenShared.has(key)) continue;
              seenShared.add(key);
            }
          }
          total += loader.byteSize(entry.value);
        }
        return total;
      },
      missingInSteps(handles) {
        const named = [...handles];
        const own = new Set(
          named.flatMap((h) => sequences.get(h)?.frames ?? [h]).map((h) => entries.get(h)),
        );
        return [...closure(named)].flatMap((entry) => {
          const { kind, path, status } = entry;
          const loader = starters.get(kind)?.loader;
          if (status === LOADED) return [];
          if (!own.has(entry) && !loader?.readInSteps) return [];
          const waiting = loader ? "it is still loading" : `nothing loads assets of kind "${kind}"`;
          return [{ path, reason: entry.failure?.error.message ?? waiting }];
        });
      },
      setLoader<T, E = unknown, K extends string = string>(
        kind: K,
        loader: AssetLoader<T, E, K>,
      ): LoaderBinding<T> {
        if (starters.has(kind)) throw new Error(`[assets] kind "${kind}" already has a loader`);
        let released = false;

        const stage = (
          entry: AssetEntry,
          value: T,
          needs: ReadonlySet<number>,
          current?: () => boolean,
        ) => {
          const batch = entry.replacement!;
          batch.swaps.push({
            entry,
            value,
            needs,
            current,
            loader: loader as AssetLoader<unknown>,
          });
          if (batch.swaps.length !== batch.entries.length) return;
          ready.add(batch);
          try {
            batch.observer?.ready();
          } catch (cause) {
            rejectBatch(batch, undefined, cause);
          }
        };

        const start = (entry: AssetEntry, resumeRead?: Effect.Effect<unknown, unknown>) => {
          if (closed || released) return;
          // A superseded editor may unregister its read in cancelled(). Capture
          // the current one only after that callback, before admitting the load.
          const publication = resumeRead ?? entry.deferral?.until;
          const beforeLoad = entry.replacement ? undefined : publication;
          if (entry.replacement) entry.replacement.firstRead = publication;
          const load = ++entry.load;
          entry.settled ??= Deferred.makeUnsafe<void>();
          const isCurrent = () => !released && load === entry.load;

          const attemptLoad = request(loader, entry, load).pipe(
            Effect.tap(({ value, needs }) =>
              Effect.sync(() => {
                if (closed || !isCurrent()) {
                  loader.unload(value);
                  return;
                }
                if (entry.replacement) return stage(entry, value, needs);
                install(entry, value, needs);
                // What waited for it, e.g. a loading screen, gets to use it first.
                touch(entry);
              }),
            ),
          );

          const task = nextLoad.pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const transfer = retryDownload(attemptLoad, {
                  signals,
                  onPause: (wake) => {
                    if (isCurrent()) entry.wakePause = wake;
                  },
                  onFailure: (cause, failedAtMs) => {
                    if (closed || !isCurrent()) return;
                    const error = singleAssetError(entry, cause);
                    if (!entry.failure) {
                      log.warn("{path} is tried again", { path: entry.path, error });
                    }
                    fail(entry, error, "retrying", entry.failure?.since ?? failedAtMs);
                  },
                });
                const exit = yield* Effect.exit(
                  beforeLoad ? Effect.andThen(beforeLoad, transfer) : transfer,
                );
                if (!isCurrent()) return;
                entry.wakePause = undefined;
                if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
                  return yield* Effect.failCause(
                    Cause.fromReasons<never>(exit.cause.reasons.filter(Cause.isInterruptReason)),
                  );
                }
                if (closed || Exit.isSuccess(exit)) return;
                const cause = Cause.squash(exit.cause);
                const atMs = entry.failure?.since ?? (yield* Clock.currentTimeMillis);
                const error = singleAssetError(entry, cause);
                fail(entry, error, downloadErrorIn(cause)?.passing ? "stopped" : "broken", atMs);
                entry.status = { state: "failed", error };
                const { replacement } = entry;
                entry.replacement = undefined;
                replacement?.observer?.failed(error);
                // Assets requested mid-game are usually not awaited, so a failure would otherwise be invisible.
                log.error("{error}", { error });
              }),
            ),
            Effect.asVoid,
            Effect.withSpan("Assets.load", { attributes: { kind, path: entry.path } }),
            Effect.onExit((exit) =>
              Effect.sync(() => {
                // A staged first load stays pending until the frame publishes or rejects it.
                if (!isCurrent() || (entry.replacement && Exit.isSuccess(exit))) return;
                settle(entry, exit);
              }),
            ),
          );

          runInMap(entry.handle, task);
        };

        const replace = (entry: AssetEntry, replacement: ReplacementBatch) => {
          const { load } = entry;
          const current = () =>
            !released && entry.load === load && entry.replacement === replacement;
          const device = replacement.group
            ? loader.stageReplacement?.(entry.value as T)
            : undefined;
          const valid = () => current() && (!device || device.current());
          const task = request(loader, entry, load).pipe(
            Effect.flatMap(({ value, needs }) => {
              if (!replacement.group || !valid()) return Effect.succeed({ value, needs });
              return Effect.gen(function* () {
                if (needs.size) {
                  const external = [...needs].filter(
                    (handle) => !replacement.entries.includes(entries.get(handle)!),
                  );
                  if (external.length) {
                    const cancelled = (replacement.cancelled ??= Deferred.makeUnsafe<void>());
                    yield* Effect.raceFirst(waitLoaded(external, false), Deferred.await(cancelled));
                  }
                  for (const dependency of closure(external)) {
                    if (
                      !replacement.entries.includes(dependency) &&
                      !replacement.dependencies.has(dependency)
                    )
                      replacement.dependencies.set(dependency, {
                        revision: dependency.revision,
                        load: dependency.load,
                      });
                  }
                }
                if (device && valid()) {
                  // Submitted work still owns the candidate. The loader tests
                  // valid() before issuing any more work after a cancellation.
                  yield* Effect.tryPromise({
                    try: () => device.prepare(value, valid),
                    catch: (cause) => cause,
                  }).pipe(Effect.uninterruptible);
                }
                return { value, needs };
              }).pipe(Effect.onError(() => Effect.sync(() => loader.unload(value))));
            }),
            Effect.matchCauseEffect({
              onSuccess: ({ value, needs }) =>
                Effect.sync(() => {
                  if (valid()) stage(entry, value, needs, device?.current);
                  else {
                    loader.unload(value);
                    if (current()) discardBatch(replacement, entry);
                  }
                }),
              onFailure: (cause) =>
                Effect.sync(() => {
                  if (Cause.hasInterruptsOnly(cause)) return;
                  if (current())
                    discardBatch(
                      replacement,
                      entry,
                      valid() ? singleAssetError(entry, Cause.squash(cause)) : undefined,
                    );
                }),
            }),
          );
          if (loader.interruptibleReload) runInMap(entry.handle, task);
          else runSwap(task);
        };

        const binding: LoaderBinding<T> = {
          getReady(handle) {
            const root = entries.get(handle);
            if (released || root?.kind !== kind) return;
            let ready = true;
            for (const entry of closure([handle], "current")) {
              use(entry);
              if (entry.status !== LOADED) ready = false;
            }
            return ready ? (root.value as T) : undefined;
          },
          get(handle) {
            const entry = entries.get(handle);
            if (released || entry?.kind !== kind) return undefined;
            use(entry);
            return entry.value as T | undefined;
          },
          replace(path, make, dependencies) {
            if (released) throw new Error(`[assets] the loader of kind "${kind}" was released`);
            const needs = new Set(dependencies);
            const value = collect(needs, make);
            // An explicit replacement may reuse a dependency from the load it supersedes.
            if (dependencies) for (const dependency of closure(needs, "all")) adopt(dependency);
            const handle = claim(assetKey(kind, path));
            asking?.needs.add(handle);
            const entry = entries.get(handle) ?? addEntry(handle, kind, path);
            const { status, value: old } = entry;
            abandon(entry);
            install(entry, value, needs);
            if (status === LOADED) retire(entry, loader, old as T);
            touch(entry);
            settle(entry);
            return handle;
          },
          release() {
            if (released) return;
            released = true;
            starters.delete(kind);
            for (const entry of entries.values()) {
              if (entry.kind !== kind) continue;
              for (const pin of pins.get(entry)?.values() ?? []) {
                pin.retire?.();
                pin.retire = undefined;
              }
              const { value, status } = entry;
              abandon(entry);
              entry.status = status === RELEASED ? RELEASED : PENDING;
              const previous = entry.needs;
              entry.needs = new Set();
              if (previous.size) cancelUnused(previous);
              entry.value = undefined;
              entry.failure = undefined;
              failing.delete(entry);
              settle(entry);
              if (status === LOADED) loader.unload(value as T);
            }
          },
        };
        starters.set(kind, {
          loader: loader as AssetLoader<unknown>,
          start,
          replace,
          release: binding.release,
        });
        for (const entry of entries.values())
          if (entry.kind === kind && entry.status === PENDING) start(entry);
        return binding;
      },
    };
  },
);
