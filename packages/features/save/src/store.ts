import { PlatformError, utf8Length } from "@takten/platform";
import { Cause, Clock, Duration, Effect, Fiber, FiberSet, Iterable, type Scope } from "effect";

import { withSameDefaults } from "./defaults";
import {
  DualRecord,
  exclusively,
  prepareRecord,
  withStorageLock,
  type Copies,
  type Directory,
  type Entry,
  type SaveDetails,
  type SaveHost,
  type SaveMeta,
  type SlotRecord,
} from "./directory";
import { SaveError, saveError } from "./errors";
import {
  CLOUD_STATE,
  TAKEN,
  cloudSlot,
  docInternal,
  kindInternal,
  registerStore,
  type Change,
  type Found,
  type KindMeta,
  type Pending,
  type ReadData,
  type ReadSlot,
  type StoreInternal,
} from "./internal";
import { isObject, same } from "./json";
import type { SaveKind } from "./kind";
import type { Input, Output, Schema, SparseInput } from "./parse";
import {
  matchesChunks,
  readChunks,
  removeChunks,
  splitChunks,
  writeChunks,
  type Compression,
  type StagedChunks,
} from "./payload";
import { CHANGED_TEXT, type SaveChange } from "./repair";
import {
  cleanDetails,
  metaOf,
  problemOfDetails,
  readBody,
  seal,
  unseal,
  type SaveBody,
  type Sealed,
} from "./text";
import type { SaveDoc } from "./doc";

export interface SaveInfo extends SaveMeta {
  readonly slot: string;
  /** Bytes in storage, as UTF-8. */
  readonly size: number;
}

export interface HistoryInfo extends SaveInfo {
  /** The original of a save that was repaired: `export` returns it, `restore` refuses it. */
  readonly damaged: boolean;
}

/** What is in a slot. Loading never writes: a migrated or repaired save is stored when the game saves or agrees. */
export type LoadResult<T> =
  | { readonly status: "empty" }
  | { readonly status: "ok"; readonly value: T; readonly info: SaveInfo }
  | { readonly status: "migrated"; readonly value: T; readonly info: SaveInfo }
  | {
      /** What the save would be after a repair. Ask the player or call `acceptRepair`. */
      readonly status: "repaired";
      readonly value: T;
      /** Of the version the value comes from, which may be an older one. */
      readonly info: SaveInfo;
      readonly changes: readonly SaveChange[];
    }
  | { readonly status: "unreadable"; readonly info: SaveInfo; readonly error: SaveError }
  /** Written by a newer version of the game. Saving to the slot is refused. */
  | { readonly status: "newer"; readonly info: SaveInfo };

export interface StoreOptions {
  /** Milliseconds since 1970. Defaults to Effect `Clock.currentTimeMillis` (works with `TestClock`). */
  readonly now?: () => number;
  /** Told when storing in the background fails. The changes are kept and stored with the next ones. */
  readonly onError: (error: unknown) => void;
  /** Milliseconds from a document's first change until it is stored. Default 1000 (`0` flushes synchronously in-place). */
  readonly autosaveDelay?: number;
  /** Uses deterministic monotonic counters instead of `Math.random()` during directory rebuilds (enabled in sandboxes). */
  readonly deterministic?: boolean;
  readonly compression?: Compression;
  /**
   * Signs the text of a save, e.g. with an HMAC. A save without the right signature counts as changed: `load` proposes
   * it as `repaired` with a note, `import` and `restore` refuse it.
   */
  readonly sign?: (text: string) => string | Effect.Effect<string>;
  /**
   * Takes saves without any signature, for an update that adds `sign` to a game players already have. They are signed
   * when they are stored again. As long as this is on, leaving out the signature is a way around it.
   */
  readonly acceptUnsigned?: boolean;
}

export interface SaveOptions extends SaveDetails {
  /** Also replaces a save this store has not seen. Never one of a newer game. */
  readonly overwrite?: boolean;
}

export interface DeleteOptions {
  /** Also deletes a save this store has not seen, or one of a newer game. */
  readonly overwrite?: boolean;
}

/** Changes that are stored together or not at all. */
export interface Transaction {
  save<S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    data: Input<S> | SparseInput<Input<S>>,
    options?: SaveOptions,
  ): void;
  begin<S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    data: Input<S> | SparseInput<Input<S>>,
    options?: SaveOptions,
  ): void;
  delete(kind: KindMeta, slot: string, options?: DeleteOptions): void;
  /** Includes what was changed in a document of this store. */
  doc<S extends Schema>(doc: SaveDoc<S>): void;
}

/** Everything one player (or the device) has stored. Nothing is shared between profiles. */
export interface SaveStore {
  readonly profile: string;
  save<S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    data: Input<S> | SparseInput<Input<S>>,
    options?: SaveOptions,
  ): Effect.Effect<void, SaveError | PlatformError>;
  begin<S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    data: Input<S> | SparseInput<Input<S>>,
    options?: SaveOptions,
  ): Effect.Effect<void, SaveError | PlatformError>;
  write(build: (tx: Transaction) => void): Effect.Effect<void, SaveError | PlatformError>;
  /**
   * Reports per-slot outcomes in `LoadResult`. Fails with `CORRUPT` if the committed directory cannot be determined,
   * `NEWER` for an unsupported directory layout, or `PlatformError` for host I/O failures.
   */
  load<S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
  ): Effect.Effect<LoadResult<Output<S>>, SaveError | PlatformError>;
  acceptRepair<S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
  ): Effect.Effect<LoadResult<Output<S>>, SaveError | PlatformError>;
  list(kind: KindMeta): Effect.Effect<SaveInfo[], SaveError | PlatformError>;
  delete(
    kind: KindMeta,
    slot: string,
    options?: DeleteOptions,
  ): Effect.Effect<void, SaveError | PlatformError>;
  copy(
    kind: KindMeta,
    from: string,
    to: string,
    options?: SaveOptions,
  ): Effect.Effect<void, SaveError | PlatformError>;
  history(kind: KindMeta, slot: string): Effect.Effect<HistoryInfo[], SaveError | PlatformError>;
  restore<S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    rev: number,
  ): Effect.Effect<void, SaveError | PlatformError>;
  export(
    kind: KindMeta,
    slot: string,
    rev?: number,
  ): Effect.Effect<string, SaveError | PlatformError>;
  import<S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    text: string,
    options?: SaveOptions,
  ): Effect.Effect<void, SaveError | PlatformError>;
  flush(): Effect.Effect<void, SaveError | PlatformError>;
  close(): Effect.Effect<void, SaveError | PlatformError>;
  deleteAll(): Effect.Effect<void, SaveError | PlatformError>;
  /**
   * Salvages the highest intact payload revision independently per slot. An occupied slot without a usable
   * revision stays unreadable or newer until explicitly recovered or reset. Supply the complete inventory,
   * including slots unavailable through `list`. Omitted payloads become unindexed and may be overwritten.
   * Rebuild discards directory-only metadata, including tombstones, deletion boundaries, and restore order.
   */
  rebuild(
    slots: readonly { readonly kind: KindMeta; readonly slot: string }[],
  ): Effect.Effect<void, SaveError | PlatformError>;
}

/** What is known about the save a change replaces. */
interface Seen {
  readonly rev: number;
  readonly damaged: boolean;
  /** Something was lost, so that whatever goes on from it rewinds. */
  readonly rewinds: boolean;
  /** The game has seen it in a list and never read it, so a save over it does not go on from it. */
  readonly listed?: boolean;
}
const UNSEEN: Seen = { rev: 0, damaged: false, rewinds: false };

const PROFILES = "save/profiles";
/** More than a slot ever uses: 20 versions in the history, the current one, damaged ones, and what a write replaces. */
const MAX_PAYLOADS = 32;
const KEPT_DAMAGED = 2;

function storageReasonOf(error: unknown): "quota" | "item-too-large" | "io" | undefined {
  if (error instanceof PlatformError && error.reason !== undefined) return error.reason;
  if (error instanceof Error && error.cause !== undefined && error.cause !== error) {
    return storageReasonOf(error.cause);
  }
  return undefined;
}

/** Single-key size limit (e.g. WeChat 1 MB per key) — must never trigger `dropOldest`. */
export function isItemTooLarge(error: unknown): boolean {
  const reason = storageReasonOf(error);
  if (reason !== undefined) return reason === "item-too-large";
  const { name, message } = error instanceof Error ? error : { name: "", message: String(error) };
  if (
    /item max length|max key length|single.*limit|data size exceed|exceed.*item/i.test(
      `${name} ${message}`,
    )
  ) {
    return true;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  return cause !== undefined && cause !== error && isItemTooLarge(cause);
}

/** Total storage quota exhausted — safe to drop oldest history and retry. */
export function isFull(error: unknown): boolean {
  if (isItemTooLarge(error)) return false;
  const reason = storageReasonOf(error);
  if (reason !== undefined) return reason === "quota";
  const { name, message } = error instanceof Error ? error : { name: "", message: String(error) };
  if (
    /quota|exceed storage max size|storage.*limit.*exceed|storage is full|no space/i.test(
      `${name} ${message}`,
    )
  ) {
    return true;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  return cause !== undefined && cause !== error && isFull(cause);
}

const entriesOf = (slot: SlotRecord | undefined): Entry[] =>
  slot ? [...(slot.current ? [slot.current] : []), ...slot.history, ...slot.damaged] : [];

const referencedEntries = (copies: Copies<Directory>, key: string) =>
  [copies.newest.content[key], copies.older?.content[key]].flatMap(entriesOf);

function referencedChunks(copies: Copies<Directory>, key: string, at: number): number {
  let count = 0;
  for (const entry of referencedEntries(copies, key)) {
    if (entry.at === at) count = Math.max(count, entry.chunks);
  }
  return count;
}

const EMPTY_SLOT: SlotRecord = { top: 0, history: [], damaged: [] };
const isReservation = (slot: SlotRecord) => slot.top === 0 && same(slot, EMPTY_SLOT);

interface PreparedPayload extends StagedChunks {
  readonly key: string;
  readonly at: number;
}

const profileList = (host: SaveHost) =>
  new DualRecord<readonly string[]>(host.storage, PROFILES, "profile list", []);

/** Every profile that has stored something. */
export const listProfiles = Effect.fn("SaveStore.listProfiles")(function* (
  host: SaveHost,
): Effect.fn.Return<readonly string[], SaveError | PlatformError> {
  return yield* exclusively(
    host,
    profileList(host)
      .read()
      .pipe(Effect.map((copies) => copies.newest.content)),
  );
});

function infoOf(slot: string, entry: Entry): SaveInfo {
  return { slot, size: entry.size, ...metaOf(entry) };
}

function withoutThumbnail({ thumbnail: _thumbnail, ...entry }: Entry): Entry {
  return entry;
}

/**
 * Opens what one profile has stored: `"device"` for settings, the player's id for progress and runs. Open one store per
 * profile and close it (or its `Scope`) when the player leaves.
 */
export const openSaves = Effect.fn("SaveStore.openSaves")(function* (
  host: SaveHost,
  profile: string,
  options: StoreOptions,
): Effect.fn.Return<SaveStore, never, Scope.Scope> {
  if (profile === "") throw new Error("[save] a profile needs a name");

  const root = `save/p/${encodeURIComponent(profile)}`;
  const { storage } = host;
  const directory = new DualRecord<Directory>(storage, `${root}/dir`, profile, {});
  const seen = new Map<string, Seen>();
  const docs = new Set<Pending>();
  const runBg = yield* FiberSet.makeRuntime();
  let autosaveFiber: Fiber.Fiber<void, never> | undefined;
  let flushingSync = false;
  let rebuildNonce = 0;
  let closed = false;
  let deletingAll = false;

  const nowEffect: Effect.Effect<number> = options.now
    ? Effect.sync(options.now)
    : Clock.currentTimeMillis;

  const where = (kind: Pick<KindMeta, "name">, slot: string): string =>
    `${profile}/${kind.name}/${slot}`;

  const keyOf = (kind: Pick<KindMeta, "name">, slot: string): string => {
    if (slot === "") throw new Error(`[save] a slot of "${kind.name}" needs a name`);
    return `${encodeURIComponent(kind.name)}/${encodeURIComponent(slot)}`;
  };

  const payloadPrefix = `${root}/s/`;
  const payloadKey = (slotKey: string, at: number): string => `${payloadPrefix}${slotKey}/${at}`;

  /** Shared storage can also contain unrelated keys under the same prefix. */
  const profileChunks = (keys: readonly string[]) => {
    const chunks: { key: string; index: number }[] = [];
    for (const key of keys) {
      if (!key.startsWith(payloadPrefix)) continue;
      const [kind, slot, payload, chunk] = key.slice(payloadPrefix.length).split("/");
      if (!kind || !slot) continue;
      const at = Number(payload);
      const index = Number(chunk);
      if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(index) || index < 0)
        continue;
      try {
        const slotKey = keyOf({ name: decodeURIComponent(kind) }, decodeURIComponent(slot));
        if (key === `${payloadKey(slotKey, at)}/${index}`) chunks.push({ key, index });
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
      }
    }
    // Like removeChunks, leave a contiguous prefix of each payload after any interruption.
    return chunks.sort((a, b) => b.index - a.index);
  };

  const seenOf = (kind: KindMeta, slot: string): Seen => seen.get(keyOf(kind, slot)) ?? UNSEEN;

  const docsOf = (kind: Pick<KindMeta, "name">, slot: string): Pending[] =>
    [...docs].filter((doc) => doc.kind.name === kind.name && doc.slot === slot);

  const readCopies = (previous?: Copies<Directory>) =>
    directory.read(previous).pipe(
      Effect.flatMap((copies) => {
        const { newest, sibling } = copies;
        if (newest.mirrored !== false || sibling === "intact") return Effect.succeed(copies);
        const initialDirectory = newest.key.endsWith("/0") && newest.generation === 0;
        if (sibling === "missing" && initialDirectory) return Effect.succeed(copies);
        return Effect.fail(
          saveError(
            "CORRUPT",
            profile,
            `the sibling of legacy directory ${newest.key} is ${sibling}`,
          ),
        );
      }),
    );

  const readDirectory = readCopies();

  const confirmDirectory = Effect.fnUntraced(function* (previous: Copies<Directory>) {
    const live = yield* readCopies(previous);
    if (live.newest.text !== previous.newest.text) {
      return yield* saveError(
        "CONFLICT",
        profile,
        "the directory changed while preparing the save",
      );
    }
    return live;
  });

  const slotOf = (
    kind: KindMeta,
    slot: string,
  ): Effect.Effect<SlotRecord | undefined, SaveError | PlatformError> =>
    readDirectory.pipe(Effect.map((copies) => copies.newest.content[keyOf(kind, slot)]));

  type StoreOperation<T> = Effect.Effect<T, SaveError | PlatformError>;
  const withStore = <T>(task: (locked: boolean) => StoreOperation<T>): StoreOperation<T> =>
    withStorageLock(host, (locked) =>
      Effect.suspend(() => {
        // Checked when its turn comes: what was waiting behind `deleteAll` must not store anything again.
        if (closed) return Effect.fail(saveError("CLOSED", profile, "the store was closed"));
        return task(locked);
      }),
    );

  const run = <T>(task: StoreOperation<T>): StoreOperation<T> => withStore(() => task);

  const cancelAutosaveSync = (): void => {
    const pending = autosaveFiber;
    autosaveFiber = undefined;
    pending?.interruptUnsafe();
  };

  const stopAutosave = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      const pending = autosaveFiber;
      autosaveFiber = undefined;
      return pending ? Fiber.interrupt(pending) : Effect.void;
    });

  let stopListening: (() => void) | undefined;

  const end = (): void => {
    closed = true;
    const pending = autosaveFiber;
    autosaveFiber = undefined;
    if (pending) runBg(Fiber.interrupt(pending));
    stopListening?.();
    stopListening = undefined;
    for (const doc of docs) doc.discard();
    docs.clear();
  };

  const reportFailure = (error: unknown): Effect.Effect<void> =>
    Effect.suspend(() => {
      try {
        options.onError(error);
        return Effect.void;
      } catch (reporterError) {
        return Effect.failCause(Cause.combine(Cause.die(error), Cause.die(reporterError)));
      }
    });

  const signText = (json: string): Effect.Effect<string | undefined> => {
    const { sign } = options;
    if (!sign) return Effect.succeed(undefined);
    const out = sign(json);
    return Effect.isEffect(out) ? out : Effect.succeed(out);
  };

  const genuine = (
    { intact, json, signature }: Sealed,
    unsigned = options.acceptUnsigned === true,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const { sign } = options;
      if (!intact || !sign) return intact;
      if (signature === undefined) return unsigned;
      return signature === (yield* signText(json));
    });

  const encode = (text: string) => {
    const { compression } = options;
    return compression ? `${compression.name}:${compression.compress(text)}` : text;
  };

  /** Removes the compression; undefined if the text is damaged. */
  const expand = (raw: string, place: string): Effect.Effect<string | undefined, SaveError> =>
    Effect.suspend(() => {
      if (raw.startsWith("{")) return Effect.succeed(raw);
      const colon = raw.indexOf(":");
      if (colon <= 0) return Effect.succeed(undefined);
      const name = raw.slice(0, colon);
      const { compression } = options;
      if (compression?.name !== name) {
        // Damaged text has no name worth mentioning.
        if (!/^[\w-]{1,32}$/.test(name)) return Effect.succeed(undefined);
        return Effect.fail(
          saveError("CODEC", place, `open the store with the compression "${name}" to read it`),
        );
      }
      try {
        return Effect.succeed(compression.decompress(raw.slice(colon + 1)));
      } catch {
        return Effect.succeed(undefined);
      }
    });

  const expandForRecovery = (raw: string, place: string) =>
    expand(raw, place).pipe(
      Effect.catchTag("SaveError", (error) =>
        error.code === "CODEC" ? Effect.succeed(undefined) : Effect.fail(error),
      ),
    );

  // Before publication there is no directory count. A codec may accept a truncated
  // stream (e.g. missing padding), so require the exact stored representation too.
  const isComplete = Effect.fnUntraced(function* (raw: string) {
    const text = yield* expandForRecovery(raw, profile);
    return (
      text !== undefined && unseal(text)?.intact === true && (text === raw || encode(text) === raw)
    );
  });

  const readEntry = (
    kind: KindMeta,
    slot: string,
    entry: Entry,
  ): Effect.Effect<
    { readonly body?: { readonly content: SaveBody; readonly intact: boolean } },
    SaveError | PlatformError
  > =>
    Effect.gen(function* () {
      if (entry.unreadable) return {};
      const key = payloadKey(keyOf(kind, slot), entry.at);
      const raw = yield* readChunks(storage, key, entry.chunks);
      const text = raw === undefined ? undefined : yield* expand(raw, where(kind, slot));
      const sealed = text === undefined ? undefined : unseal(text);
      const content = readBody(sealed?.body);
      if (!sealed || content?.save !== kind.name) return {};
      // Intact, but not what the directory means: the number was used again.
      if (sealed.intact && sealed.hash !== entry.hash) return {};
      return { body: { content, intact: yield* genuine(sealed) } };
    });

  const readData = <S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    entry: Entry,
  ): Effect.Effect<ReadData<Output<S>>, SaveError | PlatformError> =>
    Effect.gen(function* () {
      const { body } = yield* readEntry(kind, slot, entry);
      if (!body) return { ok: false, code: "CORRUPT", message: "the stored text is damaged" };
      const read = kindInternal(kind).read(entry.version, body.content, true);
      if (!read.ok || body.intact) return read;
      return { ...read, changes: [CHANGED_TEXT, ...read.changes] };
    });

  const examineRecord = <S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
    record: SlotRecord | undefined,
  ): Effect.Effect<
    Omit<Found<Output<S>> & Seen, "rewound" | "begun" | "rewinds">,
    SaveError | PlatformError
  > =>
    Effect.gen(function* () {
      const current = record?.current;
      const rev = current?.rev ?? 0;
      if (!current) return { result: { status: "empty" }, sparse: undefined, rev, damaged: false };
      const info = infoOf(slot, current);
      if (current.version > kind.version) {
        return { result: { status: "newer", info }, sparse: undefined, rev, damaged: false };
      }
      if (current.unreadable) {
        const error = saveError(
          "CORRUPT",
          where(kind, slot),
          "rebuild found an unreadable payload",
        );
        return {
          result: { status: "unreadable", info, error },
          sparse: undefined,
          rev,
          damaged: true,
        };
      }

      const read = yield* readData(kind, slot, current).pipe(
        Effect.catchTag("SaveError", (error) =>
          error.code === "CODEC" ? Effect.succeed(error) : Effect.fail(error),
        ),
      );
      if (read instanceof SaveError) {
        return {
          result: { status: "unreadable", info, error: read },
          sparse: undefined,
          rev,
          damaged: false,
        };
      }
      if (read.ok && read.changes.length === 0) {
        const status = current.version === kind.version ? "ok" : "migrated";
        return {
          result: { status, value: read.value, info },
          sparse: read.sparse,
          rev,
          damaged: false,
        };
      }
      if (read.ok) {
        const { value, changes, sparse } = read;
        return {
          result: { status: "repaired", value, info, changes },
          sparse,
          rev,
          damaged: true,
        };
      }
      const error = saveError(read.code, where(kind, slot), read.message, read.cause);
      // Anything else is a mistake in the game, which an older save would only hide.
      const damaged = read.code === "CORRUPT" || read.code === "INVALID";
      if (damaged) {
        for (const entry of record.history) {
          const older = yield* readData(kind, slot, entry).pipe(
            Effect.catchTag("SaveError", (e) =>
              e.code === "CODEC"
                ? Effect.succeed({ ok: false, code: "CODEC", message: e.detail } as const)
                : Effect.fail(e),
            ),
          );
          if (!older.ok || older.changes.includes(CHANGED_TEXT)) continue;
          const { value, sparse } = older;
          const lost = { path: "", problem: read.message, action: "older" } as const;
          const changes = [lost, ...older.changes];
          return {
            result: { status: "repaired", value, info: infoOf(slot, entry), changes },
            sparse,
            rev,
            damaged,
          };
        }
      }
      return { result: { status: "unreadable", info, error }, sparse: undefined, rev, damaged };
    });

  const examine = <S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
  ): Effect.Effect<Found<Output<S>> & Seen, SaveError | PlatformError> =>
    Effect.gen(function* () {
      const record = yield* slotOf(kind, slot);
      const found = yield* examineRecord(kind, slot, record);
      const { result, damaged } = found;
      // A repair that only follows a changed schema is the same for every copy of the save, so it loses nothing.
      const rewinds =
        result.status === "repaired"
          ? result.changes.some(({ action }) => action === "kept" || action === "older")
          : result.status === "unreadable" && damaged;
      return { ...found, rewinds, rewound: record?.rewound, begun: record?.begun };
    });

  /** Reads a slot for the game, which from now on may replace it. */
  const look = <S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
  ): Effect.Effect<Found<Output<S>> & Seen, SaveError | PlatformError> =>
    Effect.gen(function* () {
      const found = yield* examine(kind, slot);
      const { rev, damaged, rewinds } = found;
      seen.set(keyOf(kind, slot), { rev, damaged, rewinds });
      return found;
    });

  const refusal = (
    { kind, slot, expect, content, restore, rebase }: Change,
    current: Entry | undefined,
  ): SaveError | undefined => {
    const place = where(kind, slot);
    const deletes = content === undefined && restore === undefined;
    if (current && current.version > kind.version && !(deletes && expect === "any")) {
      const message = `version ${current.version} of a newer game is not replaced by version ${kind.version}`;
      return saveError("NEWER", place, message);
    }
    if (current?.unreadable && !deletes && expect !== "any" && !rebase) {
      return saveError(
        "DAMAGED",
        place,
        "rebuild found an unreadable payload; delete it or pass `overwrite`",
      );
    }
    const stored = current?.rev ?? 0;
    if (expect !== "any" && expect !== stored) {
      const message =
        expect === 0
          ? "the slot is in use; load or list it first, or pass `overwrite`"
          : "the slot was changed by someone else since it was loaded";
      return saveError("CONFLICT", place, message);
    }
    return undefined;
  };

  const changeProfiles = (
    change: (names: readonly string[]) => readonly string[],
    expected?: Copies<Directory>,
  ): Effect.Effect<void, SaveError | PlatformError> =>
    Effect.gen(function* () {
      const profiles = profileList(host);
      const got = yield* Effect.result(profiles.read());
      if (got._tag === "Success") {
        const list = got.success;
        const names = change(list.newest.content);
        if (!same(names, list.newest.content)) {
          if (expected) yield* confirmDirectory(expected);
          const published = yield* profiles.write(list, names);
          if (published.status === "degraded") return yield* published.error;
        } else if (
          list.newest.mirrored !== undefined &&
          list.older?.generation !== list.newest.generation
        ) {
          yield* profiles.heal(list);
        }
        return;
      }
      const error = got.failure;
      if (!(error instanceof SaveError && error.code === "CORRUPT")) return yield* error;
      // It only names the profiles, so it must not keep anybody from saving.
      options.onError(error);
      if (expected) yield* confirmDirectory(expected);
      const published = yield* profiles.replace(change([]), 1);
      if (published.status === "degraded") return yield* published.error;
    });

  const registerProfile = (expected?: Copies<Directory>): StoreOperation<void> =>
    changeProfiles((names) => (names.includes(profile) ? names : [...names, profile]), expected);

  // Payload numbers can be reused as soon as a directory is published. Check ownership
  // after scanning and between removals, including when a failed batch rolls back.
  const removeUnused = (
    key: string,
    at: number,
    expected?: Copies<Directory>,
    pieces?: { readonly count: number } | Pick<StagedChunks, "staged">,
  ) =>
    removeChunks(storage, payloadKey(key, at), {
      ...pieces,
      isComplete,
      keep: expected && Effect.map(readCopies(expected), (live) => referencedChunks(live, key, at)),
    });

  const sweep = (key: string, top: number, expected?: Copies<Directory>): StoreOperation<void> =>
    Effect.gen(function* () {
      for (let at = 0; at <= top; at++) {
        yield* removeUnused(key, at, expected);
      }
    });

  const collectGarbage = (
    keys: readonly string[],
    before: Copies<Directory>,
    next: Directory,
    expected?: Copies<Directory>,
  ): StoreOperation<void> =>
    Effect.gen(function* () {
      const retired: { key: string; at: number }[] = [];
      for (const key of keys) {
        const slot = next[key];
        if (slot && entriesOf(slot).length === 0) {
          yield* sweep(key, slot.top, expected);
          continue;
        }
        const needed = new Set(entriesOf(slot).map((entry) => entry.at));
        for (const { at, chunks } of referencedEntries(before, key)) {
          if (needed.has(at)) continue;
          if (expected && chunks === 1) retired.push({ key, at });
          else yield* removeUnused(key, at, expected, { count: chunks });
          needed.add(at);
        }
      }
      if (!expected) return;
      // Share a fresh directory read across independent deletes, bounding host I/O in large batches.
      for (const batch of Iterable.chunksOf(retired, 32)) {
        const live = yield* readCopies(expected);
        yield* Effect.forEach(
          batch,
          ({ key, at }) => {
            if (referencedChunks(live, key, at)) return Effect.void;
            return Effect.uninterruptible(storage.remove(`${payloadKey(key, at)}/0`));
          },
          { discard: true, concurrency: "unbounded" },
        );
      }
    });

  const prepareChange = (
    { kind, slot, content, restore, damaged, rewinds, anew, forget, from, rebase }: Change,
    key: string,
    previous: SlotRecord,
    rev: number,
    before: Copies<Directory>,
    payloads: PreparedPayload[],
  ): Effect.Effect<SlotRecord, SaveError | PlatformError> =>
    Effect.gen(function* () {
      const { current } = previous;
      const unseen = from !== undefined && current !== undefined && current.rev !== from;
      const deletes = !content && !restore;
      const begins = current !== undefined && (anew || (deletes && !rebase));
      const record = {
        ...previous,
        ...((rewinds || unseen) && { rewound: rev }),
        ...(begins && { begun: rev }),
      };
      const replaced = current && withoutThumbnail(current);
      const replacedDamaged = damaged || current?.unreadable;
      const originals =
        replaced && replacedDamaged
          ? [replaced, ...record.damaged].slice(0, KEPT_DAMAGED)
          : record.damaged;
      if (restore) {
        const others = record.history.filter((entry) => entry.at !== restore.at);
        const history = replaced && !replacedDamaged ? [replaced, ...others] : others;
        return { ...record, current: { ...restore, rev }, history, damaged: originals };
      }
      if (!content) {
        const { current: _gone, salvageFloor: _released, ...kept } = record;
        const { rewound: _rewound, begun: _begun, ...fresh } = kept;
        const rest = forget ? fresh : kept;
        if (!rebase) return { ...rest, history: [], damaged: [] };
        // What the cloud deletes stays in the history here.
        const history =
          replaced && !replacedDamaged ? [replaced, ...record.history] : record.history;
        return { ...rest, history: history.slice(0, kind.history), damaged: originals };
      }

      const used = new Set(referencedEntries(before, key).map((entry) => entry.at));
      let at = record.salvageFloor ?? 0;
      while (
        used.has(at) ||
        (record.salvageFloor !== undefined &&
          (yield* storage.get(`${payloadKey(key, at)}/0`)) !== null)
      )
        at++;
      const body: SaveBody = { ...content, save: kind.name, rev };
      const meta = metaOf(body);
      const problem = problemOfDetails(meta);
      if (problem !== undefined) return yield* saveError("INVALID", where(kind, slot), problem);
      const json = JSON.stringify(body);
      const { text, hash } = seal(json, yield* signText(json));
      const stored = encode(text);
      const chunks = splitChunks(stored);
      let size = 0;
      for (const chunk of chunks) {
        const bytes = utf8Length(chunk);
        if (storage.maxItemBytes !== undefined && bytes > storage.maxItemBytes) {
          return yield* saveError(
            "TOO_LARGE",
            where(kind, slot),
            "a payload chunk exceeds the host's single-key size limit",
          );
        }
        size += bytes;
      }
      payloads.push({ key, at, chunks });
      const [latest] = record.history;
      const spaced =
        rebase !== undefined ||
        !latest ||
        !current ||
        Math.abs(current.time - latest.time) >= kind.historySpacing;
      const history =
        replaced && !replacedDamaged && spaced ? [replaced, ...record.history] : record.history;
      return {
        ...record,
        top: Math.max(record.top, at + 1),
        current: { ...meta, at, chunks: chunks.length, size, hash },
        history: history.slice(0, kind.history),
        damaged: originals,
      };
    });

  const writeFailure = (cause: SaveError | PlatformError): SaveError | PlatformError => {
    if (cause instanceof SaveError) return cause;
    if (isItemTooLarge(cause)) {
      return saveError(
        "TOO_LARGE",
        profile,
        "a storage entry exceeded the host's single-key size limit",
        cause,
      );
    }
    if (isFull(cause))
      return saveError("FULL", profile, "the storage of this device is full", cause);
    return cause;
  };

  /** Only the directory changes here. A reservation never proves ownership of a payload. */
  const compactSlots = Effect.fnUntraced(function* (old: Directory) {
    let compact: Record<string, SlotRecord> | undefined;
    let occupied = false;
    for (const [key, slot] of Object.entries(old)) {
      if (!isReservation(slot)) continue;
      if (!storage.listKeys) {
        // Opaque stores need the name until the last chunk (chunk zero) is gone.
        const first = yield* Effect.result(storage.get(`${payloadKey(key, 0)}/0`));
        if (first._tag === "Failure") yield* reportFailure(first.failure);
        if (first._tag === "Failure" || first.success !== null) {
          occupied = true;
          continue;
        }
      }
      compact ??= { ...old };
      delete compact[key];
    }
    return { compact, occupied };
  });

  const attempt = (
    changes: readonly Change[],
    locked: boolean,
  ): Effect.Effect<PlatformError | undefined, SaveError | PlatformError> =>
    Effect.gen(function* () {
      const before = yield* readDirectory;
      let copies = before;
      const old = before.newest.content;
      const keys = changes.map(({ kind, slot }) => keyOf(kind, slot));
      if (new Set(keys).size < keys.length) {
        throw new Error(`[save] one write changes the same slot twice: ${keys.join(", ")}`);
      }
      // Validate conflicts, version guards, AND details BEFORE mutating profiles, directory, or chunks.
      for (const [i, change] of changes.entries()) {
        const error = refusal(change, old[keys[i] as string]?.current);
        if (error) return yield* error;
        if (change.content) {
          const problem = problemOfDetails(change.content);
          if (problem !== undefined) {
            return yield* saveError("INVALID", where(change.kind, change.slot), problem);
          }
        }
      }

      const { compact, occupied } = yield* compactSlots(old);
      const next = { ...(compact ?? old) };
      // A partially written batch can still belong to another handle. Defer compaction
      // until publication unless we hold the lock or must register new destinations.
      let index = locked || !occupied ? compact : undefined;
      if (!storage.listKeys) {
        for (const [i, key] of keys.entries()) {
          if (next[key] || !changes[i]?.content) continue;
          index ??= compact ?? { ...old };
          index[key] = EMPTY_SLOT;
        }
      }
      const rev = before.newest.generation + (index ? 2 : 1);
      const payloads: PreparedPayload[] = [];
      for (const [i, change] of changes.entries()) {
        const key = keys[i] as string;
        next[key] = yield* prepareChange(
          change,
          key,
          next[key] ?? EMPTY_SLOT,
          rev,
          before,
          payloads,
        );
      }
      const target = prepareRecord(rev, next);
      if (storage.maxItemBytes !== undefined && utf8Length(target.text) > storage.maxItemBytes) {
        return yield* saveError(
          "TOO_LARGE",
          profile,
          "the directory exceeds the host's single-key size limit",
        );
      }

      yield* registerProfile(locked ? undefined : before);
      if (!locked) copies = yield* confirmDirectory(before);
      if (index) {
        const indexed = yield* directory.write(copies, index);
        if (indexed.status === "degraded") return yield* indexed.error;
        copies = indexed.copies;
      }

      const cleanupWritten = Effect.gen(function* () {
        yield* Effect.validate(
          payloads,
          ({ key, at, staged }) =>
            staged ? removeUnused(key, at, locked ? undefined : copies, { staged }) : Effect.void,
          { discard: true },
        ).pipe(
          Effect.mapError((errors) =>
            errors.length === 1
              ? errors[0]
              : new AggregateError(errors, "Failed to remove uncommitted save chunks"),
          ),
        );
      }).pipe(Effect.catch(reportFailure));

      // Phase 1: write payload chunks (each native write settles uninterruptibly; interruption between chunks
      // cleans up all uncommitted chunks before releasing the lock).
      yield* Effect.gen(function* () {
        const confirm = locked ? undefined : confirmDirectory(copies);
        for (const [index, payload] of payloads.entries()) {
          yield* writeChunks(
            storage,
            payloadKey(payload.key, payload.at),
            payload,
            confirm,
            index === 0,
          );
        }
        if (confirm && payloads.length) {
          // Another handle can stage bytes at the same number before either directory changes.
          for (const { key, at, chunks } of payloads) {
            if (!(yield* matchesChunks(storage, payloadKey(key, at), chunks)))
              return yield* saveError(
                "CONFLICT",
                profile,
                `the payload changed while saving ${key}`,
              );
          }
          copies = yield* confirm;
        }
      }).pipe(
        Effect.mapError(writeFailure),
        Effect.onError(() => cleanupWritten),
      );

      // The first directory write commits the change. A failed mirror must not discard its payloads or retry it.
      const committed = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const result = yield* Effect.result(directory.publish(target, copies.newest.key));
          if (result._tag === "Failure") {
            const error = writeFailure(result.failure);
            if (error instanceof SaveError) {
              return yield* Effect.fail(error).pipe(Effect.onError(() => cleanupWritten));
            }
            return yield* error;
          }
          changes.forEach((change, i) => {
            const current = next[keys[i] as string]?.current;
            const { rebase, content } = change;
            const key = keys[i] as string;
            const now = { ...UNSEEN, rev: current?.rev ?? 0 };
            if (rebase) {
              const prevRev = old[key]?.current?.rev ?? 0;
              for (const doc of docsOf(change.kind, change.slot)) {
                // The game sees it in the document.
                if (doc.follow(prevRev, now.rev, content, rebase)) seen.set(key, now);
              }
            } else seen.set(key, now);
            change.done?.(rev);
          });
          return result.success;
        }),
      );
      if (committed.status === "degraded") return committed.error;

      yield* collectGarbage(keys, before, next, locked ? undefined : committed.copies).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            // The changes are stored. What could not be removed is replaced by later writes.
            options.onError(error);
          }),
        ),
      );
      return undefined;
    });

  /**
   * Gives up earlier versions of any slot, the oldest first, until the shrunk directory commits; false if there is
   * none left or even the shrunk directory cannot fit. Live chunks are ONLY removed after the shrunk directory commits
   * so a persistent quota failure can never leave dangling directory pointers.
   */
  const dropOldest = (locked: boolean): Effect.Effect<boolean, SaveError | PlatformError> =>
    Effect.gen(function* () {
      const copies = yield* readDirectory;
      const old = copies.newest.content;
      const { compact } = yield* compactSlots(old);
      let content: Directory = compact ?? old;
      const toRemove: { key: string; entry: Entry }[] = [];
      for (;;) {
        let oldest: { readonly key: string; readonly entry: Entry } | undefined;
        for (const [key, { history }] of Object.entries(content)) {
          const entry = history.at(-1);
          // The last good version of a damaged save is worth more than the space.
          if (!entry || seen.get(key)?.damaged) continue;
          if (!oldest || entry.time < oldest.entry.time) oldest = { key, entry };
        }
        if (!oldest) return false;
        const { key, entry } = oldest;
        const slot = content[key] as SlotRecord;
        content = { ...content, [key]: { ...slot, history: slot.history.slice(0, -1) } };
        if (!entriesOf(slot).some((e) => e !== entry && e.at === entry.at)) {
          toRemove.push(oldest);
        }
        const live = locked ? copies : yield* confirmDirectory(copies);
        const wrote = yield* Effect.result(directory.write(live, content));
        if (wrote._tag === "Success") {
          if (wrote.success.status === "degraded") return yield* wrote.success.error;
          for (const { key, entry } of toRemove) {
            yield* removeUnused(key, entry.at, locked ? undefined : wrote.success.copies, {
              count: entry.chunks,
            });
          }
          return true;
        }
        if (!isFull(wrote.failure)) return yield* wrote.failure;
      }
    });

  /** Notes for `openCloud` what new saves start from, see `Change`. */
  const starts = (changes: readonly Change[]): Effect.Effect<Change[], SaveError | PlatformError> =>
    Effect.gen(function* () {
      if (!changes.some(({ start }) => start)) return [];
      const { content } = (yield* readDirectory).newest;
      const notes: Change[] = [];
      const now = yield* nowEffect;
      for (const { kind, slot, start, rewinds } of changes) {
        if (!start || rewinds || content[keyOf(kind, slot)]?.current) continue;
        const name = cloudSlot(kind, slot);
        const entry = content[keyOf(CLOUD_STATE, name)]?.current;
        const body = entry ? (yield* readEntry(CLOUD_STATE, name, entry)).body : undefined;
        // Damaged: the next sync asks in any case.
        if (entry && !body?.intact) continue;
        const before = body ? (body.content.data as object) : { base: null };
        const data = { ...before, start: { version: kind.version, ...start } };
        const { version } = CLOUD_STATE;
        const note = { version, time: now, label: "", data, removed: [] };
        notes.push({ kind: CLOUD_STATE, slot: name, expect: "any", content: note });
      }
      return notes;
    });

  /** A task that writes, with typed `FULL` / `TOO_LARGE` errors on every host. */
  const writing = <T>(task: (locked: boolean) => StoreOperation<T>): StoreOperation<T> =>
    withStore((locked) => task(locked).pipe(Effect.mapError(writeFailure)));

  const commit = (
    build: () => Effect.Effect<readonly Change[], SaveError | PlatformError>,
  ): Effect.Effect<void, SaveError | PlatformError> =>
    writing((locked) =>
      Effect.gen(function* () {
        const built = yield* build();
        if (built.length === 0) return;
        const changes = [...built, ...(yield* starts(built))];
        for (;;) {
          const result = yield* Effect.result(attempt(changes, locked));
          if (result._tag === "Success") {
            if (result.success) return yield* result.success;
            return;
          }
          const error = writeFailure(result.failure);
          if (!(error instanceof SaveError) || error.code !== "FULL") return yield* error;
          if (!(yield* dropOldest(locked))) return yield* error;
        }
      }),
    );

  const commitDirtyDocs = (): Effect.Effect<
    ReadonlyMap<Pending, SaveError>,
    SaveError | PlatformError
  > =>
    Effect.gen(function* () {
      const refused = new Map<Pending, SaveError>();
      if (![...docs].some((doc) => doc.dirty)) return refused;
      yield* commit(() =>
        Effect.gen(function* () {
          const { content } = (yield* readDirectory).newest;
          const changes = new Map<string, Change>();
          for (const doc of docs) {
            const change = doc.take(yield* nowEffect);
            if (!change) continue;
            const key = keyOf(change.kind, change.slot);
            const error = changes.has(key)
              ? saveError("CONFLICT", where(doc.kind, doc.slot), "two documents changed it")
              : refusal(change, content[key]?.current);
            if (error) refused.set(doc, error);
            else changes.set(key, change);
          }
          return [...changes.values()];
        }),
      );
      return refused;
    });

  const flushDocs = (): Effect.Effect<ReadonlyMap<Pending, SaveError>, SaveError | PlatformError> =>
    Effect.gen(function* () {
      yield* stopAutosave();
      return yield* commitDirtyDocs();
    });

  const flushInBackground: Effect.Effect<void> = flushDocs().pipe(
    Effect.tap((refused) =>
      Effect.sync(() => {
        for (const error of refused.values()) options.onError(error);
      }),
    ),
    Effect.catch((error) =>
      Effect.sync(() => {
        options.onError(error);
      }),
    ),
    Effect.asVoid,
  );

  stopListening = host.lifecycle?.onHide(() => {
    if (!closed && !deletingAll) runBg(flushInBackground);
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (closed) return;
      yield* store.close().pipe(Effect.catch(reportFailure), Effect.ensuring(Effect.sync(end)));
    }),
  );

  const rescue = (
    kind: Pick<KindMeta, "name">,
    slot: string,
    { damaged, rev }: { readonly damaged: boolean; readonly rev: number },
    time: number,
  ): Change | undefined => {
    if (!damaged) return undefined;
    for (const doc of docsOf(kind, slot)) {
      const change = doc.rescue(rev, time);
      if (change) return change;
    }
    return undefined;
  };

  const writeTx = Effect.fn("SaveStore.write")(function* (
    build: (tx: Transaction) => void,
  ): Effect.fn.Return<void, SaveError | PlatformError> {
    const time = yield* nowEffect;
    const makers: (() => Change | undefined)[] = [];
    const addSave =
      (begins: boolean): Transaction["save"] =>
      (kind, slot, data, { overwrite = false, ...rawDetails } = {}) => {
        const place = where(kind, slot);
        const details = cleanDetails(rawDetails);
        const problem = problemOfDetails(details);
        if (problem !== undefined) throw saveError("INVALID", place, problem);
        const ki = kindInternal(kind);
        const [sparse, start] = withSameDefaults(() => [ki.encode(data, place), ki.start()]);
        makers.push(() => {
          const { rev, listed, ...prev } = seenOf(kind, slot);
          const content = { version: kind.version, time, label: "", ...details, ...sparse };
          const expect = overwrite ? "any" : rev;
          const anew = begins || listed;
          return { kind, slot, expect, from: rev, ...prev, anew, content, start };
        });
      };
    yield* Effect.try({
      try: () =>
        build({
          save: addSave(false),
          begin: addSave(true),
          delete: (kind, slot, { overwrite = false } = {}) => {
            const open = docsOf(kind, slot).map((doc) => ({ doc, edits: doc.edits }));
            const done = () => open.forEach(({ doc, edits }) => doc.deleted(edits));
            makers.push(() => {
              const { rev, damaged } = seenOf(kind, slot);
              // Nobody has seen what is in a damaged save, so it is not the player who deletes it everywhere.
              return {
                kind,
                slot,
                expect: overwrite ? "any" : rev,
                from: rev,
                rewinds: damaged,
                done,
              };
            });
          },
          doc: (doc) => {
            const pending = docInternal(doc);
            if (!docs.has(pending)) {
              throw new Error(`[save] the document is not open in the store of "${profile}"`);
            }
            makers.push(() => pending.take(time));
          },
        }),
      catch: (error) => {
        if (error instanceof SaveError) return error;
        throw error;
      },
    });
    yield* commit(() =>
      Effect.succeed(makers.map((make) => make()).filter((c): c is Change => c !== undefined)),
    );
  });

  const store: SaveStore = {
    profile,
    save: Effect.fn("SaveStore.save")(function* (kind, slot, data, opts) {
      yield* writeTx((tx) => tx.save(kind, slot, data, opts));
    }),
    begin: Effect.fn("SaveStore.begin")(function* (kind, slot, data, opts) {
      yield* writeTx((tx) => tx.begin(kind, slot, data, opts));
    }),
    write: writeTx,
    load: Effect.fn("SaveStore.load")(function* (kind, slot) {
      return (yield* run(look(kind, slot))).result;
    }),
    acceptRepair: Effect.fn("SaveStore.acceptRepair")(function* <S extends Schema>(
      kind: SaveKind<S>,
      slot: string,
    ): Effect.fn.Return<LoadResult<Output<S>>, SaveError | PlatformError> {
      let found: LoadResult<Output<S>> = { status: "empty" };
      let rescued: Change | undefined;
      yield* commit(() =>
        Effect.gen(function* () {
          const expect = seenOf(kind, slot).rev;
          const prev = yield* examine(kind, slot);
          const { result, sparse, rewinds } = prev;
          found = result;
          const time = yield* nowEffect;
          rescued = rescue(kind, slot, prev, time);
          if (rescued) return [rescued];
          if (result.status !== "repaired" || !sparse) {
            seen.set(keyOf(kind, slot), {
              rev: prev.rev,
              damaged: prev.damaged,
              rewinds: prev.rewinds,
            });
            return [];
          }
          const { version } = kind;
          const content = { ...metaOf(result.info), version, time, ...sparse };
          return [{ kind, slot, expect, damaged: true, rewinds, content }];
        }),
      );
      return rescued ? yield* store.load(kind, slot) : found;
    }),
    list: Effect.fn("SaveStore.list")(function* (kind) {
      return yield* run(
        Effect.gen(function* () {
          const prefix = `${encodeURIComponent(kind.name)}/`;
          const { content } = (yield* readDirectory).newest;
          const infos = Object.entries(content).flatMap(([key, { current }]) => {
            if (!current || !key.startsWith(prefix)) return [];
            const { listed } = seen.get(key) ?? { listed: true };
            if (listed) seen.set(key, { ...UNSEEN, rev: current.rev, listed });
            return [infoOf(decodeURIComponent(key.slice(prefix.length)), current)];
          });
          return infos.sort((a, b) => b.time - a.time || b.rev - a.rev);
        }),
      );
    }),
    delete: Effect.fn("SaveStore.delete")(function* (kind, slot, opts) {
      yield* writeTx((tx) => tx.delete(kind, slot, opts));
    }),
    copy: Effect.fn("SaveStore.copy")(function* (
      kind,
      from,
      to,
      { overwrite = false, ...raw } = {},
    ) {
      const details = cleanDetails(raw);
      const problem = problemOfDetails(details);
      if (problem !== undefined) return yield* saveError("INVALID", where(kind, to), problem);
      yield* commit(() =>
        Effect.gen(function* () {
          const entry = (yield* slotOf(kind, from))?.current;
          if (!entry)
            return yield* saveError("EMPTY", where(kind, from), "there is nothing to copy");
          const read = yield* readEntry(kind, from, entry);
          if (!read.body?.intact) {
            return yield* saveError(
              "CORRUPT",
              where(kind, from),
              "a damaged save cannot be copied",
            );
          }
          const { rev, damaged } = seenOf(kind, to);
          const expect = overwrite ? "any" : rev;
          const content = { ...read.body.content, ...details };
          const combined = problemOfDetails(content);
          if (combined !== undefined) return yield* saveError("INVALID", where(kind, to), combined);
          return [{ kind, slot: to, expect, damaged, rewinds: true, content }];
        }),
      );
    }),
    history: Effect.fn("SaveStore.history")(function* (kind, slot) {
      return yield* run(
        Effect.gen(function* () {
          const { history, damaged } = (yield* slotOf(kind, slot)) ?? EMPTY_SLOT;
          return [
            ...history.map((entry) => ({ ...infoOf(slot, entry), damaged: false })),
            ...damaged.map((entry) => ({ ...infoOf(slot, entry), damaged: true })),
          ];
        }),
      );
    }),
    restore: Effect.fn("SaveStore.restore")(function* (kind, slot, rev) {
      yield* commit(() =>
        Effect.gen(function* () {
          const { rev: expect, damaged } = seenOf(kind, slot);
          const entry = (yield* slotOf(kind, slot))?.history.find((e) => e.rev === rev);
          const place = where(kind, slot);
          if (!entry)
            return yield* saveError("EMPTY", place, `there is no version ${rev} to restore`);
          const read = yield* readData(kind, slot, entry);
          if (!read.ok) return yield* saveError(read.code, place, read.message, read.cause);
          if (read.changes.includes(CHANGED_TEXT)) {
            return yield* saveError("DAMAGED", place, `version ${rev} is damaged itself`);
          }
          const thumbnail = (yield* readEntry(kind, slot, entry)).body?.content.thumbnail;
          const restored = thumbnail === undefined ? entry : { ...entry, thumbnail };
          return [{ kind, slot, expect, damaged, rewinds: true, restore: restored }];
        }),
      );
    }),
    export: Effect.fn("SaveStore.export")(function* (kind, slot, rev) {
      return yield* run(
        Effect.gen(function* () {
          const record = yield* slotOf(kind, slot);
          const entry =
            rev === undefined ? record?.current : entriesOf(record).find((e) => e.rev === rev);
          const place = where(kind, slot);
          if (!entry) return yield* saveError("EMPTY", place, "there is nothing to export");
          const raw = yield* readChunks(storage, payloadKey(keyOf(kind, slot), entry.at));
          if (raw === undefined)
            return yield* saveError("CORRUPT", place, "the stored text is gone");
          return (yield* expand(raw, place)) ?? raw;
        }),
      );
    }),
    import: Effect.fn("SaveStore.import")(function* (
      kind,
      slot,
      text,
      { overwrite = false, ...raw } = {},
    ) {
      const place = where(kind, slot);
      const sealed = unseal(text.trim());
      const body = readBody(sealed?.body);
      if (!sealed || !body || !(yield* genuine(sealed, false))) {
        return yield* saveError("CORRUPT", place, "the text is damaged or is not a save");
      }
      if (body.save !== kind.name) {
        return yield* saveError("CORRUPT", place, `this is a "${body.save}" save`);
      }
      const details = cleanDetails(raw);
      const merged = { ...body, ...details };
      const problem = problemOfDetails(merged);
      if (problem !== undefined) return yield* saveError("INVALID", place, problem);
      const read = kindInternal(kind).read(body.version, body, false);
      if (!read.ok) return yield* saveError(read.code, place, read.message, read.cause);
      yield* commit(() => {
        const { rev, damaged } = seenOf(kind, slot);
        const expect = overwrite ? "any" : rev;
        return Effect.succeed([{ kind, slot, expect, damaged, rewinds: true, content: merged }]);
      });
    }),
    flush: Effect.fn("SaveStore.flush")(function* () {
      for (const error of (yield* flushDocs()).values()) return yield* error;
    }),
    close: Effect.fn("SaveStore.close")(function* () {
      if (closed) return;
      // Again for what was changed while storing.
      do yield* store.flush();
      while ([...docs].some((doc) => doc.dirty));
      end();
    }),
    deleteAll: Effect.fn("SaveStore.deleteAll")(function* () {
      yield* withStore((locked) =>
        Effect.gen(function* () {
          deletingAll = true;
          yield* stopAutosave();
          const before = yield* readDirectory;
          const chunks = storage.listKeys ? profileChunks(yield* storage.listKeys()) : undefined;
          const copies = chunks && !locked ? yield* confirmDirectory(before) : before;
          const slots = copies.newest.content;
          const emptied = chunks
            ? {}
            : Object.fromEntries(
                Object.entries(slots).map(([key, { top }]) => [key, { ...EMPTY_SLOT, top }]),
              );
          // Clear both mirrors. Opaque hosts retain the names until the last chunk is gone.
          let cleared = copies;
          if (copies.newest.generation > 0) {
            const published = yield* directory.write(copies, emptied);
            if (published.status === "degraded") return yield* published.error;
            cleared = published.copies;
          }
          if (chunks) {
            for (const { key } of chunks) {
              if (!locked) yield* confirmDirectory(cleared);
              yield* Effect.uninterruptible(storage.remove(key));
            }
          } else {
            for (const [key, { top }] of Object.entries(slots)) {
              yield* sweep(key, top, locked ? undefined : cleared);
            }
          }
          if (!locked) yield* confirmDirectory(cleared);
          yield* directory.remove();
          yield* changeProfiles((names) => names.filter((name) => name !== profile));
          end();
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              deletingAll = false;
            }),
          ),
        ),
      );
    }),
    rebuild: Effect.fn("SaveStore.rebuild")(function* (slots) {
      yield* writing(() =>
        Effect.gen(function* () {
          const directoryResult = yield* Effect.result(directory.read());
          if (directoryResult._tag === "Failure") {
            const error = directoryResult.failure;
            if (!(error instanceof SaveError && error.code === "CORRUPT")) return yield* error;
          }
          const found: Record<string, SlotRecord> = {};
          const before = directoryResult._tag === "Success" ? directoryResult.success : undefined;
          let generation = (before?.newest.generation ?? 0) + 1;
          const notes = slots.flatMap(({ kind, slot }) =>
            [CLOUD_STATE, TAKEN].map((note) => ({ kind: note, slot: cloudSlot(kind, slot) })),
          );
          for (const { kind, slot } of [...slots, ...notes]) {
            const entries: Entry[] = [];
            let unreadable: Entry | undefined;
            let newer: Entry | undefined;
            let top = 0;
            const slotKey = keyOf(kind, slot);
            const previous = before?.newest.content[slotKey];
            const scanLimit = Math.max(MAX_PAYLOADS, previous?.top ?? 0);
            for (let at = 0; at < scanLimit; at++) {
              const key = payloadKey(slotKey, at);
              const raw = yield* readChunks(storage, key);
              if (raw === undefined) continue;
              top = at + 1;
              const expanded = yield* expandForRecovery(raw, where(kind, slot));
              const sealed = unseal(expanded ?? "");
              const body = readBody(sealed?.body);
              let chunks = 0;
              while ((yield* storage.get(`${key}/${chunks}`)) !== null) chunks++;
              const location = { at, chunks, size: utf8Length(raw), hash: sealed?.hash ?? 0 };
              const envelope = sealed?.intact ? sealed.body : undefined;
              const intact = sealed?.intact && body?.save === kind.name ? body : undefined;
              if (
                isObject(envelope) &&
                envelope.save === kind.name &&
                typeof envelope.version === "number" &&
                Number.isSafeInteger(envelope.version) &&
                envelope.version > kind.version
              ) {
                const rev =
                  typeof envelope.rev === "number" && Number.isSafeInteger(envelope.rev)
                    ? envelope.rev
                    : 0;
                if (!newer || rev >= newer.rev) {
                  const meta = intact
                    ? metaOf(intact)
                    : {
                        rev,
                        time: 0,
                        label: "",
                        version: envelope.version,
                        unreadable: true as const,
                      };
                  newer = { ...meta, ...location };
                }
                generation = Math.max(generation, rev + 1);
              } else if (intact) {
                entries.push({ ...metaOf(intact), ...location });
                generation = Math.max(generation, intact.rev + 1);
              } else {
                unreadable ??= {
                  ...location,
                  rev: 0,
                  time: 0,
                  label: "",
                  version: 0,
                  unreadable: true,
                };
              }
            }
            entries.sort((a, b) => b.rev - a.rev);
            const current =
              newer ?? entries.shift() ?? (unreadable && { ...unreadable, rev: generation++ });
            const salvageFloor = newer || current?.unreadable ? top : previous?.salvageFloor;
            found[slotKey] = {
              top,
              ...(salvageFloor !== undefined && { salvageFloor }),
              ...(current && { current }),
              history: entries.slice(0, kind.history).map(withoutThumbnail),
              damaged: [],
              // The newest one found may not have been the current one. A number that was never used, so that the next sync
              // asks after every rebuild.
              rewound: options.deterministic
                ? generation * 1_000_003 + ++rebuildNonce
                : Math.floor(Math.random() * 2 ** 52),
            };
          }
          const published = yield* directory.replace(found, generation, before?.newest.key, () =>
            seen.clear(),
          );
          if (published.status === "degraded") return yield* published.error;
          yield* registerProfile();
        }),
      );
    }),
  };

  const internal: StoreInternal = {
    attach(doc) {
      docs.add(doc);
      return () => void docs.delete(doc);
    },
    schedule() {
      if (closed) throw saveError("CLOSED", profile, "the store was closed");
      if (deletingAll) return;
      const delay = options.autosaveDelay ?? 1000;
      if (delay <= 0) {
        if (flushingSync) return;
        flushingSync = true;
        try {
          runBg(flushInBackground);
        } finally {
          flushingSync = false;
        }
        return;
      }
      // Not pushed back by later changes: someone who never stops changing things is stored as well.
      if (autosaveFiber) return;
      const scheduled = runBg(
        Effect.sleep(Duration.millis(delay)).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (autosaveFiber !== scheduled) return Effect.void;
              autosaveFiber = undefined;
              return flushInBackground;
            }),
          ),
        ),
      );
      autosaveFiber = scheduled;
    },
    flushSlot(kind, slot) {
      return Effect.gen(function* () {
        const refused = yield* flushDocs();
        for (const doc of docsOf(kind, slot)) {
          const error = refused.get(doc);
          if (error) return yield* error;
        }
      });
    },
    slots(kind) {
      return run(
        Effect.gen(function* () {
          const prefix = `${encodeURIComponent(kind.name)}/`;
          const { content } = (yield* readDirectory).newest;
          return Object.entries(content).flatMap(([key, { current }]) =>
            current && key.startsWith(prefix) ? [decodeURIComponent(key.slice(prefix.length))] : [],
          );
        }),
      );
    },
    isOpen(kind, slot) {
      return docsOf(kind, slot).length > 0;
    },
    rescue,
    details(kind, slot, value) {
      for (const doc of docsOf(kind, slot)) {
        const d = doc.details(value);
        if (d) return d;
      }
      return undefined;
    },
    report(error) {
      options.onError(error);
    },
    now: () => nowEffect,
    open(kind, slot) {
      return run(look(kind, slot));
    },
    quietly<T>(
      build: (
        read: ReadSlot,
      ) => Effect.Effect<
        { readonly result: T; readonly changes: readonly Change[] },
        SaveError | PlatformError
      >,
    ) {
      return Effect.gen(function* () {
        let result!: T;
        yield* commit(() =>
          Effect.gen(function* () {
            const built = yield* build((kind, slot) => examine(kind, slot));
            ({ result } = built);
            return built.changes;
          }),
        );
        return result;
      });
    },
    where,
    flushForSandbox() {
      if (closed || deletingAll) return;
      cancelAutosaveSync();
      runBg(
        commitDirtyDocs().pipe(
          Effect.tap((refused) =>
            Effect.sync(() => {
              for (const error of refused.values()) options.onError(error);
            }),
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              options.onError(error);
            }),
          ),
          Effect.asVoid,
        ),
      );
    },
    restoreFromStorage() {
      if (closed) return;
      cancelAutosaveSync();
      runBg(
        Effect.gen(function* () {
          seen.clear();
          for (const doc of docs) {
            const reopened = yield* internal.open(doc.kind as SaveKind<Schema>, doc.slot);
            doc.adoptRestored(reopened);
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              options.onError(error);
            }),
          ),
        ),
      );
    },
  };

  registerStore(store, internal);
  return store;
});
