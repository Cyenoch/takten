import type { SceneSelection } from "@takten/scene/runtime";
import { basename } from "node:path";
import {
  AssetsServiceKey,
  BuildServiceKey,
  bundleCode,
  bundledPreloads,
  capturedCameras,
  type DisplayedFrame,
  PlayedGame,
  looseAssets,
  looseFiles,
  resolveCodeSubpackages,
  scenesInSubpackages,
} from "@takten/build";
import {
  createGameApp,
  withAssetPaths,
  type CodeSubpackageLoaders,
  type GameAppOptions,
  type GameModule,
} from "@takten/build/runtime";
import { logLayer } from "@takten/log/effect";
import { Platform } from "@takten/platform";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import {
  Render,
  summarizeRenderDiagnostic,
  type RenderDiagnosticSummary,
  type RenderFrameDiagnostic,
} from "@takten/render";
import { CliUsageError, importCode, type ToolHost } from "@takten/tools-host";
import { Context, Effect, Layer } from "effect";

export interface RenderAuditBudgets {
  readonly maxGpuMs?: number;
  readonly maxDraws?: number;
  readonly maxBatchBreaks?: number;
  readonly maxTargetBytes?: number;
  readonly maxOver16Fallbacks?: number;
}

export type RenderAuditBudgetMetric =
  "gpuMs" | "draws" | "batchBreaks" | "targetBytes" | "over16FloatFallbacks";

export interface RenderAuditBudgetViolation {
  readonly budget: keyof RenderAuditBudgets;
  readonly metric: RenderAuditBudgetMetric;
  readonly limit: number;
  readonly actual: number | null;
  readonly message: string;
}

export interface RenderAuditBudgetEvaluation {
  readonly budgets: RenderAuditBudgets;
  readonly violations: readonly RenderAuditBudgetViolation[];
  readonly ok: boolean;
}

export interface RenderAuditFrame extends RenderAuditBudgetEvaluation {
  readonly steps: number;
  readonly hash: string;
  readonly cameras: DisplayedFrame["cameras"];
  readonly pending: boolean;
  readonly evidence: ReturnType<typeof frameEvidence>;
  readonly diagnostic: RenderFrameDiagnostic;
  readonly summary: RenderDiagnosticSummary;
}

interface RenderAuditRun {
  readonly scene: string;
  readonly seed: number;
}

export type RenderAuditReport = RenderAuditRun &
  (
    | RenderAuditFrame
    | {
        readonly frames: readonly RenderAuditFrame[];
        readonly ok: boolean;
      }
  );

export interface AuditRenderOptions {
  readonly rendered?: boolean;
  readonly scene?: SceneSelection;
  readonly steps?: number;
  readonly frames?: number;
  readonly seed?: number;
  readonly budgets?: RenderAuditBudgets;
}

const DEFAULT_VIEW_SIZE = { width: 1280, height: 720 } as const;
const MAX_UINT32 = 0xffffffff;

interface BudgetRule {
  readonly budget: keyof RenderAuditBudgets;
  readonly metric: RenderAuditBudgetMetric;
  readonly actual: (summary: RenderDiagnosticSummary) => number | undefined;
}

const BUDGET_RULES: readonly BudgetRule[] = [
  { budget: "maxGpuMs", metric: "gpuMs", actual: (summary) => summary.totalGpuMs },
  { budget: "maxDraws", metric: "draws", actual: (summary) => summary.draws },
  {
    budget: "maxBatchBreaks",
    metric: "batchBreaks",
    actual: (summary) => summary.topBatchBreaks.reduce((sum, entry) => sum + entry.count, 0),
  },
  {
    budget: "maxTargetBytes",
    metric: "targetBytes",
    actual: (summary) => summary.totalTargetBytes,
  },
  {
    budget: "maxOver16Fallbacks",
    metric: "over16FloatFallbacks",
    actual: (summary) => summary.over16FloatFallbacks.length,
  },
];

function assertNonNegativeInt(name: string, value: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > max) {
    throw new CliUsageError({
      message: `[audit-render] ${name} must be a finite integer from 0 to ${max}, got ${String(value)}`,
    });
  }
  return value;
}

/** Validates and normalizes configured render budgets before building or evaluating. */
function normalizeBudgets(budgets: RenderAuditBudgets | undefined): RenderAuditBudgets {
  if (budgets === undefined) return {};
  const normalized: Record<string, number> = {};
  for (const rule of BUDGET_RULES) {
    const limit = budgets[rule.budget];
    if (limit === undefined) continue;
    normalized[rule.budget] = assertNonNegativeInt(rule.budget, limit);
  }
  return normalized as RenderAuditBudgets;
}

/** Validates budget thresholds and evaluates `summary` against any configured render budgets. */
export function evaluateRenderBudgets(
  summary: RenderDiagnosticSummary,
  budgets: RenderAuditBudgets = {},
): RenderAuditBudgetEvaluation {
  const normalized = normalizeBudgets(budgets);
  const violations: RenderAuditBudgetViolation[] = [];

  for (const rule of BUDGET_RULES) {
    const limit = normalized[rule.budget];
    if (limit === undefined) continue;
    const actual =
      summary.backend === "none" && summary.passes === 0 ? undefined : rule.actual(summary);
    if (actual === undefined || actual > limit) {
      violations.push({
        budget: rule.budget,
        metric: rule.metric,
        limit,
        actual: actual ?? null,
        message:
          actual === undefined
            ? `${rule.metric} unavailable for ${rule.budget} budget ${limit}`
            : `${rule.metric} ${actual} exceeds ${rule.budget} budget ${limit}`,
      });
    }
  }

  return {
    budgets: normalized,
    violations,
    ok: violations.length === 0,
  };
}

function frameEvidence(diagnostic: RenderFrameDiagnostic) {
  const measured = diagnostic.backend !== "none";
  const work = measured ? "measured" : diagnostic.passes.length ? "estimated" : "unavailable";
  const timed =
    measured &&
    diagnostic.passes.length > 0 &&
    diagnostic.passes.every(
      ({ gpuMs }) => gpuMs !== undefined && Number.isFinite(gpuMs) && gpuMs >= 0,
    );
  return {
    gpuMs: timed ? "measured" : "unavailable",
    draws: work,
    batchBreaks: work,
    over16FloatFallbacks: work,
    uploadBytes: measured ? "measured" : "unavailable",
    spatial: diagnostic.spatial ? work : "unavailable",
    geometryBytes: diagnostic.spatial ? work : "unavailable",
    textureBytes: diagnostic.spatial ? "estimated" : "unavailable",
    targetBytes: work === "unavailable" ? "unavailable" : "estimated",
  } as const;
}

function auditSample(
  {
    step,
    hash,
    cameras,
    pending,
    diagnostic,
  }: DisplayedFrame & { readonly pending: boolean; readonly diagnostic: RenderFrameDiagnostic },
  budgets: RenderAuditBudgets,
): RenderAuditFrame {
  const evidence = frameEvidence(diagnostic);
  const summary = summarizeRenderDiagnostic(diagnostic);
  // Only a complete set of timestamped passes gives a frame time.
  const complete = evidence.gpuMs === "measured" ? summary : { ...summary, totalGpuMs: undefined };
  return {
    steps: step,
    hash,
    cameras,
    pending,
    evidence,
    diagnostic,
    summary: complete,
    ...evaluateRenderBudgets(complete, budgets),
  };
}

function auditReport(
  scene: string,
  seed: number,
  captured: readonly RenderAuditFrame[],
): RenderAuditReport {
  return captured.length === 1
    ? { scene, seed, ...captured[0]! }
    : { scene, seed, frames: captured, ok: captured.every((frame) => frame.ok) };
}

/** Resolves an optional CLI/MCP scene argument (exact path or unambiguous scene name) against compiled scenes. */
export function resolveScenePath(sceneFiles: readonly string[], requested: string): string {
  const trimmed = requested.trim();
  if (trimmed.length === 0) {
    throw new CliUsageError({ message: "[audit-render] scene must not be empty" });
  }
  if (sceneFiles.includes(trimmed)) return trimmed;

  const normalized = trimmed.replaceAll("\\", "/");
  if (sceneFiles.includes(normalized)) return normalized;

  const candidates = sceneFiles.filter(
    (file) =>
      file === `${normalized}.scene` ||
      file === `scenes/${normalized}` ||
      file === `scenes/${normalized}.scene` ||
      basename(file, ".scene") === normalized,
  );
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length > 1) {
    throw new Error(
      `[audit-render] ambiguous scene "${requested}" matches multiple scenes: ${candidates.join(", ")}`,
    );
  }
  throw new Error(
    `[audit-render] unknown scene "${requested}"; available scenes: ${sceneFiles.length > 0 ? sceneFiles.join(", ") : "(none)"}`,
  );
}

/** Formats a render audit report as concise human-readable lines for terminal output. */
export function formatRenderAuditReport(report: RenderAuditReport): readonly string[] {
  if ("frames" in report) {
    return report.frames.flatMap((frame) =>
      formatRenderAuditReport({ ...frame, scene: report.scene, seed: report.seed }),
    );
  }
  const { scene, steps, seed, summary, violations, ok } = report;
  const breakCount = summary.topBatchBreaks.reduce((sum, entry) => sum + entry.count, 0);
  const gpuText = summary.totalGpuMs === undefined ? "n/a" : `${summary.totalGpuMs.toFixed(2)}ms`;
  const lines = [
    `render audit ${ok ? "PASS" : "FAIL"}: scene=${scene} steps=${steps} seed=${seed} backend=${summary.backend} tier=${summary.tier} hash=${report.hash}`,
    `  draws=${summary.draws} vertices=${summary.vertices} passes=${summary.passes} batchBreaks=${breakCount} targetBytes=${summary.totalTargetBytes} over16Fallbacks=${summary.over16FloatFallbacks.length} cpu=${summary.totalCpuMs.toFixed(2)}ms gpu=${gpuText}`,
  ];
  lines.push(
    `  evidence: draws=${report.evidence.draws} targetBytes=${report.evidence.targetBytes} gpu=${report.evidence.gpuMs}`,
  );
  if (report.pending) lines.push("  content pending for a later frame");
  if (report.diagnostic.spatial) {
    const { views, geometryBytes, textureBytes } = report.diagnostic.spatial;
    lines.push(
      `  spatial: ${report.evidence.spatial} geometryBytes=${geometryBytes} textureBytes=${textureBytes} (${report.evidence.textureBytes}) uploadBytes=${report.diagnostic.stats.uploadBytes}`,
    );
    for (const view of views) {
      lines.push(
        `    ${view.world} camera=${view.camera} target=${view.target ?? "canvas"} refreshed=${view.refreshed} instances=${view.instances} draws=${view.draws}`,
      );
    }
  }
  if (summary.topBatchBreaks.length > 0) {
    lines.push(
      `  batch breaks: ${summary.topBatchBreaks.map((entry) => `${entry.reason}=${entry.count}`).join(", ")}`,
    );
  }
  for (const fallback of summary.over16FloatFallbacks) {
    lines.push(`  >16 float fallback: ${fallback}`);
  }
  for (const violation of violations) {
    lines.push(`  violation [${violation.budget}]: ${violation.message}`);
  }
  return lines;
}

interface LoadedGameEntry {
  readonly game: GameModule;
  readonly mainTableData?: GameAppOptions["tablesData"];
  readonly codeLoaders?: CodeSubpackageLoaders;
}

/**
 * Opens the selected project with its headless or web renderer, advances `steps` with `seed`,
 * captures diagnostics for the requested frames and evaluates any specified budgets.
 */
export const auditRender = Effect.fn("Cli.auditRender")(function* (
  host: ToolHost,
  options: AuditRenderOptions = {},
): Effect.fn.Return<RenderAuditReport, unknown> {
  const { steps, frames, seed, validatedBudgets } = yield* Effect.try({
    try: () => {
      const steps = assertNonNegativeInt("steps", options.steps ?? 1, MAX_UINT32);
      const frames = assertNonNegativeInt("frames", options.frames ?? 1, MAX_UINT32);
      if (frames === 0 || steps + frames - 1 > MAX_UINT32) {
        throw new RangeError(
          "[audit-render] frame range must be nonempty and end within the simulation step limit",
        );
      }
      return {
        steps,
        frames,
        seed: assertNonNegativeInt("seed", options.seed ?? 0, MAX_UINT32),
        validatedBudgets: normalizeBudgets(options.budgets),
      };
    },
    catch: (error) => error,
  });

  const project = yield* host.project.current;
  const build = yield* host.service(BuildServiceKey);
  const assetsService = yield* host.service(AssetsServiceKey);
  const documents = yield* build.generate();

  const sceneFiles = Object.keys(documents.data)
    .filter((file) => file.endsWith(".scene"))
    .sort();
  const target = options.scene ?? project.config.startScene;
  const selection = yield* Effect.try({
    try: () => (typeof target === "string" ? resolveScenePath(sceneFiles, target) : target),
    catch: (error) => error,
  });

  const viewSize = project.config.viewSize ?? DEFAULT_VIEW_SIZE;
  if (options.rendered) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { game, state } = yield* PlayedGame.open(host, {
          ...viewSize,
          seed,
          ...(options.scene !== undefined && { scene: selection }),
        });
        const scene = state.launch?.kind === "definition" ? state.launch.id : state.scene;
        if (!scene) return yield* Effect.fail(new Error("[audit-render] missing scene on launch"));
        return yield* Effect.tryPromise({
          try: async () => {
            if (steps > 1) await game.frames({}, steps - 1);
            const samples: RenderAuditFrame[] = [];
            for (let i = 0; i < frames; i++) {
              const frame = await game.measure(steps + i > 0);
              if (frame.step !== steps + i) {
                throw new Error(
                  `[audit-render] requested step ${steps + i}, reached ${frame.step}`,
                );
              }
              samples.push(auditSample(frame, validatedBudgets));
            }
            return auditReport(scene, seed, samples);
          },
          catch: (error) => error,
        });
      }),
    );
  }

  const hasTables = project.config.tables !== undefined;
  const codeEntries = resolveCodeSubpackages(project).entries;
  const codeEntryPairs = Object.entries(codeEntries);
  const hasCodeLoaders = codeEntryPairs.length > 0;
  const entrySource = [
    `import * as game from ${JSON.stringify(project.entry)};`,
    ...(hasTables ? ['import { mainTableData } from "@project/tables.data";'] : []),
    ...(hasCodeLoaders
      ? [
          "const codeLoaders = {",
          ...codeEntryPairs.map(
            ([name, entryPath]) =>
              `  ${JSON.stringify(name)}: () => import(${JSON.stringify(entryPath)}),`,
          ),
          "};",
        ]
      : []),
    `export { game${hasTables ? ", mainTableData" : ""}${hasCodeLoaders ? ", codeLoaders" : ""} };`,
  ].join("\n");

  const bundle = yield* Effect.tryPromise({
    try: () =>
      bundleCode(project, "headless", entrySource, {
        modules: documents.modules,
        externalEngine: true,
        splitting: false,
      }),
    catch: (cause) => cause,
  });
  const playedByCode = yield* Effect.tryPromise({
    try: () => bundledPreloads(project, documents, bundle.files),
    catch: (cause) => cause,
  });
  const { game, mainTableData, codeLoaders } = yield* Effect.tryPromise({
    try: () => importCode<LoadedGameEntry>(bundle.entry),
    catch: (cause) => cause,
  });
  const generated = yield* build.files.contents({
    project,
    target: "dev",
    modules: bundle.modules,
  });

  const locate = (path: string) => path;
  const baseAssets = looseAssets(project, locate);
  const extraFiles = [...(documents.compiled?.keys() ?? []), ...bundle.wasm.keys()];
  const publishedAssets = build.files.publish(
    {
      ...baseAssets,
      files: { ...baseAssets.files, ...Object.fromEntries(extraFiles.map((path) => [path, path])) },
    },
    locate,
  );
  const scenePackages = scenesInSubpackages(project);
  const readFile = looseFiles(
    { assets: assetsService, generated },
    project,
    bundle,
    documents.compiled,
  );

  const { captured, scene } = yield* Effect.scoped(
    Effect.gen(function* () {
      const baseLayer = headlessPlatform({
        readFile,
        viewport: { width: viewSize.width, height: viewSize.height },
      }).pipe(Layer.provideMerge(logLayer));
      const context = yield* Layer.build(baseLayer);
      const basePlatform = Context.get(context, Headless);
      const platform = withAssetPaths(basePlatform, publishedAssets, codeLoaders);

      const { app, launch } = yield* createGameApp(game, {
        app: { seed },
        documents: documents.data,
        names: documents.names,
        startScene: selection,
        asked: options.scene !== undefined,
        playedByCode,
        ...(Object.keys(scenePackages).length > 0 ? { scenesInSubpackages: scenePackages } : {}),
        ...(mainTableData !== undefined ? { tablesData: mainTableData } : {}),
        loadAllScenes: true,
      }).pipe(Effect.provideService(Platform, platform), Effect.provide(context));

      const scene = launch.kind === "layout" ? launch.file : launch.id;
      const render = app.tryGet(Render);
      if (!render) {
        return yield* Effect.fail(
          new Error(`[audit-render] project has no active Render service for scene "${scene}"`),
        );
      }

      return yield* Effect.try({
        try: () => {
          if (steps > 0) app.stepN(steps);
          const samples: RenderAuditFrame[] = [];
          app.setStepper(() => ({ steps: 0, alpha: 1 }));
          try {
            for (let i = 0; i < frames; i++) {
              if (i > 0) app.step();
              render.requestFrameDiagnostic();
              app.frame(i === 0 ? 0 : app.stepDt);
              const diagnostic = render.consumeFrameDiagnostic();
              if (!diagnostic) {
                throw new Error(
                  `[audit-render] active Render service (${render.backend}) did not produce a frame diagnostic at step ${steps + i}`,
                );
              }
              samples.push(
                auditSample(
                  {
                    step: app.stepIndex,
                    hash: app.world.stateHash().toString(16).padStart(8, "0"),
                    cameras: capturedCameras(render),
                    pending: render.pending,
                    diagnostic,
                  },
                  validatedBudgets,
                ),
              );
            }
          } finally {
            app.setStepper(undefined);
          }
          return { captured: samples, scene };
        },
        catch: (error) => error,
      });
    }),
  );

  return auditReport(scene, seed, captured);
});
