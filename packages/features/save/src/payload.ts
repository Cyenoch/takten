import type { PlatformError, PlatformStorage } from "@takten/platform";
import { Effect } from "effect";

/** Makes saves smaller, e.g. `lzw`. */
export interface Compression {
  /** Stored with every save; never change what a name means. */
  readonly name: string;
  compress(text: string): string;
  decompress(text: string): string;
}

/** WeChat allows 1 MB per key, and a character takes up to 3 bytes. */
const CHUNK = 300_000;

type Storage = Pick<PlatformStorage, "get" | "set" | "remove">;

export interface StagedChunks {
  readonly chunks: readonly string[];
  /** Only the first `written` pieces were replaced. The rest predate this attempt. */
  staged?: { readonly pieces: readonly (string | null)[]; readonly written: number };
}

/** The directory must know the exact chunk count before any payload is written. */
export function splitChunks(text: string): string[] {
  const chunks: string[] = [];
  for (let from = 0; from < text.length;) {
    let to = Math.min(from + CHUNK, text.length);
    // Not between the halves of a character: hosts that store UTF-8 would lose them.
    const last = text.charCodeAt(to - 1);
    if (to < text.length && last >= 0xd800 && last < 0xdc00) to--;
    chunks.push(text.slice(from, to));
    from = to;
  }
  return chunks;
}

/** Writes the prepared pieces under `<key>/0`, `<key>/1`, ... */
export const writeChunks = Effect.fnUntraced(function* <E>(
  storage: Storage,
  key: string,
  payload: StagedChunks,
  confirm?: Effect.Effect<unknown, E>,
  first = true,
): Effect.fn.Return<void, PlatformError | E> {
  const { chunks } = payload;
  // A failed replacement must remove the old tail before the head that opaque
  // stores use to find it. Capture the covered pieces and the first excess one.
  const tail = yield* Effect.forEach(chunks, (_, i) => storage.get(`${key}/${i + 1}`), {
    concurrency: 2,
  });
  // Chunk zero becomes our responsibility only once its replacement succeeds.
  const staged = [null, ...tail];
  while (staged.at(-1) !== null) staged.push(yield* storage.get(`${key}/${staged.length}`));
  staged.pop();
  // Recheck before starting the batch and before replacing any existing bytes.
  // Reading the whole directory for every empty destination is quadratic.
  if (
    confirm &&
    (first || staged.some((piece) => piece !== null) || (yield* storage.get(`${key}/0`)) !== null)
  )
    yield* confirm;
  for (const [index, chunk] of chunks.entries()) {
    if (confirm && index > 0) yield* confirm;
    // Wait for each dispatched native write to settle before honoring interruption so a late callback cannot
    // overwrite a later save that reuses this payload number after the lock is released.
    const write = storage.set(`${key}/${index}`, chunk);
    yield* Effect.uninterruptible(
      Effect.tap(
        write,
        Effect.sync(() => {
          staged[index] = chunk;
          payload.staged = { pieces: staged, written: index + 1 };
        }),
      ),
    );
  }
  if (staged.length > chunks.length) {
    yield* removeChunks(storage, key, {
      from: chunks.length,
      staged: payload.staged,
      keep: confirm && Effect.as(confirm, chunks.length),
    });
    staged.length = chunks.length;
  }
});

/** Include the first absent key: export and recovery have no directory count to stop at. */
export const matchesChunks = Effect.fnUntraced(function* (
  storage: Storage,
  key: string,
  chunks: readonly string[],
) {
  if ((yield* storage.get(`${key}/${chunks.length}`)) !== null) return false;
  for (let index = chunks.length - 1; index >= 0; index--) {
    if ((yield* storage.get(`${key}/${index}`)) !== chunks[index]) return false;
  }
  return true;
});

/** Undefined if a piece is missing. Without `count` every piece there is. */
export const readChunks = Effect.fnUntraced(function* (
  storage: Storage,
  key: string,
  count = Infinity,
): Effect.fn.Return<string | undefined, PlatformError> {
  let text = "";
  for (let i = 0; i < count; i++) {
    const chunk = yield* storage.get(`${key}/${i}`);
    if (chunk === null) return count === Infinity && i > 0 ? text : undefined;
    text += chunk;
  }
  return text;
});

const chunkEnd = Effect.fnUntraced(function* (storage: Storage, key: string, from: number) {
  let end = from;
  while ((yield* storage.get(`${key}/${end}`)) !== null) end++;
  return end;
});

/** Keep the longest prefix still referenced by either copy of the directory. */
export const removeChunks = Effect.fnUntraced(function* <E = never>(
  storage: Storage,
  key: string,
  {
    from = 0,
    count,
    staged,
    keep,
    isComplete,
  }: {
    readonly from?: number;
    readonly count?: number;
    readonly staged?: StagedChunks["staged"];
    readonly keep?: Effect.Effect<number, E>;
    readonly isComplete?: (raw: string) => Effect.Effect<boolean, E>;
  },
): Effect.fn.Return<void, PlatformError | E> {
  const end = staged?.pieces.length ?? count ?? (yield* chunkEnd(storage, key, from));
  let checkedPrefix = false;
  // The last one first: an interrupted removal must not leave pieces nobody finds.
  for (let i = end - 1; i >= from; i--) {
    if (staged) {
      // An interrupted trim may already have removed part of the old suffix.
      const current = yield* storage.get(`${key}/${i}`);
      if (current === null) continue;
      if (current !== staged.pieces[i]) return;
      if (keep) {
        // Only splitChunks' non-final pieces can be shared with a longer save.
        // A surrogate pair can shorten such a piece by one code unit.
        if (current.length >= CHUNK - 1 && (yield* storage.get(`${key}/${i + 1}`)) !== null) return;
        // An unchanged prefix only needs its head rechecked between removals.
        const prefix = checkedPrefix ? Math.min(i, 1) : i;
        checkedPrefix = true;
        for (let j = prefix - 1; j >= 0; j--) {
          const piece = yield* storage.get(`${key}/${j}`);
          if (piece === staged.pieces[j]) continue;
          // Only our own late writes beyond a shorter payload are safe to remove.
          if (i >= staged.written || !isComplete) return;
          // A short chunk ends the other write regardless of its codec.
          if (piece !== null && piece.length >= CHUNK - 1 && !(yield* keep)) {
            const before = yield* readChunks(storage, key, j);
            if (before === undefined || !(yield* isComplete(before + piece))) return;
          }
          checkedPrefix = false;
          break;
        }
      }
    }
    if (keep && i < (yield* keep)) return;
    yield* Effect.uninterruptible(storage.remove(`${key}/${i}`));
  }
});
