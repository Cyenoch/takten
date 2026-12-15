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

/** Writes long text in pieces under `<key>/0`, `<key>/1`, ... and returns how many. */
export const writeChunks = Effect.fnUntraced(function* (
  storage: Storage,
  key: string,
  text: string,
): Effect.fn.Return<number, PlatformError> {
  let count = 0;
  for (let from = 0; from < text.length; count++) {
    let to = Math.min(from + CHUNK, text.length);
    // Not between the halves of a character: hosts that store UTF-8 would lose them.
    const last = text.charCodeAt(to - 1);
    if (to < text.length && last >= 0xd800 && last < 0xdc00) to--;
    // Wait for each dispatched native write to settle before honoring interruption so a late callback cannot
    // overwrite a later save that reuses this payload number after the lock is released.
    yield* Effect.uninterruptible(storage.set(`${key}/${count}`, text.slice(from, to)));
    from = to;
  }
  // Left over from a longer text whose write was cut off.
  yield* Effect.uninterruptible(removeChunks(storage, key, count));
  return count;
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

/** Removes every piece from number `from` on. */
export const removeChunks = Effect.fnUntraced(function* (
  storage: Storage,
  key: string,
  from = 0,
): Effect.fn.Return<void, PlatformError> {
  // The last one first: an interrupted removal must not leave pieces nobody finds.
  let count = from;
  while ((yield* storage.get(`${key}/${count}`)) !== null) count++;
  for (let i = count - 1; i >= from; i--) {
    yield* Effect.uninterruptible(storage.remove(`${key}/${i}`));
  }
});
