/** How far ahead of the host's step it keeps input of its clients. */
export const MAX_AHEAD = 300;

/**
 * The final input of one seat, for consecutive steps. An entry is one byte that says whether a player has the seat
 * (1 or 0) and that player's input block, all zeros without a player.
 */
export class InputStream {
  readonly entryBytes: number;
  private readonly data: Uint8Array;
  private first = 0;
  private next = 0;

  /** Keeps the last `capacity` entries. */
  constructor(
    inputBytes: number,
    private readonly capacity: number,
  ) {
    this.entryBytes = 1 + inputBytes;
    this.data = new Uint8Array(capacity * this.entryBytes);
  }

  /** The first step without an entry. */
  get end(): number {
    return this.next;
  }

  /** Forgets everything and continues at `step`; `previous` is the entry of the step before. */
  reset(step: number, previous?: Uint8Array): void {
    this.first = this.next = step - 1;
    this.push(previous ?? new Uint8Array(this.entryBytes));
  }

  push(entry: Uint8Array): void {
    this.data.set(entry, this.offset(this.next));
    this.next++;
    this.first = Math.max(this.first, this.next - this.capacity);
  }

  /** Takes back the entries from `step` on. */
  cut(step: number): void {
    this.next = Math.min(this.next, Math.max(this.first, step));
  }

  has(step: number): boolean {
    return step >= this.first && step < this.next;
  }

  /** A view that is only valid until the next `push`. */
  at(step: number): Uint8Array {
    if (!this.has(step)) {
      throw new Error(
        `[net] no input for step ${step}; kept are steps ${this.first} to ${this.next - 1}`,
      );
    }
    const offset = this.offset(step);
    return this.data.subarray(offset, offset + this.entryBytes);
  }

  private offset(step: number): number {
    // `reset(0)` stores the entry before step 0.
    return ((step + this.capacity) % this.capacity) * this.entryBytes;
  }
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
