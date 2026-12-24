import { defineRawResource, type RawResourceDef } from "@takten/ecs";
import type { App } from "@takten/core";

/** What every player sends for every step, as a block of bytes whose meaning only the game knows. */
export interface NetInput {
  /** Arena resources that have to be registered. */
  readonly resources: readonly RawResourceDef[];
  /** Bytes of one player's block. Small blocks that rarely change are cheaper to send and easier to predict. */
  readonly byteLength: number;
  /** The step hook that samples local input into the Arena; it is off while a session runs. */
  readonly liveHook?: string;
  /**
   * Reads this machine's player. Called once per step, in order, ahead of the step that uses it.
   * `out` holds the block of the step before.
   */
  sample(app: App, step: number, out: Uint8Array): void;
  /** Puts a block into the Arena, for the step that follows. All zeros for a seat without a player. */
  write(app: App, seat: number, block: Uint8Array): void;
  /** Guesses the block that follows `block` (and may be the same buffer as `out`). Default: the same again. */
  predict?(block: Uint8Array, out: Uint8Array): void;
  /** Whether an honest player can send this block. One that cannot be is a reason to disconnect. Default: always. */
  isValid?(block: Uint8Array): boolean;
}

export interface BlockInputOptions extends Pick<
  NetInput,
  "byteLength" | "sample" | "predict" | "isValid"
> {
  readonly name: string;
  readonly seats: number;
}

export interface BlockInput extends NetInput {
  /** The block of a seat in the current step, for systems. The view stays valid. */
  read(app: App, seat: number): Uint8Array;
}

/** Input in a format of the game's own, one block per seat. */
export function blockInput(options: BlockInputOptions): BlockInput {
  const { name, seats, byteLength, sample, predict, isValid } = options;
  const resource = defineRawResource(`NetInput:${name}`, seats * byteLength);
  const read = (app: App, seat: number) =>
    app.world.readRawResource(resource).subarray(seat * byteLength, (seat + 1) * byteLength);
  return {
    resources: [resource],
    byteLength,
    sample,
    ...(predict && { predict }),
    ...(isValid && { isValid }),
    read,
    write(app, seat, block) {
      const target = read(app, seat);
      app.world.markMutated();
      target.set(block);
    },
  };
}
