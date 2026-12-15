import { Emitter, type PlatformError } from "@takten/platform";
import { Effect } from "effect";

import type { Sparse } from "./defaults";
import type { SaveDetails } from "./directory";
import { editSparse, type Reset } from "./edit";
import { SaveError, saveError } from "./errors";
import { kindInternal, registerDoc, storeInternal, type Change, type Pending } from "./internal";
import { NotJsonError } from "./json";
import type { SaveKind } from "./kind";
import type { DeepMutable, Input, Output, Schema } from "./parse";
import type { LoadResult, SaveStore } from "./store";
import { degradeDetails } from "./text";

export type DeepReadonly<T> = 0 extends 1 & T
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

interface DocOptions<T> {
  /** Default `"main"`. */
  readonly slot?: string;
  /** Agrees to the repair of a damaged save. Without it such a save is refused with `DAMAGED`. */
  readonly repair?: boolean;
  /** What a slot list shows, asked for whenever the document is stored. */
  readonly describe?: (value: DeepReadonly<T>) => SaveDetails;
}

/** `initial` is only needed if the kind has fields without a default. What it contains counts as set. */
export type OpenOptions<S extends Schema> = DocOptions<Output<S>> &
  (Record<never, never> extends Input<S>
    ? { readonly initial?: Input<S> }
    : { readonly initial: Input<S> });

function freeze<T>(value: T): DeepReadonly<T> {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value as DeepReadonly<T>;
}

/** One slot kept open: changes apply at once and are stored soon after, when the game is hidden, and on `flush`. */
export interface SaveDoc<S extends Schema> {
  readonly kind: SaveKind<S>;
  readonly slot: string;
  /** Frozen; every change replaces it. */
  readonly value: DeepReadonly<Output<S>>;
  /** Whether there are changes that are not stored yet. */
  readonly dirty: boolean;
  /**
   * Changes a draft of the value. What is assigned counts as chosen, also if it equals the default; `reset(object, key)`
   * makes a field follow its default again. Throws without changing anything if the result does not fit the schema.
   */
  edit(change: (draft: DeepMutable<Output<S>>, reset: Reset) => void): void;
  /**
   * Begins anew: everything follows the defaults again, except what `initial` sets. What other devices did before is not
   * added to it.
   */
  resetAll(): void;
  /** Calls `listener` after every change. Returns the function that stops it. */
  subscribe(listener: (value: DeepReadonly<Output<S>>) => void): () => void;
  /** After a `CONFLICT`: gives up the changes that are not stored and takes over what is. */
  reload(): Effect.Effect<void, SaveError | PlatformError>;
  /** After a `CONFLICT`: replaces what is stored. It stays in the history. */
  overwrite(): Effect.Effect<void, SaveError | PlatformError>;
  /** Stores what is left and ends the document. If that fails it rejects and stays open. */
  close(): Effect.Effect<void, SaveError | PlatformError>;
}

interface Opened<T> {
  readonly result: LoadResult<T>;
  readonly sparse: Sparse | undefined;
  readonly rev: number;
  readonly rewinds: boolean;
}

/** Opens a slot for changes and autosave. An empty slot starts with the defaults. */
export const openDoc = Effect.fn("SaveDoc.openDoc")(function* <S extends Schema>(
  store: SaveStore,
  kind: SaveKind<S>,
  ...[options]: Record<never, never> extends Input<S>
    ? [options?: OpenOptions<S>]
    : [options: OpenOptions<S>]
): Effect.fn.Return<SaveDoc<S>, SaveError | PlatformError> {
  const {
    initial = {},
    slot = "main",
    ...rest
  } = (options ?? {}) as DocOptions<Output<S>> & {
    readonly initial?: Input<S>;
  };
  const si = storeInternal(store);
  const ki = kindInternal(kind);
  const where = si.where(kind, slot);
  const loaded = yield* si.open(kind, slot);

  const changed = new Emitter<DeepReadonly<Output<S>>>();
  let current!: DeepReadonly<Output<S>>;
  let sparse!: Sparse;
  let base!: {
    readonly rev: number;
    readonly damaged: boolean;
    readonly rewinds: boolean;
  };
  /** What an empty slot began with. */
  let begun: Sparse | undefined;
  let overwriting = false;
  let ended = false;
  let edits = 0;
  let stored = 0;
  let reset = 0;

  const isDirty = () => edits !== stored;
  const isAnew = () => reset > stored;
  const startData = (): Sparse => ki.encode(initial as Input<S>, where);
  const begin = (): Sparse => {
    begun = startData();
    return begun;
  };

  const show = (next: Sparse): void => {
    const checked = ki.check(next, where);
    sparse = checked.sparse;
    current = freeze(checked.value);
    changed.emit(current);
  };

  const apply = (next: Sparse, anew = false): void => {
    if (ended) throw saveError("CLOSED", where, "the document was closed");
    const checked = ki.check(next, where);
    sparse = checked.sparse;
    current = freeze(checked.value);
    edits++;
    if (anew) reset = edits;
    si.schedule();
    changed.emit(current);
  };

  const adopt = ({ result, sparse: foundSparse, rev, rewinds }: Opened<Output<S>>): void => {
    const repaired = result.status === "repaired";
    if (result.status === "unreadable") throw result.error;
    if (result.status === "newer") {
      const message = `version ${result.info.version} is newer than this game, which reads up to ${kind.version}`;
      throw saveError("NEWER", where, message);
    }
    if (repaired && !rest.repair) {
      const list = result.changes.map(({ path, problem }) => `${path || "the save"}: ${problem}`);
      throw saveError("DAMAGED", where, `it needs a repair: ${list.join("; ")}`);
    }
    const checked = ki.check(foundSparse ?? begin(), where);
    sparse = checked.sparse;
    current = freeze(checked.value);
    base = { rev, damaged: repaired, rewinds };
    // A repair is stored like a change.
    stored = edits;
    if (repaired) edits++;
  };

  const detailsOf = (value: unknown): SaveDetails | undefined => {
    const { describe } = rest;
    // What a slot list shows must not keep the progress from being stored.
    try {
      const raw = describe?.(value as DeepReadonly<Output<S>>);
      if (!raw) return undefined;
      const degraded = degradeDetails(raw);
      if (degraded.problem !== undefined) {
        const note =
          degraded.dropped === "thumbnail"
            ? `stored without the thumbnail: ${degraded.problem}`
            : `stored without details: ${degraded.problem}`;
        si.report(saveError("INVALID", where, note));
      }
      return degraded.dropped === "details" ? undefined : degraded.details;
    } catch (error) {
      si.report(error);
      return undefined;
    }
  };

  const makeChange = (time: number): Change => {
    const snapshotEdits = edits;
    return {
      kind,
      slot,
      expect: overwriting ? "any" : base.rev,
      from: base.rev,
      damaged: base.damaged,
      rewinds: base.rewinds,
      anew: isAnew(),
      start: begun && ki.start(begun),
      content: {
        version: kind.version,
        time,
        label: "",
        ...detailsOf(current),
        ...sparse,
      },
      done: (rev) => {
        base = { rev, damaged: false, rewinds: false };
        overwriting = false;
        stored = snapshotEdits;
        if (isDirty() && !ended) si.schedule();
      },
    };
  };

  const discard = (): void => {
    ended = true;
    changed.clear();
  };

  const pending: Pending = {
    get dirty() {
      return isDirty();
    },
    kind,
    slot,
    get edits() {
      return edits;
    },
    follow(before, rev, storedSparse, rebase) {
      const dirty = isDirty();
      if (dirty && base.rev !== before) return false;
      const next = dirty ? (isAnew() ? undefined : rebase(sparse)) : (storedSparse ?? begin());
      // Changes that do not go together with it are stored in its place, and the next sync asks which one to keep.
      base = { rev, damaged: false, rewinds: next === undefined };
      if (next) show(next);
      return true;
    },
    deleted(atEdits) {
      base = { rev: 0, damaged: false, rewinds: false };
      if (edits !== atEdits) return;
      stored = atEdits;
      show(begin());
    },
    details: detailsOf,
    take(time) {
      return isDirty() ? makeChange(time) : undefined;
    },
    rescue(rev, time) {
      return base.rev === rev ? { ...makeChange(time), damaged: true } : undefined;
    },
    adoptRestored(reopened) {
      overwriting = false;
      adopt(reopened as Opened<Output<S>>);
      changed.emit(current);
    },
    discard,
  };

  yield* Effect.try({
    try: () => adopt(loaded),
    catch: (error) => {
      if (error instanceof SaveError) return error;
      throw error;
    },
  });
  const detach = si.attach(pending);
  if (isDirty()) si.schedule();

  const doc: SaveDoc<S> = {
    kind,
    slot,
    get value() {
      return current;
    },
    get dirty() {
      return isDirty();
    },
    edit(change) {
      let next: Sparse;
      try {
        next = editSparse(kind.schema, sparse, current as Output<S>, change);
      } catch (cause) {
        if (!(cause instanceof NotJsonError)) throw cause;
        throw saveError("INVALID", where, cause.message, cause);
      }
      apply(next);
    },
    resetAll() {
      apply(startData(), true);
    },
    subscribe(listener) {
      return changed.on(listener);
    },
    reload: Effect.fn("SaveDoc.reload")(function* () {
      const reopened = yield* si.open(kind, slot);
      yield* Effect.try({
        try: () => adopt(reopened),
        catch: (error) => {
          if (error instanceof SaveError) return error;
          throw error;
        },
      });
      changed.emit(current);
    }),
    overwrite: Effect.fn("SaveDoc.overwrite")(function* () {
      overwriting = true;
      edits++;
      yield* si.flushSlot(kind, slot);
    }),
    close: Effect.fn("SaveDoc.close")(function* () {
      // Again for what was changed while storing.
      while (isDirty()) {
        yield* si.flushSlot(kind, slot);
      }
      discard();
      detach();
    }),
  };

  registerDoc(doc, pending);
  return doc;
});
