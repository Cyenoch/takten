import type { RawResourceDef } from "@takten/ecs";
import type { App } from "@takten/core";
import { formatDivergence, ReplayPlayer, resolveInputs, writeInputs } from "@takten/replay";

import type { ProblemReport } from "./report";

export interface ReplayReportOptions {
  readonly inputs: readonly RawResourceDef[];
  /** Step hooks that would write live input; turned off. Default `["input.sample"]`. */
  readonly inputHooks?: readonly string[];
}

export interface ReplayedReport {
  /** What the step threw that failed for the player. */
  readonly error?: unknown;
  /** Set if the game computed something else than for the player before that, e.g. because it is another build. */
  readonly divergence?: string;
}

/**
 * Plays a report in a fresh App, whose scene is spawned and which has `replayPlugin` and the report's seed and step
 * rate. Afterwards the App is in the step that failed for the player, or where the recording ends.
 */
export function replayReport(
  app: App,
  { recording, failingInput }: ProblemReport,
  { inputs, inputHooks }: ReplayReportOptions,
): ReplayedReport {
  const { contentHash, codeHash } = recording;
  const player = new ReplayPlayer(app, recording, {
    inputs,
    contentHash,
    codeHash,
    ...(inputHooks && { inputHooks }),
  });
  try {
    if (player.run({ stopAtDivergence: true })) {
      return { divergence: formatDivergence(player) };
    }
    if (!failingInput) return {};
    writeInputs(app.world, resolveInputs(app.world, inputs), failingInput);
    try {
      app.step();
    } catch (error) {
      return { error };
    }
    return {};
  } finally {
    player.dispose();
  }
}
