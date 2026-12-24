import type { RawResourceDef } from "@takten/ecs";
import type { Plugin } from "@takten/core";
import { jsonLinesFormatter, type RingSink } from "@takten/log";
import { createRecorder } from "@takten/replay";

import type { ProblemReport } from "./report";

export interface ReporterOptions {
  /** `import.meta.env.BUILD_ID`. */
  readonly buildId: string;
  /** Every raw resource the game reads as input: what `src/main.ts` exports as `inputs`. */
  readonly inputs: readonly RawResourceDef[];
  /** One of the sinks in `configureLogging`. */
  readonly recent: Pick<RingSink, "records">;
  /** Asked when a report is made. */
  readonly device?: () => ProblemReport["device"];
  /** How many log records a report has. Default 200. */
  readonly records?: number;
  /** At least this many of the last steps are in a report, at most twice as many. Default 18000, 5 minutes at 60 per second. */
  readonly keepSteps?: number;
}

export interface Reporter {
  readonly plugin: Plugin;
  /** Call it when something went wrong, with the error if there is one. The game may be in the middle of a step. */
  report(error?: unknown): ProblemReport;
}

/** Records the last minutes of the session, so that a problem can be reported when it happens. */
export function createReporter(options: ReporterOptions): Reporter {
  const {
    buildId,
    inputs,
    recent,
    device = () => ({}),
    records = 200,
    keepSteps = 18_000,
  } = options;
  const recorder = createRecorder({ inputs, contentHash: buildId, codeHash: buildId, keepSteps });
  /** The input of the step that is running, or that threw. */
  let running: Uint8Array | null = null;

  const plugin: Plugin = {
    name: "report",
    build(b) {
      b.use(recorder.plugin);
      b.system("first", "report.captureInput", ({ world }) => {
        const activeInputs = inputs.filter((def) => world.hasResource(def));
        const totalBytes = activeInputs.reduce((sum, def) => sum + def.byteLength, 0);
        const scratch = new Uint8Array(totalBytes);
        return () => {
          let at = 0;
          for (const def of activeInputs) {
            scratch.set(world.readRawResource(def), at);
            at += def.byteLength;
          }
          running = scratch;
        };
      });
      b.startup((app) => {
        app.onAfterStep(() => void (running = null));
      });
    },
  };

  return {
    plugin,
    report(error) {
      return {
        buildId,
        device: device(),
        error: error === undefined ? null : describeError(error),
        log: recent.records().slice(-records).map(jsonLinesFormatter),
        recording: recorder.recording(),
        failingInput: running ? running.slice() : null,
      };
    },
  };
}

function describeError(error: unknown): NonNullable<ProblemReport["error"]> {
  if (!(error instanceof Error)) return { name: typeof error, message: String(error), stack: "" };
  const { name, message, stack = "" } = error;
  return { name, message, stack };
}
