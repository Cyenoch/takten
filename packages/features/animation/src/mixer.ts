import type { EntityId } from "@takten/ecs";
import { angleDelta, v2 } from "@takten/math";
import { mixColor } from "@takten/tween";

import type { Channel, Clip } from "./clip";

type TargetOf = (channel: Channel, output: NonNullable<Channel["output"]>) => EntityId | undefined;

const BYTES = [0, 1, 2, 3] as const;
const byteOf = (color: number, i: number): number => (color >>> (8 * i)) & 0xff;

class Slot {
  weight = 0;
  value = 0;
  /** First angle added; the others are averaged as turns from it. */
  reference = 0;
  /** Largest weight so far, of a channel that cannot be mixed. */
  best = 0;
  readonly bytes = [0, 0, 0, 0];

  constructor(readonly channel: Channel) {}

  clear(): void {
    this.weight = 0;
    this.value = 0;
    this.best = 0;
    this.bytes.fill(0);
  }

  add(v: number, weight: number): void {
    const { blend } = this.channel;
    if (blend === "number") {
      this.value += weight * v;
    } else if (blend === "angle") {
      if (this.weight === 0) this.reference = v;
      this.value += weight * angleDelta(this.reference, v);
    } else if (blend === "color") {
      for (const i of BYTES) this.bytes[i] = (this.bytes[i] as number) + weight * byteOf(v, i);
    } else if (weight >= this.best) {
      this.best = weight;
      this.value = v;
    }
    this.weight += weight;
  }

  /** Turns the sums into the value. */
  settle(): void {
    const { blend } = this.channel;
    if (blend === "number") this.value /= this.weight;
    else if (blend === "angle") this.value = this.reference + this.value / this.weight;
    else if (blend === "color") {
      let color = 0;
      for (const i of BYTES) {
        const byte = Math.floor((this.bytes[i] as number) / this.weight + 0.5);
        color |= v2.clamp(byte, 0, 0xff) << (8 * i);
      }
      this.value = color >>> 0;
    }
  }

  cover(v: number, weight: number): void {
    const { blend } = this.channel;
    if (weight === 1) this.value = v;
    else if (blend === "number") this.value = v2.lerpScalar(this.value, v, weight);
    else if (blend === "angle") this.value += weight * angleDelta(this.value, v);
    else if (blend === "color") this.value = mixColor(this.value, v, weight);
    else if (weight >= 0.5) this.value = v;
  }
}

/**
 * Mixes the clips of one entity and writes each field once, after everything is mixed: integer fields are rounded
 * once, and no half-mixed value is ever visible. Used as `begin`, `add`..., `settle`, then `cover` and `addDelta`,
 * then `write`.
 */
export class Mixer {
  constructor(private readonly output: (channel: Channel) => Channel["output"]) {}

  private readonly slots = new Map<Channel, Slot>();
  private readonly used: Slot[] = [];
  private readonly inUse = new Set<Channel>();

  begin(): void {
    this.used.length = 0;
    this.inUse.clear();
  }

  add(clip: Clip, time: number, weight: number): void {
    if (weight <= 0) return;
    for (const track of clip.tracks) this.use(track.channel).add(track.sample(time), weight);
  }

  /** A field that only some of the clips animate rests at its value in `reset`, or follows those clips alone. */
  settle(reset: Clip | undefined): void {
    for (const track of reset?.tracks ?? []) {
      const slot = this.use(track.channel);
      const missing = 1 - slot.weight;
      if (missing > 1e-9) slot.add(track.sample(0), missing);
    }
    for (const slot of this.used) slot.settle();
  }

  /** Replaces the mixed values, as far as `weight` goes, where `clip` has a track. */
  cover(clip: Clip, time: number, weight: number): void {
    if (weight <= 0) return;
    for (const track of clip.tracks) {
      const below = this.inUse.has(track.channel);
      this.use(track.channel).cover(track.sample(time), below ? weight : 1);
    }
  }

  /** Adds how much `clip` differs from its own first frame. Only numbers and angles can be added. */
  addDelta(clip: Clip, time: number, weight: number): void {
    for (const track of clip.tracks) {
      const { channel } = track;
      if (channel.blend !== "number" && channel.blend !== "angle") continue;
      if (!this.inUse.has(channel)) {
        throw new Error(
          `[animation] "${clip.name}" is added to ${channel.path}, which nothing else animates; give it a value in the reset clip`,
        );
      }
      this.use(channel).value += weight * (track.sample(time) - track.sample(0));
    }
  }

  /** Writes the values where `targetOf` finds an entity, and tells `written` about each. */
  write(targetOf: TargetOf, written?: (target: EntityId, channel: Channel) => void): void {
    for (const { channel, value } of this.used) {
      const output = this.output(channel);
      if (!output) continue;
      const target = targetOf(channel, output);
      if (target === undefined) continue;
      output.set(target, value);
      written?.(target, channel);
    }
  }

  /** Every mixed value, written or not. */
  forEach(fn: (channel: Channel, value: number) => void): void {
    for (const { channel, value } of this.used) fn(channel, value);
  }

  /** Stores what the fields hold now. */
  capture(targetOf: TargetOf, store: (channel: Channel, value: number) => void): void {
    for (const { channel } of this.used) {
      // What cannot be mixed switches at once.
      if (channel.blend === "discrete") continue;
      const output = this.output(channel);
      if (!output) continue;
      const target = targetOf(channel, output);
      if (target !== undefined) store(channel, output.get(target));
    }
  }

  /** Mixes stored values in, where there are any. */
  fadeFrom(stored: ReadonlyMap<number, number>, share: number): void {
    for (const slot of this.used) {
      const value = stored.get(slot.channel.key);
      if (value !== undefined) slot.cover(value, 1 - share);
    }
  }

  private use(channel: Channel): Slot {
    let slot = this.slots.get(channel);
    if (!slot) this.slots.set(channel, (slot = new Slot(channel)));
    if (!this.inUse.has(channel)) {
      this.inUse.add(channel);
      slot.clear();
      this.used.push(slot);
    }
    return slot;
  }
}
