import { defineRawResource, type SnapshotRingOptions } from "@takten/ecs";
import { hashString } from "@takten/math";
import { CurrentApp, type App, type Plugin } from "@takten/core";
import { layoutHash, replayPlugin } from "@takten/replay";
import { Context, Effect, Layer } from "effect";

import { FinalEvents } from "./finalEvents";
import type { NetInput } from "./input";

export interface NetOptions {
  /**
   * `rollback` guesses input that has not arrived and corrects the steps that guessed wrong.
   * `lockstep` waits for it: nothing is ever corrected, but actions take effect `inputDelay` steps late.
   */
  readonly mode: "rollback" | "lockstep";
  /** Most players at once, 1 to 16. */
  readonly seats: number;
  readonly input: NetInput;
  /** Changes whenever two builds could behave differently. Machines with different versions do not connect. */
  readonly version: string;
  /** Most steps that may run on guessed input, and so the most that one correction re-runs. Rollback only; default 12. */
  readonly maxPrediction?: number;
  /** Local prediction history. Peers may use different storage modes. */
  readonly history?: SnapshotRingOptions;
  /**
   * How often, in steps, the state is hashed and copied to compare it between machines. A difference is then found up
   * to this many steps late: use 1 during development to find the exact step. About a second of copies is kept.
   * Default 10.
   */
  readonly checkpointEvery?: number;
  /**
   * Most seconds a machine may take from connecting until it plays, and may be more than a second behind later, e.g. after
   * a desync. Input is kept for that long: `byteLength` + 1 bytes per step and seat. 5 to 600, default 60.
   */
  readonly maxCatchUp?: number;
}

/** The order of a frame callback that comes before those of the game. */
export const FIRST = -1e9;

export interface NetConfig extends Required<Omit<NetOptions, "history">> {
  readonly history?: SnapshotRingOptions;
  /** Has to be equal on all machines. */
  readonly fingerprint: string;
  /** Bounded input layout identifier sent in the handshake. */
  readonly inputLayout: string;
  /** Who still plays once a session is closed and the App goes on by itself. */
  seatsAlone: number | undefined;
  /** Runs steps again with `run`. Presentation can look at the World before and after. */
  correct: (run: () => void) => void;
  /** Profiler observers are scoped to an active measurement, outside the World. */
  readonly corrections: Set<(steps: number, ms: number) => void>;
  /** The World continues from a state of the host, which has nothing to do with the one before. */
  loaded: () => void;
  readonly finalEvents: FinalEvents;
  activeSessionClose?: () => void;
}

export class Net extends Context.Service<Net, NetConfig>()("@takten/net/Net") {}

/**
 * Which seats have a player. Input of the simulation, so it belongs into the `inputs` of a recording.
 * Systems use `readSeats`.
 */
export const NetSeats = defineRawResource("NetSeats", 8, { align: 4 });

/** Bit `i` is seat `i`: those taken in this step, and those taken in the step before. */
function seatMasks({ buffer, byteOffset }: Readonly<Uint8Array>): Uint32Array {
  return new Uint32Array(buffer, byteOffset, 2);
}

/** Sets who plays in the step that follows; bit `i` is seat `i`. A session does it; for tests and tools without one. */
export function writeSeats(app: App, taken: number): void {
  const masks = seatMasks(app.world.rawResource(NetSeats));
  masks[1] = masks[0] as number;
  masks[0] = taken;
}

export interface SeatReader {
  taken(seat: number): boolean;
  /** True for one step, when a player takes or retakes the seat. */
  joined(seat: number): boolean;
  /** True for one step, the first without the player. */
  left(seat: number): boolean;
}

/** For systems that spawn and remove players. */
export function readSeats(app: App): SeatReader {
  const masks = seatMasks(app.world.readRawResource(NetSeats));
  const has = (index: 0 | 1, seat: number) => ((masks[index] as number) & (1 << seat)) !== 0;
  return {
    taken: (seat) => has(0, seat),
    joined: (seat) => has(0, seat) && !has(1, seat),
    left: (seat) => has(1, seat) && !has(0, seat),
  };
}

function checkedInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`[net] ${name} must be a whole number from ${min} to ${max}, got ${value}`);
  }
  return value;
}

/** What the App needs for `hostGame` and `joinGame`. Every machine adds it with the same options. */
export function netPlugin(options: NetOptions): Plugin {
  const { mode, input, version } = options;
  const seats = checkedInteger("seats", options.seats, 1, 16);
  const blockBytes = checkedInteger("input.byteLength", input.byteLength, 1, 1024);
  const checkpointEvery = checkedInteger("checkpointEvery", options.checkpointEvery ?? 10, 1, 60);
  // With the new steps of a frame on top, 30 stays within core's `ROLLBACK_WINDOW`: no corrected event comes too late.
  const maxPrediction =
    mode === "lockstep" ? 0 : checkedInteger("maxPrediction", options.maxPrediction ?? 12, 1, 30);
  const maxCatchUp = checkedInteger("maxCatchUp", options.maxCatchUp ?? 60, 5, 600);
  return {
    name: "net",
    build(b) {
      if (!b.options.deterministic) {
        throw new Error(`[net] ${mode} needs createApp({ deterministic: true })`);
      }
      if (mode === "rollback" && !b.options.rollback) {
        throw new Error("[net] rollback needs createApp({ rollback: true })");
      }
      b.use(replayPlugin);
      b.resource(NetSeats, ...input.resources);
      b.provide(Net, {
        backend: "net",
        capabilities: { deterministic: true, rollback: true },
        layer: Layer.effect(
          Net,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const signature = JSON.stringify(input.resources.map((r) => [r.name, r.byteLength]));
            const format =
              /^Input:(v[0-9]{1,3})x/.exec(input.resources[0]?.name ?? "")?.[1] ?? "raw";
            const inputLayout = `${format}:${blockBytes}:${hashString(signature).toString(16)}`;
            const config: NetConfig = {
              mode,
              seats,
              input,
              version,
              maxPrediction,
              history: options.history,
              checkpointEvery,
              maxCatchUp,
              inputLayout,
              fingerprint: [
                inputLayout,
                mode,
                seats,
                blockBytes,
                checkpointEvery,
                maxCatchUp,
                layoutHash(app),
                hashString(version).toString(16),
              ].join("/"),
              seatsAlone: undefined,
              correct: (run) => run(),
              corrections: new Set(),
              loaded: () => {},
              finalEvents: new FinalEvents(app),
            };
            yield* Effect.addFinalizer(() => Effect.sync(() => config.activeSessionClose?.()));
            return config;
          }),
        ),
      });
      b.beforeStep("net.seats", (app) => {
        const config = app.get(Net);
        return () => {
          config.finalEvents.beforeStep();
          if (config.seatsAlone !== undefined) writeSeats(app, config.seatsAlone);
        };
      });
      b.frame(
        "net.finalEvents",
        (app) => {
          const { finalEvents } = app.get(Net);
          return () => finalEvents.deliver();
        },
        FIRST,
      );
    },
  };
}

export { checkedInteger };
