import { defineRuntimeResource, type World } from "@takten/ecs";
import { xxHash32Words } from "@takten/math";

/** The empty string, and the default of every text field. */
export const NO_TEXT = 0;

const HEADER_WORDS = 4;
const PINNED = 0x80000000;
const HASH_HIGH_BITS = 0x1fffff;

interface StoredString {
  readonly at: number;
  readonly handle: number;
  readonly length: number;
}

/**
 * Strings of one World, kept in its Arena, so snapshots, rollback and the state hash cover them and a snapshot also works in
 * another World. A handle is a hash of the content: it does not depend on the order strings were added in.
 *
 * Layout in 32-bit words: the number of words used, then per string the hash (21 high bits, 32 low bits), the tick it was last
 * asked for, its length, and two characters per word.
 */
export class StringTable {
  private words: Uint32Array = new Uint32Array(1);
  private handlesInUse: () => ReadonlySet<number> = () => new Set();
  private world!: World;
  private offsets = new Map<number, number>();
  private readonly decoded = new Map<number, string>();
  private stale = true;

  attach(bytes: Uint8Array, world: World, handlesInUse: () => ReadonlySet<number>): void {
    this.words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
    if (this.words[0] === 0) this.words[0] = 1;
    this.world = world;
    this.handlesInUse = handlesInUse;
  }

  restored(): void {
    this.stale = true;
    // Otherwise a handle the snapshot does not hold would still work here and fail on other machines.
    this.decoded.clear();
  }

  intern(text: string, pin: boolean): number {
    if (text === "") return NO_TEXT;
    const content = packString(text);
    const low = xxHash32Words(content, 0);
    const high = xxHash32Words(content, 1) & HASH_HIGH_BITS;
    const handle = high * 0x100000000 + low || 1;
    const found = this.find(handle);
    if (found !== undefined) {
      if (this.read(found) !== text) {
        throw new Error(
          `[text] "${text}" and "${this.read(found)}" have the same hash; change one`,
        );
      }
      this.world.markMutated();
      this.words[found] = (this.words[found] as number) | (pin ? PINNED : 0);
      this.words[found + 2] = this.world.tick;
      return handle;
    }
    // The length is already in `content`; the header keeps it next to the hash instead.
    const size = HEADER_WORDS + content.length - 1;
    if (this.used + size > this.words.length) this.sweep();
    const at = this.used;
    if (at + size > this.words.length) {
      throw new Error(
        `[text] no room for "${text.slice(0, 40)}": ${at * 4} of ${this.words.length * 4} bytes hold strings in use; ` +
          "raise the stringBytes option of textPlugin",
      );
    }
    this.world.markMutated();
    this.words.set(
      [((pin ? PINNED : 0) | Math.floor(handle / 0x100000000)) >>> 0, handle >>> 0],
      at,
    );
    this.words.set([this.world.tick, text.length], at + 2);
    this.words.set(content.subarray(1), at + HEADER_WORDS);
    this.words[0] = at + size;
    this.offsets.set(handle, at);
    return handle;
  }

  get(handle: number): string {
    if (handle === NO_TEXT) return "";
    let text = this.decoded.get(handle);
    if (text === undefined) {
      const at = this.find(handle);
      if (at === undefined) {
        throw new Error(
          `[text] no string has the handle ${handle}: a handle from internText() is only kept while a Text2D uses it ` +
            "or until the end of its step; use pinText() for handles stored elsewhere",
        );
      }
      text = this.read(at);
      this.decoded.set(handle, text);
    }
    return text;
  }

  private get used(): number {
    return this.words[0] as number;
  }

  private find(handle: number): number | undefined {
    if (this.stale) {
      this.offsets = new Map(this.entries().map((s) => [s.handle, s.at]));
      this.stale = false;
    }
    return this.offsets.get(handle);
  }

  private entries(): StoredString[] {
    const found: StoredString[] = [];
    for (let at = 1; at < this.used;) {
      const high = (this.words[at] as number) & HASH_HIGH_BITS;
      const length = this.words[at + 3] as number;
      found.push({ at, handle: high * 0x100000000 + (this.words[at + 1] as number), length });
      at += HEADER_WORDS + Math.ceil(length / 2);
    }
    return found;
  }

  private read(at: number): string {
    const length = this.words[at + 3] as number;
    let text = "";
    for (let i = 0; i < length; i++) {
      const word = this.words[at + HEADER_WORDS + (i >> 1)] as number;
      text += String.fromCharCode((i & 1) === 0 ? word & 0xffff : word >>> 16);
    }
    return text;
  }

  /** Drops strings nothing uses. Depends on Arena state only, so every machine does it in the same step. */
  private sweep(): void {
    const used = this.handlesInUse();
    this.world.markMutated();
    let to = 1;
    for (const { at, handle, length } of this.entries()) {
      const pinned = ((this.words[at] as number) & PINNED) !== 0;
      // A handle asked for in this step may still be on its way into a component.
      const recent = this.words[at + 2] === this.world.tick;
      if (!pinned && !recent && !used.has(handle)) continue;
      const size = HEADER_WORDS + Math.ceil(length / 2);
      this.words.copyWithin(to, at, at + size);
      to += size;
    }
    this.words.fill(0, to);
    this.words[0] = to;
    this.decoded.clear();
    this.stale = true;
  }
}

/** The length, then two UTF-16 units per word. */
function packString(text: string): Uint32Array {
  const words = new Uint32Array(1 + Math.ceil(text.length / 2));
  words[0] = text.length;
  for (let i = 0; i < text.length; i++) {
    const at = 1 + (i >> 1);
    words[at] = (words[at] as number) | (text.charCodeAt(i) << ((i & 1) * 16));
  }
  return words;
}

export const TextStrings = defineRuntimeResource("TextStrings", {
  create: () => new StringTable(),
  onRestore: (table) => table.restored(),
});

/**
 * Handle for `Text2D.text`. Simulation state: call it from systems and setup code, not from presentation.
 * The string is kept while a `Text2D` uses it; put the handle into one within the same step.
 */
export const internText = (world: World, text: string): number =>
  world.getResource(TextStrings).intern(text, false);

/** Like `internText`, but kept for good: for blueprints, prefabs and handles stored in your own components. */
export const pinText = (world: World, text: string): number =>
  world.getResource(TextStrings).intern(text, true);

/** The string behind a handle. */
export const textString = (world: World, handle: number): string =>
  world.getResource(TextStrings).get(handle);
