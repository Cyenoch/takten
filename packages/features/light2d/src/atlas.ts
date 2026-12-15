import type { QualityTier } from "@takten/render";

import { NO_HIT } from "./shadows";

/** Bins per row, and lights with shadows at once. Lights beyond that shine without shadows. */
export const SHADOW_TIERS = {
  low: { bins: 256, rows: 16 },
  medium: { bins: 512, rows: 32 },
  high: { bins: 1024, rows: 64 },
} as const satisfies Record<QualityTier, { bins: number; rows: number }>;

interface Slot {
  readonly index: number;
  /** What the row was computed from; undefined: it has to be computed. */
  inputs: readonly number[] | undefined;
  usedAt: number;
}

/** One row of distances per light with shadows. Rows stay valid until their light or an occluder near it moves. */
export class ShadowAtlas {
  readonly bins: number;
  readonly rows: number;
  readonly data: Float32Array;
  /** Rows [from, to) that changed since the backend last called `uploaded`. */
  dirtyFrom = 0;
  dirtyTo: number;
  /** Rows computed since the start, for statistics and tests. */
  computed = 0;
  private readonly slots = new Map<string, Slot>();
  private frame = 0;

  constructor(readonly tier: QualityTier) {
    const { bins, rows } = SHADOW_TIERS[tier];
    this.bins = bins;
    this.rows = rows;
    this.data = new Float32Array(bins * rows).fill(NO_HIT);
    this.dirtyTo = rows;
  }

  beginFrame(): void {
    this.frame++;
  }

  /** Marks rows for computing again whose inputs are no longer enough to tell that nothing changed. */
  invalidate(affected: (inputs: readonly number[]) => boolean): void {
    for (const slot of this.slots.values()) {
      if (slot.inputs && affected(slot.inputs)) slot.inputs = undefined;
    }
  }

  /** Index of the light's row, or -1 when all are taken by lights of this frame. */
  row(key: string, inputs: readonly number[], compute: (row: Float32Array) => void): number {
    const slot = this.slots.get(key) ?? this.claim(key);
    if (!slot) return -1;
    slot.usedAt = this.frame;
    const { index } = slot;
    if (slot.inputs?.length !== inputs.length || inputs.some((v, i) => v !== slot.inputs?.[i])) {
      compute(this.data.subarray(index * this.bins, (index + 1) * this.bins));
      slot.inputs = inputs;
      this.computed++;
      this.dirtyFrom = Math.min(this.dirtyFrom, index);
      this.dirtyTo = Math.max(this.dirtyTo, index + 1);
    }
    return index;
  }

  uploaded(): void {
    this.dirtyFrom = this.rows;
    this.dirtyTo = 0;
  }

  private claim(key: string): Slot | undefined {
    let index = this.slots.size;
    if (index === this.rows) {
      let oldest: string | undefined;
      let usedAt = this.frame;
      for (const [k, slot] of this.slots) {
        if (slot.usedAt < usedAt) {
          oldest = k;
          usedAt = slot.usedAt;
        }
      }
      if (oldest === undefined) return undefined;
      index = (this.slots.get(oldest) as Slot).index;
      this.slots.delete(oldest);
    }
    const slot: Slot = { index, inputs: undefined, usedAt: this.frame };
    this.slots.set(key, slot);
    return slot;
  }
}
