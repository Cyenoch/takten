import type { App } from "@takten/core";
import type { SandboxStorage } from "@takten/platform";
import {
  base64ToBytes,
  formatDivergence,
  layoutHash,
  ReplayError,
  ReplayPlayer,
  resolveInputs,
  writeInputs,
} from "@takten/replay";
import {
  compareReproBoundary,
  describeReport,
  redactReproString,
  reproExpectedHash,
  reproGaps,
  type ReplayResult,
  type ReplaySource,
  type ReproGap,
  type TaktenRepro,
} from "@takten/report";
import { ComponentRegistry, type ResolveAsset, type SceneLaunch } from "@takten/scene";
import { resolveWithAssets, type GameModule } from "./createGameApp";
import { trackerForWorld } from "./entityRef";
import { applyReproInitial, applyReproBoundary } from "./reproPatch";
import type { RunHashes } from "./runHashes";

export interface ReproductionOptions {
  readonly registry?: ComponentRegistry;
  readonly resolveAsset?: ResolveAsset;
  readonly launch?: SceneLaunch;
  readonly through?: number;
  readonly storage?: SandboxStorage;
  readonly serviceGap?: () => ReproGap | undefined;
  readonly onBoundary?: (step: number) => void;
  readonly continueAfterDivergence?: boolean;
  readonly allowChangedBuild?: boolean;
}

export function replayFailure(error: unknown): ReplayResult {
  const summary = redactReproString(error instanceof Error ? error.message : String(error));
  const layout = summary.includes("LAYOUT_MISMATCH");
  const setup = layout || summary.includes("SETUP_MISMATCH") || summary.includes("CANNOT_RESTORE");
  const field = layout ? "layoutHash" : summary.match(/SETUP_MISMATCH\] ([^ ]+)/)?.[1];
  return {
    verdict: setup ? "incompatible" : "invalid",
    checked: null,
    diverged: true,
    summary,
    ...(field && { field }),
  };
}

function launchIdentity(launch: SceneLaunch) {
  return launch.kind === "layout"
    ? [launch.intent, launch.kind, launch.file]
    : [
        launch.intent,
        launch.kind,
        launch.id,
        launch.layout,
        launch.embedded,
        launch.paramsJson,
        launch.inputJson,
      ];
}

export function checkReproSetup(
  app: App,
  bundle: TaktenRepro,
  hashes: RunHashes,
  launch?: SceneLaunch,
  allowChangedBuild = false,
): void {
  const mismatch = (field: string, expected: unknown, actual: unknown) => {
    if (expected === actual) return;
    const revision =
      bundle.formatVersion === 2 && bundle.revision
        ? ` (recorded revision ${bundle.revision})`
        : "";
    throw new ReplayError(
      field === "layoutHash" ? "LAYOUT_MISMATCH" : "SETUP_MISMATCH",
      `${field} expected ${String(expected)}, got ${String(actual)}${revision}`,
    );
  };
  mismatch("seed", bundle.seed, app.options.seed ?? 1);
  mismatch("stepRate", bundle.stepRate, app.options.stepRate ?? 60);
  mismatch("layoutHash", bundle.layoutHash, layoutHash(app));
  if (bundle.formatVersion === 2) {
    mismatch("engineVersion", bundle.environment.engineVersion, "takten-0.1");
    if (launch)
      mismatch(
        "launch",
        JSON.stringify(launchIdentity(bundle.launch)),
        JSON.stringify(launchIdentity(launch)),
      );
  }
  if (!allowChangedBuild) {
    mismatch("contentHash", bundle.contentHash, hashes.contentHash);
    mismatch("codeHash", bundle.codeHash, hashes.codeHash);
  }
}

/** Yields every reached boundary, including the start. Consumers can interrupt inspection by closing the iterator. */
export function* reproductionSteps(
  app: App,
  game: Pick<GameModule, "inputs">,
  parsed: ReplaySource,
  hashes: RunHashes,
  options: ReproductionOptions = {},
): Generator<number, ReplayResult> {
  const { recording } = parsed;
  const bundle = parsed.kind === "repro" ? parsed.bundle : undefined;
  const report = parsed.kind === "report" ? parsed.report : undefined;
  const { firstStep } = recording;
  const endStep = firstStep + recording.steps.length;
  // A recording can retain an input suffix after an attempt crashed. Exact replay
  // stops on that incident. An explicit boundary query can use the captured suffix.
  const fault = bundle?.diagnostics.fault;
  const through = options.through ?? fault?.restoredStep ?? endStep;
  const originalEndStep =
    bundle?.formatVersion === 2 ? bundle.originalEndStep : (bundle?.endStep ?? endStep);
  const bounds = {
    firstStep,
    currentStep: bundle?.currentStep ?? endStep,
    endStep,
    originalEndStep,
  };
  if (!Number.isInteger(through) || through < firstStep || through > endStep)
    return {
      ...bounds,
      ...replayFailure(`boundary ${through} outside retained range ${firstStep}..${endStep}`),
    };
  const gaps = bundle ? reproGaps(bundle, recording) : [];
  const registry = options.registry ?? new ComponentRegistry();
  const resolveAsset = options.resolveAsset ?? resolveWithAssets(app);
  const trackSpawned = bundle?.stepOverrides.some((write) => write.entity.startsWith("#")) ?? false;
  const onBoundary = (step: number) => {
    if (bundle) {
      if (step === firstStep)
        applyReproInitial(app, bundle, registry, resolveAsset, options.storage);
      else if (trackSpawned) trackerForWorld(app.world).syncWorld(app.world, step - 1);
      try {
        applyReproBoundary(app, bundle, step, registry, options.storage, resolveAsset);
      } catch (error) {
        if (error instanceof ReplayError) throw error;
        throw new ReplayError("BAD_FORMAT", `boundary ${step}: ${String(error)}`);
      }
    }
    options.onBoundary?.(step);
  };
  const incomplete = (gap: ReproGap): ReplayResult => ({
    ...bounds,
    verdict: "incomplete",
    diverged: true,
    step: gap.step,
    gaps: [gap, ...gaps.filter((g) => g !== gap)],
    summary: `incomplete at boundary ${gap.step}: ${gap.reason}`,
    checked:
      gap.step <= firstStep
        ? null
        : { from: firstStep, through: Math.min(gap.step - 1, app.stepIndex) },
  });
  let player: ReplayPlayer | undefined;
  let firstFailure: ReplayResult | undefined;
  try {
    if (bundle) checkReproSetup(app, bundle, hashes, options.launch, options.allowChangedBuild);
    player = new ReplayPlayer(app, recording, {
      inputs: game.inputs,
      ...hashes,
      onBoundary,
      ...(bundle && { expectedHash: (step: number) => reproExpectedHash(bundle, recording, step) }),
    });
    for (;;) {
      const step = player.position;
      const gap = options.serviceGap?.() ?? gaps[0];
      if (!firstFailure && gap && gap.step <= step) firstFailure = incomplete(gap);
      const divergence = player.divergence;
      if (!firstFailure && divergence) {
        const initial = divergence.step < firstStep;
        firstFailure = bundle
          ? compareReproBoundary(bundle, recording, step, divergence.actualHash)
          : {
              ...bounds,
              verdict: initial ? "initial-mismatch" : "diverged",
              diverged: true,
              checked: { from: firstStep, through: step },
              step: initial ? firstStep : divergence.step,
              expectedHash: divergence.expectedHash,
              actualHash: divergence.actualHash,
              summary: formatDivergence(player),
            };
      }
      yield step;
      if (firstFailure && firstFailure.verdict !== "incomplete" && !options.continueAfterDivergence)
        return firstFailure;
      if (step === through) break;
      player.step();
    }
    if (firstFailure) return firstFailure;
    const checked = { from: firstStep, through };
    const finalHash = app.world.stateHash();
    const result = { ...bounds, checked, finalHash };
    const expectedError = report?.error ?? fault;
    const failed =
      report?.failingInput ??
      (bundle?.formatVersion === 2 && bundle.evidence.failingInput !== undefined
        ? base64ToBytes(bundle.evidence.failingInput)
        : undefined);
    if (options.through === undefined && (expectedError || failed)) {
      const step = fault?.step ?? through + 1;
      if (!failed || (fault && fault.restoredStep !== through))
        return incomplete({ step, reason: "missing matching input for the failed step" });
      const prefix = report ? redactReproString(describeReport(report)) + "\n\n" : "";
      writeInputs(app.world, resolveInputs(app.world, game.inputs), failed);
      try {
        app.step();
      } catch (error) {
        const gap = options.serviceGap?.();
        if (gap) return incomplete(gap);
        const message = redactReproString(error instanceof Error ? error.message : String(error));
        const same =
          expectedError &&
          message === redactReproString(expectedError.message) &&
          (!report?.error || (error instanceof Error && error.name === report.error.name));
        if (same)
          return {
            ...result,
            step,
            verdict: "reproduced-fault",
            diverged: false,
            summary: `${prefix}the error came back at step ${step}: ${message}`,
          };
        return {
          ...result,
          step,
          verdict: "diverged",
          diverged: true,
          summary: `${prefix}unexpected error at step ${step}: ${message}`,
        };
      }
      return {
        ...result,
        step,
        verdict: "diverged",
        diverged: true,
        summary: `${prefix}no error in ${app.stepIndex} steps`,
      };
    }
    if (options.through === undefined && originalEndStep > endStep)
      return incomplete(gaps[0] ?? { step: endStep + 1, reason: "missing original suffix" });
    if (
      parsed.kind === "recording" &&
      !options.allowChangedBuild &&
      (player.codeChanged || player.contentChanged)
    ) {
      const field = player.codeChanged ? "codeHash" : "contentHash";
      return {
        ...result,
        field,
        verdict: "incompatible",
        diverged: true,
        summary: `${field} changed since the recording`,
      };
    }
    return {
      ...result,
      verdict: "verified",
      diverged: false,
      summary: bundle
        ? `${formatDivergence(player)}; checked boundaries ${firstStep}..${through}, hash ${finalHash}`
        : formatDivergence(player),
    };
  } catch (error) {
    const gap = options.serviceGap?.();
    if (gap && !firstFailure) return incomplete(gap);
    // An invalid field is still invalid even if a preceding boundary lacked a hash.
    if (firstFailure?.verdict === "incomplete" && !(error instanceof ReplayError))
      return firstFailure;
    return { ...bounds, ...replayFailure(error) };
  } finally {
    player?.dispose();
  }
}

export function verifyReproduction(
  app: App,
  game: Pick<GameModule, "inputs">,
  parsed: ReplaySource,
  hashes: RunHashes,
  options: ReproductionOptions = {},
): ReplayResult {
  const steps = reproductionSteps(app, game, parsed, hashes, options);
  let result = steps.next();
  while (!result.done) result = steps.next();
  return result.value;
}
