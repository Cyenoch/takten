/** The last values of something that is measured again and again. */
export class Samples {
  private readonly values: Float64Array;
  private next = 0;
  private filled = 0;

  constructor(readonly capacity: number) {
    this.values = new Float64Array(capacity);
  }

  get length(): number {
    return this.filled;
  }

  push(value: number): void {
    this.values[this.next] = value;
    this.next = (this.next + 1) % this.capacity;
    this.filled = Math.min(this.filled + 1, this.capacity);
  }

  /** `back` values ago: 0 is the last one. 0 where there is none yet. */
  at(back: number): number {
    if (back >= this.filled) return 0;
    return this.values[(this.next - 1 - back + this.capacity) % this.capacity] as number;
  }

  mean(): number {
    let sum = 0;
    for (let i = 0; i < this.filled; i++) sum += this.at(i);
    return this.filled === 0 ? 0 : sum / this.filled;
  }

  max(): number {
    let max = 0;
    for (let i = 0; i < this.filled; i++) max = Math.max(max, this.at(i));
    return max;
  }
}
