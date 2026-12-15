import { SnapshotBuffer } from "@takten/ecs";
import type { App } from "@takten/core";
import { diffWorlds, type EntityDifference } from "@takten/replay";

import { copyOfState } from "./worldCopy";

export interface SyncTestOptions {
  /** Steps to run. */
  readonly steps: number;
  /** After every step, this many steps run again. Use the netcode's `maxPrediction`. */
  readonly depth: number;
  /**
   * Writes the input of a step, the same each time it runs. Without it, every step has the input the World contains.
   * Turn off live input: `app.setStepHookEnabled("input.sample", false)`.
   */
  readonly input?: (app: App, step: number) => void;
}

/** A step that computed something else when it ran again, from the same state and input. */
export interface SyncFault {
  readonly step: number;
  /** The first run is `expected`. Empty if a resource, the RNG or the bookkeeping of entity slots differs. */
  readonly differences: readonly EntityDifference[];
}

/**
 * Finds what makes a game go out of sync, without a network: state that is not in the World, so that a rollback does
 * not undo it. Returns the first step that differs, or undefined. Needs `createApp({ rollback: true })`.
 */
export function syncTest(
  app: App,
  { steps, depth, input }: SyncTestOptions,
): SyncFault | undefined {
  if (!app.options.rollback) {
    throw new Error("[net] a sync test needs createApp({ rollback: true })");
  }
  if (!Number.isInteger(depth) || depth < 1) {
    throw new RangeError(
      `[net] sync test: depth must be a whole number of at least 1, got ${depth}`,
    );
  }
  const { world } = app;
  /** The states before the last `depth` steps and after the last one. */
  const states: { readonly hash: number; readonly buffer: SnapshotBuffer }[] = [];
  const keep = (buffer = new SnapshotBuffer()) => {
    states.push({ hash: world.stateHash(), buffer });
    buffer.capture(world);
  };
  keep();
  const run = () => {
    input?.(app, app.stepIndex);
    app.step();
  };
  for (let i = 0; i < steps; i++) {
    run();
    keep(states.length > depth ? states.shift()?.buffer : undefined);

    world.restore((states[0] as (typeof states)[0]).buffer.bytes);
    for (const { hash, buffer } of states.slice(1)) {
      const step = app.stepIndex;
      run();
      if (world.stateHash() === hash) continue;
      const again = copyOfState(world, world.snapshot());
      const first = copyOfState(world, buffer.bytes);
      return { step, differences: diffWorlds(first, again) };
    }
  }
  return undefined;
}

/** One line for logs and the command line. */
export function formatSyncFault({ step, differences }: SyncFault): string {
  const [first] = differences;
  const start = `step ${step} computes something else when it runs again`;
  if (!first) return `${start}: a resource, the RNG or the order of entities differs`;
  const [field] = first.fields;
  if (!field) {
    const run = first.in === "expected" ? "first" : "second";
    return `${start}: entity ${first.entity} only exists in the ${run} run`;
  }
  const name = field.field === undefined ? field.component : `${field.component}.${field.field}`;
  const values = [field.expected, field.actual].map((value) => JSON.stringify(value) ?? "nothing");
  return `${start}: entity ${first.entity} ${name} was ${values[0]}, then ${values[1]}`;
}
