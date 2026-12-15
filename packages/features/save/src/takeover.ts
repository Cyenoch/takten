import type { PlatformError } from "@takten/platform";
import { Effect, Schema as EffectSchema } from "effect";

import {
  agreedSchema,
  bodyOf,
  equal,
  forgetState,
  goOn,
  randomId,
  readAgreed,
  readDevice,
  readState,
  replaceWith,
  unite,
  writeState,
  type Out,
  type Side,
  type SyncChoice,
} from "./cloud";
import { withSameDefaults } from "./defaults";
import { SaveError } from "./errors";
import { TAKEN, cloudSlot, kindInternal, storeInternal, type Change } from "./internal";
import { same } from "./json";
import { defineSave, type SaveKind } from "./kind";
import type { Schema } from "./parse";
import type { SaveStore } from "./store";

export type TakeOverSide = "from" | "to";

export type TakeOverResult<T> =
  /** All of it is in `to`, and the slot in `from` is empty. Also if there was nothing to take over. */
  | { readonly status: "done" }
  | {
      /** Nothing was decided. `paths` and `choose` are those of a sync. */
      readonly status: "choose";
      readonly from: SyncChoice<T>;
      readonly to: SyncChoice<T>;
      readonly paths: readonly string[];
      /**
       * The answer counts for what was shown, and what was done in `to` since is added to it. Asks again if that does not
       * go together or the guest's save has changed.
       */
      choose(side: TakeOverSide): Effect.Effect<TakeOverResult<T>, SaveError | PlatformError>;
    }
  /** One of them was written by a newer version of the game. Neither was touched. */
  | { readonly status: "newer" }
  /** One of them is damaged or needs a repair. Neither was touched; `load` it and `acceptRepair`. */
  | { readonly status: "unreadable"; readonly side: TakeOverSide; readonly error: SaveError };

export interface TakeOverOptions {
  /** The profile that was played without an account. No document of the slot may be open in it. */
  readonly from: SaveStore;
  readonly to: SaveStore;
  /** Default `"main"`. */
  readonly slot?: string;
}

/**
 * Kept in `to` until the slot in `from` is empty. If the game is killed in between and the guest even plays on, the next
 * try only adds what is new.
 */
function defineNote() {
  const schema = EffectSchema.Struct({
    from: EffectSchema.String,
    save: agreedSchema(),
    /** Of the guest's slot, see `SlotRecord`. */
    begun: EffectSchema.optional(EffectSchema.Int),
  });
  return defineSave(TAKEN.name, TAKEN.version, schema, TAKEN);
}
const Note = /* @__PURE__ */ defineNote();

interface Decision<T> {
  readonly side: TakeOverSide;
  readonly from: number;
  readonly to: number;
  /** What was shown of `to`, and what was known about it then. */
  readonly there: Side<T> | undefined;
  readonly rewound: number | undefined;
  readonly begun: number | undefined;
  readonly note: unknown;
}

/**
 * Brings what a guest has earned into the player's own profile, by the rules of `mergeWith`, as on the first sync of a
 * device. Works with and without a connection, before and after a sync of `to`. What was replaced is in the history of
 * `to`, the guest's save in that of `from`.
 */
export const takeOver = Effect.fn("SaveStore.takeOver")(function* <S extends Schema>(
  kind: SaveKind<S>,
  { from, to, slot = "main" }: TakeOverOptions,
): Effect.fn.Return<TakeOverResult<Out<S>>, SaveError | PlatformError> {
  const fromSi = storeInternal(from);
  if (from.profile === to.profile) {
    throw new Error(`[save] "${from.profile}" cannot be taken over by itself`);
  }
  if (fromSi.isOpen(kind, slot)) {
    const where = fromSi.where(kind, slot);
    throw new Error(`[save] ${where}: close its documents before it is taken over`);
  }
  return yield* run(kind, from, to, slot, undefined);
});

function run<S extends Schema>(
  kind: SaveKind<S>,
  from: SaveStore,
  to: SaveStore,
  slot: string,
  decision: Decision<Out<S>> | undefined,
): Effect.Effect<TakeOverResult<Out<S>>, SaveError | PlatformError> {
  const fromSi = storeInternal(from);
  const toSi = storeInternal(to);
  return Effect.gen(function* () {
    yield* toSi.flushSlot(kind, slot);
    const guest = yield* fromSi.quietly((read) =>
      Effect.gen(function* () {
        const found = yield* read(kind, slot);
        const known = yield* readState(read, kind, slot);
        const id = known.state?.device ?? randomId();
        const time = yield* fromSi.now();
        const changes =
          found.result.status === "empty" || known.state?.device === id
            ? []
            : [writeState(from, kind, slot, { base: null, ...known.state, device: id }, time)];
        return { result: { found, known, id }, changes };
      }),
    );
    const { found, known, id } = guest;
    const noteSlot = cloudSlot(kind, slot);
    const forgetNote = () =>
      toSi.quietly((read) =>
        Effect.gen(function* () {
          const { result } = yield* read(Note, noteSlot);
          const note: Change = { kind: Note, slot: noteSlot, expect: "any" };
          return { result: undefined, changes: result.status === "empty" ? [] : [note] };
        }),
      );
    if (found.result.status === "empty") {
      // Killed just before the end the last time.
      yield* forgetNote();
      return { status: "done" } as const;
    }

    const result = yield* toSi.quietly((read) =>
      Effect.gen(function* () {
        const account = yield* read(kind, slot);
        const { result: noted } = yield* read(Note, noteSlot);
        const now = yield* toSi.now();
        const stop = (res: TakeOverResult<Out<S>>) => ({ result: res, changes: [] as Change[] });
        return withSameDefaults(() => {
          if (found.result.status === "newer" || account.result.status === "newer") {
            return stop({ status: "newer" });
          }
          const here = readDevice(kind, found, fromSi.where(kind, slot));
          const there = readDevice(kind, account, toSi.where(kind, slot));
          if (here instanceof SaveError) {
            return stop({ status: "unreadable", side: "from", error: here });
          }
          if (there instanceof SaveError) {
            return stop({ status: "unreadable", side: "to", error: there });
          }

          const taken =
            noted.status === "ok" && noted.value.from === id && noted.value.begun === found.begun
              ? noted
              : undefined;
          const note = taken?.value.save;
          const ancestor = there && (note ?? known.state?.start);
          const base = ancestor && readAgreed(kind, ancestor);
          const lost =
            there !== undefined &&
            (known.lost ||
              (noted.status !== "ok" && noted.status !== "empty") ||
              found.rewound !== undefined ||
              // What was taken over may be gone again, e.g. because the account was repaired.
              (taken !== undefined && (account.rewound ?? 0) > taken.info.rev) ||
              (ancestor !== undefined && !base));
          const where = toSi.where(kind, slot);
          const uniteWith = (acc: typeof there, side: TakeOverSide | undefined) =>
            unite(
              kind,
              where,
              { base, start: undefined, here, there: acc },
              side && (side === "from" ? "device" : "cloud"),
              { lost, apart: false },
            );
          const about = decision?.from === found.rev ? decision : undefined;
          const unchanged = about?.to === account.rev;
          const played =
            about?.there &&
            there &&
            !unchanged &&
            about.rewound === account.rewound &&
            about.begun === account.begun &&
            same(about.note, note)
              ? { from: about.there, to: there }
              : undefined;
          const answered =
            about && played && goOn(kind, where, uniteWith(played.from, about.side), played);
          const side = unchanged ? about?.side : undefined;
          const { next, asks, cuts } = answered ?? uniteWith(there, side);
          if (asks.length > 0 && !answered && !side) {
            return stop({
              status: "choose",
              from: { value: here?.value, info: here?.info },
              to: { value: there?.value, info: there?.info },
              paths: asks,
              choose: (by) =>
                run(kind, from, to, slot, {
                  side: by,
                  from: found.rev,
                  to: account.rev,
                  there,
                  rewound: account.rewound,
                  begun: account.begun,
                  note,
                }),
            });
          }

          const changes: Change[] = [];
          if (here) {
            // Written first: a `rebuild` that finds what was taken over has to find this, too.
            const { data, removed } = here.sparse;
            const save = {
              version: kind.version,
              data,
              removed: removed.map((path) => [...path]),
            };
            const encoded = kindInternal(Note).encode(
              { from: id, save, begun: found.begun },
              toSi.where(Note, noteSlot),
            );
            const content = { version: Note.version, time: now, label: "", ...encoded };
            changes.push({ kind: Note, slot: noteSlot, expect: "any", content });
          }
          if (here && next && !equal(next.sparse, there?.sparse)) {
            const body = bodyOf(to, kind, slot, next, now);
            // So that the first sync of the account merges it like a save that was begun in it.
            const start = known.state?.start && readAgreed(kind, known.state.start);
            // Where it comes from is not known, so the first sync must not merge it.
            const rewinds = !there && found.rewound !== undefined;
            const replaced = replaceWith(to, kind, slot, account, there, body);
            changes.push({ ...replaced, start, rewinds, anew: cuts });
          }
          return { result: { status: "done" } as const, changes };
        });
      }),
    );
    if (result.status !== "done") return result;

    yield* fromSi.quietly(() =>
      Effect.succeed({
        result: undefined,
        changes: [
          // Kept in the history, as when the cloud deletes a save.
          { kind, slot, expect: found.rev, rebase: () => undefined, forget: true },
          forgetState(kind, slot),
        ],
      }),
    );
    yield* forgetNote();
    return result;
  });
}
