import type { PlatformError } from "@takten/platform";
import { Data, Effect, Schedule, Schema as EffectSchema } from "effect";

import { withSameDefaults, type Sparse } from "./defaults";
import type { SaveMeta } from "./directory";
import { SaveError, saveError } from "./errors";
import {
  CLOUD_STATE,
  cloudSlot,
  kindInternal,
  storeInternal,
  type Change,
  type Found,
  type ReadSlot,
} from "./internal";
import { isObject, same } from "./json";
import { defineSave, type SaveKind } from "./kind";
import { mergeSparse, sameSparse, type MergeOptions } from "./merge";
import type { DeepMutable, Output, Schema } from "./parse";
import type { SaveChange } from "./repair";
import type { SaveStore } from "./store";
import { degradeDetails, metaOf, readBody, seal, unseal, type SaveBody } from "./text";

export interface CloudCopy {
  readonly text: string;
  /** Changes with every write, e.g. a number or an ETag. */
  readonly revision: string;
}

/**
 * The game's way to its server, signed in as the player the store belongs to. Fail the Effect if the server cannot be
 * reached. `read` has to return what was written last, not an older copy from a cache.
 */
export interface CloudTransport {
  /** The slots of a kind that were ever written. */
  list(kind: string): Effect.Effect<readonly string[], unknown>;
  read(kind: string, slot: string): Effect.Effect<CloudCopy | undefined, unknown>;
  /**
   * Replaces the copy and returns its new revision, but only if the revision is still `expected` (undefined: there is
   * no copy yet). Otherwise returns undefined. The server has to check and write in one step.
   */
  write(
    kind: string,
    slot: string,
    text: string,
    expected: string | undefined,
  ): Effect.Effect<string | undefined, unknown>;
}

export interface CloudOptions {
  /** Optional `Schedule` for retrying transient `CloudTransport` failures (e.g. exponential backoff). */
  readonly retry?: Schedule.Schedule<unknown, unknown>;
}

export type SyncSide = "device" | "cloud";

export interface SyncChoice<T> {
  /** Undefined if the slot was deleted there. */
  readonly value: T | undefined;
  /** Time (by the clock of the device that wrote it), label, play time, summary, picture. */
  readonly info: SaveMeta | undefined;
}

export type SyncResult<T> = {
  /** The slot on this device changed: load it again. Open documents have done so. */
  readonly pulled: boolean;
} & (
  | { readonly status: "synced" }
  | {
      /** Both changed. Nothing was decided; the game goes on as before until `choose` is called. */
      readonly status: "choose";
      readonly device: SyncChoice<T>;
      readonly cloud: SyncChoice<T>;
      /** What the player decides, e.g. `["hero"]`; `[""]` is the whole save. Everything else is merged. */
      readonly paths: readonly string[];
      /**
       * The answer counts for what was shown, and what was done on this device since is added to it. Asks again if that
       * does not go together or the cloud has changed.
       */
      choose(side: SyncSide): Effect.Effect<SyncResult<T>, SaveError | PlatformError>;
    }
  | {
      /** The save on one side needs a repair, e.g. because an update lowered a limit. Nothing was written. */
      readonly status: "repaired";
      readonly side: SyncSide;
      /** What it would be after the repair. */
      readonly value: T;
      readonly info: SaveMeta;
      readonly changes: readonly SaveChange[];
      /** Goes on with the repaired save. Offers it again if that side has changed since. */
      accept(): Effect.Effect<SyncResult<T>, SaveError | PlatformError>;
    }
  /** One of them was written by a newer version of the game or of this package. Neither was touched. */
  | { readonly status: "newer" }
  | {
      /** The save on one side is damaged. Neither was touched. */
      readonly status: "unreadable";
      readonly side: SyncSide;
      readonly error: SaveError;
      /** Replaces it with the other side. Undefined if there is nothing on the other side. */
      readonly replace: (() => Effect.Effect<SyncResult<T>, SaveError | PlatformError>) | undefined;
    }
  /**
   * The server was not reached, or others kept writing. Everything is safe on this device; sync again later.
   * `syncAll` also reports this way that `sync` would reject.
   */
  | { readonly status: "failed"; readonly error: unknown }
);

/** The saves of one player on several devices. */
export interface CloudSync {
  /**
   * Brings one slot and its cloud copy together. Stores open documents first. Without a connection the result is
   * `failed` and nothing is lost; it only fails if this device cannot store, an open document of the slot is in
   * conflict with another tab, the store was closed, or a merge function throws.
   */
  sync<S extends Schema>(
    kind: SaveKind<S>,
    slot?: string,
  ): Effect.Effect<SyncResult<Out<S>>, SaveError | PlatformError>;
  /**
   * Every slot of a kind, on this device or in the cloud, by name. Fails if the cloud cannot list them; a problem with
   * one slot does not keep the others from being synced.
   */
  syncAll<S extends Schema>(
    kind: SaveKind<S>,
  ): Effect.Effect<ReadonlyMap<string, SyncResult<Out<S>>>, unknown>;
}

/** A save as a common ancestor. */
export const agreedSchema = () =>
  EffectSchema.Struct({
    version: EffectSchema.Int,
    data: EffectSchema.Unknown,
    removed: EffectSchema.Array(
      EffectSchema.Array(EffectSchema.Union([EffectSchema.String, EffectSchema.Number])),
    ),
  });

/**
 * What this device knows about the cloud, one save per slot. Written together with the slot it is about. The store
 * writes `start` as well.
 */
function defineState() {
  const save = agreedSchema();
  const schema = EffectSchema.Struct({
    /** Names this device in the cloud copies of this slot. */
    device: EffectSchema.optional(EffectSchema.String),
    /** What device and cloud last agreed on, as it was written: the common ancestor of a merge. Null: no save. */
    base: EffectSchema.NullOr(save),
    /** What the save here had before the player did anything: the ancestor as long as nothing was agreed on. */
    start: EffectSchema.optional(save),
    /** The last write that rewound the slot and was synced, see `SlotRecord`. */
    rewound: EffectSchema.optional(EffectSchema.Int),
    /** The last time the player had begun anew that was synced, see `SlotRecord`. */
    begun: EffectSchema.optional(EffectSchema.Int),
    /** The save here was to replace the cloud's and does not come from `base`, and that may not have arrived. */
    apart: EffectSchema.optional(EffectSchema.Boolean),
    /** Of the cloud copy `base` is from, see `CloudDocument`. */
    line: EffectSchema.optional(EffectSchema.String),
    pushes: EffectSchema.optional(
      EffectSchema.Array(
        EffectSchema.Tuple([EffectSchema.String, EffectSchema.String, EffectSchema.Int]),
      ),
    ),
    /** The number of the last upload that was tried. Those after the one in `pushes` were given up or are pending. */
    tried: EffectSchema.optional(EffectSchema.Int),
    /** An upload that may or may not have arrived. */
    pending: EffectSchema.optional(
      EffectSchema.Struct({
        id: EffectSchema.String,
        expected: EffectSchema.optional(EffectSchema.String),
        text: EffectSchema.String,
      }),
    ),
  });
  return defineSave(CLOUD_STATE.name, CLOUD_STATE.version, schema, CLOUD_STATE);
}

// A pure call, so that games without a cloud do not ship this module.
const State = /* @__PURE__ */ defineState();
export type State = Output<typeof State.schema>;
type Agreed = NonNullable<State["base"]>;
export type Out<S extends Schema> = Output<S>;

/** An upload. The numbers of a device go up. */
type Push = readonly [device: string, id: string, count: number];

interface CloudDocument {
  /** The last upload of every device that is part of it, newest first. */
  readonly pushes: readonly Push[];
  /** Another one whenever a save replaced one it does not come from. Saves of two lines are not merged. */
  readonly line?: string | undefined;
  /** Null: the slot was deleted. */
  readonly save: SaveBody | null;
}

const FORMAT = 2;
const MAX_DEVICES = 32;
const MAX_ROUNDS = 5;
const NOTHING: Sparse = { data: {}, removed: [] };

export const randomId = () => {
  const part = () => Math.random().toString(36).slice(2, 12);
  return part() + part();
};

/** Undefined if the text is damaged. */
function openText(text: string): Readonly<Record<string, unknown>> | undefined {
  const sealed = unseal(text);
  return sealed?.intact && isObject(sealed.body) ? sealed.body : undefined;
}

function readDocument(
  content: ReturnType<typeof openText>,
  kind?: string,
): CloudDocument | undefined {
  if (!content) return undefined;
  const { format, pushes, line, save } = content;
  if (format !== FORMAT || !Array.isArray(pushes) || !pushes.every(Array.isArray)) {
    return undefined;
  }
  const body = save === null ? null : readBody(save, { lenientDetails: true });
  if (body === undefined || (body && kind !== undefined && body.save !== kind)) return undefined;
  return {
    pushes: pushes as unknown as CloudDocument["pushes"],
    line: line as string | undefined,
    save: body,
  };
}

const NO_PUSHES: readonly Push[] = [];
const countOf = (pushes: readonly Push[], device: string): number =>
  pushes.find(([by]) => by === device)?.[2] ?? 0;

/**
 * How a cloud copy relates to the one this device knew: it goes on from it, it is an older one, or it goes on from an
 * older one. The last two only happen if the server went back, e.g. to a backup, or answered from a cache.
 */
function compare(known: readonly Push[], copy: readonly Push[]): "after" | "older" | "beside" {
  const behind = known.some(
    ([device, , count]) =>
      // The list may have been too short for it.
      (copy.length < MAX_DEVICES || countOf(copy, device) > 0) && countOf(copy, device) < count,
  );
  if (!behind) return "after";
  const ahead = copy.some(([device, id, count]) => {
    const before = known.find(([by]) => by === device);
    return !before || count > before[2] || (count === before[2] && id !== before[1]);
  });
  return ahead ? "beside" : "older";
}

/** Puts an upload on top of all that is known of the others. */
function pushOver(own: Push, copy: readonly Push[], known: readonly Push[]): Push[] {
  const newest = (push: Push) => (countOf(known, push[0]) > push[2] ? [] : [push]);
  const others = [
    ...copy.flatMap(newest),
    ...known.filter(([by, , count]) => countOf(copy, by) < count),
  ].filter(([by]) => by !== own[0]);
  return [own, ...others].slice(0, MAX_DEVICES);
}

/** Without what is undefined, as it is stored. */
const compact = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** What was decided, about what was seen. */
interface Decision<T> {
  readonly side?: SyncSide | undefined;
  readonly rev: number;
  readonly revision: string | undefined;
  /** The repair of the cloud copy is accepted. */
  readonly repair?: boolean;
  /** What was shown of this device, and what was known then. */
  readonly here: Side<T> | undefined;
  readonly known: Known;
  readonly rewound: number | undefined;
  readonly begun: number | undefined;
}

type Step<T> =
  | { readonly next: "done"; readonly result: Outcome<T> }
  /** Another sync of this slot got in between, so the cloud copy may be out of date, or the slot was written. */
  | { readonly next: "again" }
  | {
      readonly next: "upload";
      readonly pending: NonNullable<State["pending"]>;
      /** Nothing is left to do after it. */
      readonly last: boolean;
    };

type Outcome<T> =
  SyncResult<T> extends infer R ? (R extends unknown ? Omit<R, "pulled"> : never) : never;

interface Known {
  readonly state: State | undefined;
  /** There was a state, so it is not known what device and cloud agreed on. */
  readonly lost: boolean;
}

class RetryRound extends Data.TaggedError("RetryRound")<{}> {}

/** Keeps what the server does wrong apart from what goes wrong here. */
function reach<T>(
  call: Effect.Effect<T, unknown>,
  retry?: Schedule.Schedule<unknown, unknown>,
): Effect.Effect<
  | { readonly reached: true; readonly value: T }
  | { readonly reached: false; readonly error: unknown }
> {
  const withRetry = retry ? call.pipe(Effect.retry(retry)) : call;
  return withRetry.pipe(
    Effect.map((value) => ({ reached: true as const, value })),
    Effect.catch((error) => Effect.succeed({ reached: false as const, error })),
  );
}

/** Keeps the saves of a store in step with the game's server. Make one for each store. */
export function openCloud(
  store: SaveStore,
  transport: CloudTransport,
  options: CloudOptions = {},
): CloudSync {
  const si = storeInternal(store);

  /** Stores the repair of the save here that was shown, if it is still the same save. */
  const acceptRepair = <S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    rev: number,
  ): Effect.Effect<void, SaveError | PlatformError> =>
    si.quietly((read) =>
      Effect.gen(function* () {
        const found = yield* read(kind, slot);
        const { result, sparse, rewinds } = found;
        if (result.status !== "repaired" || !sparse || found.rev !== rev) {
          return { result: undefined, changes: [] };
        }
        const { version } = kind;
        const time = yield* si.now();
        const content = { ...metaOf(result.info), version, time, ...sparse };
        // Open documents show it. One with changes keeps them, and the next sync asks.
        const rebase = () => undefined;
        const change: Change = { kind, slot, expect: rev, damaged: true, rewinds, content, rebase };
        return { result: undefined, changes: [change] };
      }),
    );

  /**
   * What to do about what was found on both sides. Merges into the slot here first, and notes in the same write what
   * the cloud already has and what is about to be uploaded: killed at any point, the next sync goes on from there.
   */
  const decide = <S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    known: Known,
    found: Found<Out<S>>,
    copy: CloudCopy | undefined,
    decision: Decision<Out<S>> | undefined,
    now: number,
    onPull: () => void,
  ): { readonly result: Step<Out<S>>; readonly changes: readonly Change[] } => {
    const where = si.where(kind, slot);
    const stop = (result: Outcome<Out<S>>) =>
      ({ result: { next: "done", result }, changes: [] }) as const;
    const content = copy && openText(copy.text);
    // Written by a later version of this package.
    if (Number(content?.["format"]) > FORMAT) return stop({ status: "newer" });
    const document = readDocument(content, kind.name);
    const device = known.state?.device ?? randomId();
    let state: State = known.state ?? { base: null };

    const { pending } = state;
    if (pending) {
      const isIn = document?.pushes.some(([by, id]) => by === device && id === pending.id);
      // Still on its way or lost. The same upload again is harmless; another one now could count changes twice.
      if (!isIn && copy?.revision === pending.expected) {
        return { result: { next: "upload", pending, last: false }, changes: [] };
      }
      state = isIn ? arrived(state) : { ...state, pending: undefined };
    }

    if (found.result.status === "newer" || (document?.save?.version ?? 0) > kind.version) {
      return stop({ status: "newer" });
    }
    if (found.result.status === "repaired") {
      const { value, info, changes } = found.result;
      const accept = () =>
        acceptRepair(kind, slot, found.rev).pipe(Effect.andThen(run(kind, slot, undefined)));
      return stop({ status: "repaired", side: "device", value, info, changes, accept });
    }
    const theirs = readCloud(kind, copy, document, where);
    const mine = readDevice(kind, found, where);
    const here = mine instanceof SaveError ? undefined : mine;
    const there = theirs instanceof SaveError ? undefined : theirs;

    const about = decision?.revision === copy?.revision ? decision : undefined;
    const unchanged = about?.rev === found.rev;
    /** The player went on with what was shown. */
    const played =
      !unchanged &&
      about?.here !== undefined &&
      here !== undefined &&
      about.rewound === found.rewound &&
      about.begun === found.begun &&
      same(about.known, known)
        ? { from: about.here, to: here }
        : undefined;
    const side = unchanged || played ? about?.side : undefined;
    const decided = (by: SyncSide) => side === by;
    const go = (more: Pick<Decision<Out<S>>, "side" | "repair">) =>
      run(kind, slot, {
        ...(about?.repair && { repair: true }),
        rev: found.rev,
        revision: copy?.revision,
        here,
        known,
        rewound: found.rewound,
        begun: found.begun,
        ...more,
      });
    const chooseSide = (by: SyncSide) => go({ side: by });

    if (mine instanceof SaveError && !decided("cloud")) {
      const replace =
        theirs && !(theirs instanceof SaveError) ? () => chooseSide("cloud") : undefined;
      return stop({ status: "unreadable", side: "device", error: mine, replace });
    }
    if (theirs instanceof SaveError && !decided("device")) {
      const replace = mine ? () => chooseSide("device") : undefined;
      return stop({ status: "unreadable", side: "cloud", error: theirs, replace });
    }

    // A cloud without any copy was never used or was emptied; that is not a player deleting a save.
    const compared = copy !== undefined && !(theirs instanceof SaveError);
    // What both sides come from; before the first sync, what the save here began with.
    const ancestor = state.base ?? (here && there && state.start);
    const before = compared && ancestor ? readAgreed(kind, ancestor) : undefined;
    const relation = compare(state.pushes ?? NO_PUSHES, document?.pushes ?? NO_PUSHES);
    const own = countOf(document?.pushes ?? NO_PUSHES, device);
    /** An upload that was given up because the cloud had another copy, and the server went back to one that has it. */
    const revived = own > countOf(state.pushes ?? NO_PUSHES, device) && own <= (state.tried ?? 0);
    const lost =
      compared &&
      (known.lost ||
        revived ||
        state.rewound !== found.rewound ||
        relation === "beside" ||
        (ancestor !== undefined && !before));
    const base = state.base ? before : undefined;
    /** What is here does not come from what was agreed on. */
    const begins = state.apart === true || (state.base !== null && state.begun !== found.begun);
    const apart = compared && (begins || (base !== undefined && state.line !== document?.line));
    // The server lost what this device has seen there, so what is here goes on from the cloud copy.
    const older = compared && !lost && relation === "older" && !(mine instanceof SaveError);

    const repairs = there?.changes.length && !older ? there.changes : undefined;
    const accepted =
      about?.repair === true ||
      // The same repair was accepted here before.
      (here !== undefined && (equal(there?.sparse, here.sparse) || equal(there?.sparse, base)));
    if (there && repairs && !accepted && side !== "device") {
      const { value, info } = there;
      const accept = () => go({ side, repair: true });
      return stop({ status: "repaired", side: "cloud", value, info, changes: repairs, accept });
    }

    const start = state.base ? undefined : before;
    const uniteFrom = (from: typeof here, by: SyncSide | undefined): United =>
      older
        ? { next: from, asks: [], cuts: begins }
        : unite(kind, where, { base, start, here: from, there }, by, { lost, apart });
    const answered =
      played && side ? goOn(kind, where, uniteFrom(played.from, side), played) : undefined;
    let { next, asks, cuts } = answered ?? uniteFrom(here, played ? undefined : side);
    if (mine instanceof SaveError) [next, asks, cuts] = [there, [], false];
    if (asks.length > 0 && (played ? !answered : !side)) {
      return stop({
        status: "choose",
        device: { value: here?.value, info: here?.info },
        cloud: { value: there?.value, info: there?.info },
        paths: asks,
        choose: chooseSide,
      });
    }

    const changes: Change[] = [];
    const sparse = next?.sparse;
    const body = next ? bodyOf(store, kind, slot, next, now) : null;
    if (mine instanceof SaveError || !equal(sparse, here?.sparse)) {
      onPull();
      const damaged = mine instanceof SaveError;
      changes.push({ ...replaceWith(store, kind, slot, found, here, body), damaged });
    }

    // As it is in the cloud, so that an older or newer version of the game can read it, too.
    const seen =
      document && !older ? { ...document, base: agreedOn(there && document.save) } : state;
    cuts ||= !compared && begins;
    let after: DeepMutable<State> = {
      device,
      base: seen.base as DeepMutable<State["base"]>,
      start: (seen.base ? undefined : state.start) as DeepMutable<State["start"]>,
      rewound: found.rewound,
      begun: found.begun,
      apart: cuts || undefined,
      line: seen.line,
      pushes: seen.pushes?.map((push): [string, string, number] => [...push]),
      tried: state.tried,
    };
    // An accepted repair goes up as well, so that no other device is asked about it.
    if (theirs instanceof SaveError || !equal(sparse, there?.sparse) || repairs) {
      const id = randomId();
      const [copied, prevKnown] = [document?.pushes ?? NO_PUSHES, state.pushes ?? NO_PUSHES];
      const count = Math.max(state.tried ?? 0, countOf(prevKnown, device), own) + 1;
      const pushes = pushOver([device, id, count], copied, prevKnown);
      const line = cuts ? randomId() : seen.line;
      const { text } = seal(JSON.stringify({ format: FORMAT, pushes, line, save: body }));
      after.tried = count;
      after.pending = { id, text, ...(copy && { expected: copy.revision }) };
    }
    after = compact(after);
    if ((copy || next) && !same(after, known.state)) {
      changes.push(writeState(store, kind, slot, after, now));
    }
    const result: Step<Out<S>> = after.pending
      ? { next: "upload", pending: after.pending, last: true }
      : { next: "done", result: { status: "synced" } };
    return { result, changes };
  };

  const run = <S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    decision: Decision<Out<S>> | undefined,
  ): Effect.Effect<SyncResult<Out<S>>, SaveError | PlatformError> =>
    Effect.gen(function* () {
      let pulled = false;
      const failed = (error: unknown): SyncResult<Out<S>> => ({
        status: "failed",
        error,
        pulled,
      });

      const oneRound: Effect.Effect<
        SyncResult<Out<S>>,
        RetryRound | SaveError | PlatformError
      > = Effect.gen(function* () {
        yield* si.flushSlot(kind, slot);
        const known = yield* si.quietly((read) =>
          readState(read, kind, slot).pipe(Effect.map((result) => ({ result, changes: [] }))),
        );
        const copy = yield* reach(transport.read(kind.name, slot), options.retry);
        if (!copy.reached) return failed(copy.error);
        const step = yield* si.quietly((read) =>
          Effect.gen(function* () {
            const now = yield* readState(read, kind, slot);
            if (!same(now, known)) return { result: { next: "again" } as const, changes: [] };
            const found = yield* read(kind, slot);
            const time = yield* si.now();
            const rescued = si.rescue(kind, slot, found, time);
            if (rescued) return { result: { next: "again" } as const, changes: [rescued] };
            const pull = () => void (pulled = true);
            return withSameDefaults(() =>
              decide(kind, slot, now, found, copy.value, decision, time, pull),
            );
          }),
        );
        if (step.next === "done") return { ...step.result, pulled } as SyncResult<Out<S>>;
        if (step.next === "again") return yield* new RetryRound();
        const { id, text, expected } = step.pending;
        const written = yield* reach(
          transport.write(kind.name, slot, text, expected),
          options.retry,
        );
        if (!written.reached) return failed(written.error);
        // Someone else was faster, or an earlier try of this upload had arrived after all. The next round finds out.
        if (written.value === undefined) return yield* new RetryRound();
        yield* si.quietly((read) =>
          Effect.gen(function* () {
            const { state } = yield* readState(read, kind, slot);
            const time = yield* si.now();
            const changes =
              state?.pending?.id === id
                ? [writeState(store, kind, slot, arrived(state), time)]
                : [];
            return { result: undefined, changes };
          }),
        );
        if (step.last) return { status: "synced" as const, pulled };
        return yield* new RetryRound();
      });

      return yield* oneRound.pipe(
        Effect.retry({
          schedule: Schedule.recurs(MAX_ROUNDS - 1),
          while: (error) => error._tag === "RetryRound",
        }),
        Effect.catchTag("RetryRound", () =>
          Effect.succeed(
            failed(
              saveError(
                "CONFLICT",
                si.where(kind, slot),
                "the cloud copy was changed by others again and again",
              ),
            ),
          ),
        ),
      );
    });

  const sync = Effect.fn("CloudSync.sync")(function* <S extends Schema>(
    kind: SaveKind<S>,
    slot = "main",
  ): Effect.fn.Return<SyncResult<Out<S>>, SaveError | PlatformError> {
    return yield* run(kind, slot, undefined);
  });

  const syncAll = Effect.fn("CloudSync.syncAll")(function* <S extends Schema>(
    kind: SaveKind<S>,
  ): Effect.fn.Return<ReadonlyMap<string, SyncResult<Out<S>>>, unknown> {
    const here = yield* si.slots(kind);
    const remote = yield* options.retry
      ? transport.list(kind.name).pipe(Effect.retry(options.retry))
      : transport.list(kind.name);
    const slots = new Set([...here, ...remote]);
    const results = new Map<string, SyncResult<Out<S>>>();
    for (const slot of slots) {
      const res = yield* sync(kind, slot).pipe(
        Effect.catch((error) =>
          Effect.succeed({ status: "failed" as const, error, pulled: false }),
        ),
      );
      results.set(slot, res);
    }
    return results;
  });

  return { sync, syncAll };
}

/** A save that could be read, in the current version and with everything that is pinned. */
export interface Side<T> {
  readonly sparse: Sparse;
  readonly value: T;
  readonly info: SaveMeta;
  /** What was repaired to read it. */
  readonly changes: readonly SaveChange[];
}

export const equal = (a: Sparse | undefined, b: Sparse | undefined): boolean =>
  a && b ? sameSparse(a, b) : a === b;

interface Sides<T> {
  readonly base: Sparse | undefined;
  /** What `here` started from, if there is no base. */
  readonly start: Sparse | undefined;
  readonly here: Side<T> | undefined;
  readonly there: Side<T> | undefined;
}

interface United {
  readonly next:
    { readonly sparse: Sparse; readonly info: SaveMeta; readonly merged?: unknown } | undefined;
  /** What only the player can decide. */
  readonly asks: readonly string[];
  /** `next` is what was here and takes the place of a cloud copy it does not come from. */
  readonly cuts: boolean;
}

/** Why what both sides come from does not say what was done on each. */
interface Unrelated {
  /** It is not known or wrong, so it says nothing at all. */
  readonly lost: boolean;
  /** One side began anew. An unchanged side still follows the other one. */
  readonly apart: boolean;
}

/** What both sides become. `side` is the player's decision. */
export function unite<S extends Schema>(
  kind: SaveKind<S>,
  where: string,
  { base, start, here, there }: Sides<Out<S>>,
  side: SyncSide | undefined,
  { lost, apart }: Unrelated,
): United {
  // With a common ancestor, the same change of a counter on both sides is two changes.
  if (equal(here?.sparse, there?.sparse) && (lost || apart || !base || !here)) {
    return { next: here, asks: [], cuts: false };
  }
  const before = base ?? start;
  if (!lost && equal(here?.sparse, before)) return { next: there, asks: [], cuts: false };
  if (!lost && equal(there?.sparse, before)) return { next: here, asks: [], cuts: apart };
  const whole = { next: side === "cloud" ? there : here, asks: [""], cuts: side !== "cloud" };
  if (lost || apart || !here || !there) return whole;
  const mineIsLater = here.info.time > there.info.time;
  const { sparse, value, asks } = mergeValid(
    kind,
    where,
    before ?? NOTHING,
    here.sparse,
    there.sparse,
    { mineIsLater, prefer: side === "cloud" ? "theirs" : "mine" },
  );
  if (asks.includes("")) return whole;
  const cuts = false;
  if (sameSparse(sparse, here.sparse)) return { next: here, asks, cuts };
  if (sameSparse(sparse, there.sparse)) return { next: there, asks, cuts };
  return { next: { sparse, info: (mineIsLater ? here : there).info, merged: value }, asks, cuts };
}

/**
 * Adds what the player has done while a question was open to the answer. Undefined if only the player can say how, so
 * that they have to be asked again.
 */
export function goOn<S extends Schema>(
  kind: SaveKind<S>,
  where: string,
  answer: United,
  played: { readonly from: Side<Out<S>>; readonly to: Side<Out<S>> },
): United | undefined {
  const { next, cuts } = answer;
  const { from, to } = played;
  // A deleted save has nothing to add to.
  if (!next) return equal(from.sparse, to.sparse) ? answer : undefined;
  const options = { mineIsLater: true, prefer: "mine" } as const;
  const merged = mergeValid(kind, where, from.sparse, to.sparse, next.sparse, options);
  if (merged.asks.length > 0) return undefined;
  const { sparse, value } = merged;
  if (sameSparse(sparse, to.sparse)) return { next: to, asks: [], cuts };
  return { next: { sparse, info: to.info, merged: value }, asks: [], cuts };
}

/** What a united save is stored and uploaded as. */
export function bodyOf<S extends Schema>(
  store: SaveStore,
  kind: SaveKind<S>,
  slot: string,
  { info, merged, sparse }: NonNullable<United["next"]>,
  now: number,
): SaveBody {
  const si = storeInternal(store);
  const described = merged !== undefined ? si.details(kind, slot, merged) : undefined;
  // When an open document describes the merged value, replace the previous thumbnail/details cleanly rather than
  // re-attaching an old thumbnail onto newly computed details (which could exceed 16 KB).
  const rawDetails =
    described !== undefined
      ? described
      : {
          label: info.label,
          ...(info.playTime !== undefined && { playTime: info.playTime }),
          ...(info.summary !== undefined && { summary: info.summary }),
          ...(info.thumbnail !== undefined && { thumbnail: info.thumbnail }),
        };
  const { details } = degradeDetails(rawDetails);
  const baseMeta = {
    rev: 0,
    version: kind.version,
    time: merged !== undefined ? now : info.time,
    label: "",
    ...details,
  };
  return { ...baseMeta, save: kind.name, ...sparse };
}

/** Replaces what was `found` in a slot, or empties it. Open documents keep what was changed in them since. */
export function replaceWith<S extends Schema>(
  store: SaveStore,
  kind: SaveKind<S>,
  slot: string,
  found: Found<Out<S>>,
  before: Side<Out<S>> | undefined,
  body: SaveBody | null,
): Change {
  const si = storeInternal(store);
  return {
    kind,
    slot,
    expect: found.rev,
    ...(body && { content: body }),
    rebase: (edited) => {
      if (!body) return undefined;
      const from = before?.sparse ?? NOTHING;
      const options = { mineIsLater: true, prefer: "mine" } as const;
      const merged = mergeValid(kind, si.where(kind, slot), from, edited, body, options);
      return merged.asks.length > 0 ? undefined : merged.sparse;
    },
  };
}

/** Asks for the whole save if the parts do not fit the schema together. */
function mergeValid<S extends Schema>(
  kind: SaveKind<S>,
  where: string,
  base: Sparse,
  mine: Sparse,
  theirs: Sparse,
  options: MergeOptions,
): ReturnType<typeof mergeSparse> & { readonly value?: unknown } {
  const merged = mergeSparse(kind.schema, base, mine, theirs, options);
  try {
    return { ...kindInternal(kind).check(merged.sparse, where), asks: merged.asks };
  } catch (error) {
    if (error instanceof SaveError && error.code === "INVALID") return { ...merged, asks: [""] };
    throw error;
  }
}

export function readDevice<S extends Schema>(
  kind: SaveKind<S>,
  { result, sparse }: Found<Out<S>>,
  where: string,
): Side<Out<S>> | SaveError | undefined {
  switch (result.status) {
    case "ok":
    case "migrated": {
      const { value, info } = result;
      return {
        sparse: kindInternal(kind).pin(sparse as Sparse),
        value,
        info: metaOf(info),
        changes: [],
      };
    }
    case "repaired":
      return saveError("DAMAGED", where, "it needs a repair: `acceptRepair` or take the cloud's");
    case "unreadable":
      return result.error;
    default:
      return undefined;
  }
}

function readCloud<S extends Schema>(
  kind: SaveKind<S>,
  copy: CloudCopy | undefined,
  document: CloudDocument | undefined,
  where: string,
): Side<Out<S>> | SaveError | undefined {
  if (!copy) return undefined;
  if (!document) return saveError("CORRUPT", where, "the cloud copy is damaged");
  const { save } = document;
  if (!save) return undefined;
  const read = kindInternal(kind).read(save.version, save, true);
  if (read.ok) {
    const { value, changes } = read;
    const { details } = degradeDetails(metaOf(save));
    const info: SaveMeta = {
      rev: save.rev,
      time: save.time,
      version: save.version,
      label: "",
      ...details,
    };
    return { sparse: kindInternal(kind).pin(read.sparse), value, info, changes };
  }
  return saveError(read.code, where, `cloud copy: ${read.message}`, read.cause);
}

/**
 * Repaired like the saves on both sides, so that what a changed schema did to all of them is not a change by anybody.
 * Undefined if it cannot be read, e.g. because its version is no longer supported.
 */
export function readAgreed<S extends Schema>(
  kind: SaveKind<S>,
  { version, data, removed }: Agreed,
): Sparse | undefined {
  const ki = kindInternal(kind);
  const read = ki.read(version, { data, removed }, true);
  return read.ok ? ki.pin(read.sparse) : undefined;
}

const agreedOn = (save: SaveBody | null | undefined): State["base"] =>
  save ? ({ version: save.version, data: save.data, removed: save.removed } as Agreed) : null;

/** The state once its upload is known to be in the cloud copy. */
function arrived({ pending, start, apart: _apart, ...state }: State): State {
  const document = pending && readDocument(openText(pending.text));
  const base = agreedOn(document?.save);
  return compact({
    ...state,
    base,
    start: base ? undefined : start,
    line: document?.line,
    pushes: document?.pushes.map((push): [string, string, number] => [...push]),
  });
}

export function readState(
  read: ReadSlot,
  kind: Pick<SaveKind<Schema>, "name">,
  slot: string,
): Effect.Effect<Known, SaveError | PlatformError> {
  return read(State, cloudSlot(kind, slot)).pipe(
    Effect.map(({ result }) =>
      result.status === "ok"
        ? { state: result.value, lost: false }
        : { state: undefined, lost: result.status !== "empty" },
    ),
  );
}

export function writeState(
  store: SaveStore,
  kind: Pick<SaveKind<Schema>, "name">,
  slot: string,
  state: State,
  time: number,
): Change {
  const si = storeInternal(store);
  const name = cloudSlot(kind, slot);
  const content = {
    version: State.version,
    time,
    label: "",
    ...kindInternal(State).encode(state, si.where(State, name)),
  };
  return { kind: State, slot: name, expect: "any", content };
}

/** The slot begins anew, as if it had never been synced. */
export const forgetState = (kind: Pick<SaveKind<Schema>, "name">, slot: string): Change => ({
  kind: State,
  slot: cloudSlot(kind, slot),
  expect: "any",
});
