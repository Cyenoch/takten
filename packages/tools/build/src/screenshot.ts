import { CliUsageError, type ToolHost } from "@takten/tools-host";
import { Effect } from "effect";

import { PlayedGame, type CapturedShot, type PlayOptions } from "./playedGame";
import type { ScreenshotScenario } from "./screenshotScript";
import type { DevServerServices } from "./services";

export type CapturedCheckpoint = CapturedShot;

export interface ScreenshotResult {
  readonly cameras?: CapturedShot["cameras"];
  readonly bytes: Uint8Array;
  readonly state: PlayedGame["state"];
  readonly step: number;
  readonly checkpoints: readonly CapturedCheckpoint[];
}

export interface CaptureScreenshotOptions extends PlayOptions {
  readonly step?: number | undefined;
  readonly scenario?: ScreenshotScenario | undefined;
  /** Whether to capture a final screenshot after the scenario/step completes (default: `true`). */
  readonly captureFinal?: boolean | undefined;
}

async function advanceToStep(
  game: PlayedGame,
  currentStep: number,
  targetStep: number,
): Promise<number> {
  let at = currentStep;
  while (at < targetStep) {
    const next = await game.frames({}, targetStep - at);
    if (next.step <= at) return next.step;
    at = next.step;
  }
  return at;
}

/**
 * Opens the project in `PlayedGame`, optionally executes a TypeScript/JavaScript scenario script,
 * advances to `step` if requested, and returns the final PNG bytes, step, and any `game.shot(...)` captures.
 * Always closes webview and server resources via `Effect.scoped` even when a wait, assertion, or capture fails.
 */
export function captureScreenshot(
  host: ToolHost | DevServerServices,
  { step, scenario, captureFinal = true, ...options }: CaptureScreenshotOptions,
): Effect.Effect<ScreenshotResult, unknown> {
  return Effect.scoped(
    Effect.gen(function* () {
      const { game, state } = yield* PlayedGame.open(host, options);
      return yield* Effect.tryPromise({
        try: async () => {
          let currentStep = state.step;
          if (scenario !== undefined) {
            await scenario(game);
            currentStep = game.state.step;
            if (step !== undefined && currentStep > step) {
              throw new CliUsageError({
                message: `--step (${step}) is earlier than step ${currentStep} reached by scenario`,
              });
            }
          }
          const targetStep = step ?? (scenario === undefined ? 0 : currentStep);
          if (currentStep < targetStep) {
            currentStep = await advanceToStep(game, currentStep, targetStep);
          }
          if (currentStep !== targetStep) {
            throw new Error(
              `[run] picture unavailable at step ${targetStep}: reached step ${currentStep}`,
            );
          }
          const frame = captureFinal ? await game.capture() : undefined;
          return {
            bytes: frame?.bytes ?? new Uint8Array(0),
            ...(frame && { cameras: frame.cameras }),
            step: currentStep,
            checkpoints: game.shots,
            state: game.state,
          };
        },
        catch: (cause) => cause,
      });
    }),
  );
}

/** A png of the open project after `step` steps (and optional `scenario`). */
export function takeScreenshot(
  host: ToolHost | DevServerServices,
  options: CaptureScreenshotOptions,
): Effect.Effect<Uint8Array, unknown> {
  return Effect.map(captureScreenshot(host, options), (result) => result.bytes);
}
