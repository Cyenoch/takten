import type { Rect } from "@takten/math";

import { compareChunks, type ChunkKey } from "./groundTable";

const MAX_CHANGES = 256;

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export const emptyBounds = (): Bounds => ({
  minX: Infinity,
  minY: Infinity,
  maxX: -Infinity,
  maxY: -Infinity,
});

interface Placed extends ChunkKey {
  readonly bounds: Readonly<Bounds>;
}

/**
 * Where the ground that this App sees became another, for caches that are built from it. No state: how many changes there
 * were depends on how often this machine looked and went back.
 */
export class GroundChanges {
  version = 0;
  /** By version, modulo `MAX_CHANGES`. */
  private readonly boxes: Rect[] = [];

  since(version: number, out: Rect[]): boolean {
    const missing = this.version - version;
    if (missing < 0 || missing > MAX_CHANGES) return false;
    for (let v = version; v < this.version; v++) out.push(this.boxes[v % MAX_CHANGES]!);
    return true;
  }

  /** Both in order. */
  compare<T extends Placed>(
    before: readonly T[],
    after: readonly T[],
    isSame: (a: T, b: T) => boolean,
  ): void {
    let k = 0;
    for (const chunk of after) {
      while (before[k] && compareChunks(before[k]!, chunk) < 0) this.add(before[k++]!.bounds);
      const old = before[k];
      if (!old || compareChunks(old, chunk) !== 0) {
        this.add(chunk.bounds);
        continue;
      }
      k++;
      if (old !== chunk && !isSame(old, chunk)) this.add(joined(old.bounds, chunk.bounds));
    }
    for (; k < before.length; k++) this.add(before[k]!.bounds);
  }

  private add({ minX, minY, maxX, maxY }: Readonly<Bounds>): void {
    // A chunk without shapes.
    if (minX > maxX) return;
    const box = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
    this.boxes[this.version % MAX_CHANGES] = box;
    this.version++;
  }
}

const joined = (a: Readonly<Bounds>, b: Readonly<Bounds>): Bounds => ({
  minX: Math.min(a.minX, b.minX),
  minY: Math.min(a.minY, b.minY),
  maxX: Math.max(a.maxX, b.maxX),
  maxY: Math.max(a.maxY, b.maxY),
});
