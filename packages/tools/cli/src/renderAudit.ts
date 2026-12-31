import type { SceneSelection } from "@takten/scene/runtime";
import { basename } from "node:path";
import {
  AssetsServiceKey,
  BuildServiceKey,
  bundleCode,
  bundledPreloads,
  collectDisplayedFrame,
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
  lightingPixelError,
  sameLightingView,
  summarizeRenderDiagnostic,
  type RenderDiagnosticSummary,
  type RenderFrameDiagnostic,
  type SpatialLightingDiagnostic,
  type SpatialLightingRequest,
} from "@takten/render";
import { CliUsageError, importCode, type ToolHost } from "@takten/tools-host";
import { Context, Effect, Layer, Schema } from "effect";

const nonNegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const lightingPixel = Schema.Struct({
  camera: nonNegative,
  world: Schema.Literals(["game", "presentation"]),
  seat: Schema.optionalKey(nonNegative),
  target: Schema.optionalKey(nonNegative),
  x: nonNegative,
  y: nonNegative,
  shadowMap: Schema.optionalKey(Schema.Boolean),
  light: Schema.optionalKey(
    Schema.Struct({
      domain: Schema.Literals([0, 1, 2]),
      entity: nonNegative,
      birth: Schema.optionalKey(nonNegative),
    }),
  ),
});

export interface RenderAuditBudgets {
  readonly maxGpuMs?: number;
  readonly maxDraws?: number;
  readonly maxBatchBreaks?: number;
  readonly maxTargetBytes?: number;
  readonly maxOver16Fallbacks?: number;
  readonly maxOmittedLights?: number;
  readonly maxSuppressedLights?: number;
  readonly maxStaticShadowRedraws?: number;
  readonly maxLightUploadBytes?: number;
  readonly maxLightVisibility?: number;
}

export type RenderAuditBudgetMetric =
  | "gpuMs"
  | "draws"
  | "batchBreaks"
  | "targetBytes"
  | "over16FloatFallbacks"
  | "omittedLights"
  | "suppressedLights"
  | "staticShadowRedraws"
  | "lightUploadBytes"
  | "lightVisibility";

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
  readonly lightingError?: string;
  readonly captureError?: string;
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
  readonly lighting?: boolean;
  readonly lightingPixel?: SpatialLightingRequest["pixel"];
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
  readonly actual: (
    summary: RenderDiagnosticSummary,
    diagnostic?: RenderFrameDiagnostic,
    pixel?: SpatialLightingRequest["pixel"],
  ) => number | undefined;
}

/** Count per-view work only when every refreshed view supplied that measurement. */
function sumLighting(
  diagnostic: RenderFrameDiagnostic | undefined,
  measure: (lighting: SpatialLightingDiagnostic) => number | undefined,
) {
  let total: number | undefined;
  for (const view of diagnostic?.spatial?.views ?? []) {
    if (!view.refreshed) continue;
    const count = view.lighting && measure(view.lighting);
    if (count === undefined) return;
    total = (total ?? 0) + count;
  }
  return total;
}

const LIGHTING_RULES: readonly BudgetRule[] = [
  {
    budget: "maxOmittedLights",
    metric: "omittedLights",
    actual: (_, frame) =>
      sumLighting(frame, ({ lights }) => lights.filter((l) => l.decision === "budget").length),
  },
  {
    budget: "maxSuppressedLights",
    metric: "suppressedLights",
    actual: (_, frame) =>
      sumLighting(frame, ({ lights }) => lights.filter((l) => l.decision === "occlusion").length),
  },
  {
    budget: "maxStaticShadowRedraws",
    metric: "staticShadowRedraws",
    actual: (_, frame) =>
      sumLighting(frame, ({ lights, shadows }) => {
        let count = 0;
        for (const light of lights) {
          if (light.kind !== "spot" && light.kind !== "point") continue;
          if (light.decision !== "admitted" || light.shadow !== "mapped") continue;
          const map = shadows.find(
            (shadow) => shadow.domain === light.domain && shadow.entity === light.entity,
          );
          if (!map) return;
          if (map.static === "redrawn" || (map.static === "uncached" && map.staticCasters !== 0))
            count++;
        }
        return count;
      }),
  },
  {
    budget: "maxLightUploadBytes",
    metric: "lightUploadBytes",
    actual: (_, frame) => sumLighting(frame, ({ cost }) => cost.uploadBytes),
  },
  {
    budget: "maxLightVisibility",
    metric: "lightVisibility",
    actual: (_, frame, request) => {
      if (!frame || !request || lightingPixelError(request, frame)) return;
      const pixel = frame.spatial?.views.find((v) => v.refreshed && v.lighting?.pixel)?.lighting
        ?.pixel;
      return pixel?.status === "measured" ? pixel.visibleFraction : undefined;
    },
  },
];

/** A whole-frame query can be available even when the driver has no per-pass timestamps. */
function frameGpuMs(summary: RenderDiagnosticSummary, frame?: RenderFrameDiagnostic) {
  const ms = frame?.gpuMs;
  if (summary.backend !== "none" && ms !== undefined && Number.isFinite(ms) && ms >= 0) return ms;
  return summary.timing.gpu === "measured" ? summary.totalGpuMs : undefined;
}

const BUDGET_RULES: readonly BudgetRule[] = [
  { budget: "maxGpuMs", metric: "gpuMs", actual: frameGpuMs },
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
  ...LIGHTING_RULES,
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
    if (rule.budget === "maxLightVisibility") {
      if (!(limit >= 0 && limit <= 1)) {
        throw new CliUsageError({
          message: "[audit-render] maxLightVisibility must be between 0 and 1",
        });
      }
      normalized[rule.budget] = limit;
    } else normalized[rule.budget] = assertNonNegativeInt(rule.budget, limit);
  }
  return normalized as RenderAuditBudgets;
}

/** Validates budget thresholds and evaluates `summary` against any configured render budgets. */
export function evaluateRenderBudgets(
  summary: RenderDiagnosticSummary,
  budgets: RenderAuditBudgets = {},
  diagnostic?: RenderFrameDiagnostic,
  pixel?: SpatialLightingRequest["pixel"],
): RenderAuditBudgetEvaluation {
  const normalized = normalizeBudgets(budgets);
  const violations: RenderAuditBudgetViolation[] = [];

  for (const rule of BUDGET_RULES) {
    const limit = normalized[rule.budget];
    if (limit === undefined) continue;
    const actual =
      (summary.backend === "none" && summary.passes === 0) ||
      ((summary.backend === "none" || diagnostic?.captureError) &&
        (LIGHTING_RULES.includes(rule) || rule.metric === "gpuMs"))
        ? undefined
        : rule.actual(summary, diagnostic, pixel);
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

function frameEvidence(diagnostic: RenderFrameDiagnostic, summary: RenderDiagnosticSummary) {
  const measured = diagnostic.backend !== "none";
  const work = measured ? "measured" : diagnostic.passes.length ? "estimated" : "unavailable";
  const views = diagnostic.spatial?.views;
  return {
    gpuMs: summary.totalGpuMs !== undefined ? "measured" : "unavailable",
    draws: work,
    batchBreaks: work,
    over16FloatFallbacks: work,
    uploadBytes: measured ? "measured" : "unavailable",
    spatial: diagnostic.spatial ? work : "unavailable",
    lighting:
      measured && views?.some((v) => v.refreshed) && views.every((v) => !v.refreshed || v.lighting)
        ? "measured"
        : "unavailable",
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
    backend,
    deviceGeneration,
  }: DisplayedFrame & {
    readonly pending: boolean;
    readonly diagnostic: RenderFrameDiagnostic;
    readonly backend: RenderFrameDiagnostic["backend"];
    readonly deviceGeneration: number;
  },
  budgets: RenderAuditBudgets,
  lighting?: SpatialLightingRequest,
): RenderAuditFrame {
  let captureError = diagnostic.captureError;
  if (backend !== "none") {
    if (
      diagnostic.backend !== backend ||
      diagnostic.step !== step ||
      diagnostic.deviceGeneration !== deviceGeneration ||
      diagnostic.frame === undefined
    )
      captureError = "Diagnostic does not belong to this renderer, device or step";
    else if (
      diagnostic.spatial?.views.some(
        (view) =>
          view.refreshed &&
          !cameras.some((camera) => camera.kind === "3d" && sameLightingView(view, camera)),
      )
    )
      captureError = "Diagnostic camera was not displayed by this renderer";
  }
  // A headless project can supply submission estimates but cannot attest to GPU work.
  const measured = backend !== "none" && !captureError;
  const observed = measured ? diagnostic : { ...diagnostic, backend: "none" as const };
  const summary = summarizeRenderDiagnostic(observed);
  const complete = { ...summary, totalGpuMs: measured ? frameGpuMs(summary, observed) : undefined };
  const evidence = frameEvidence(observed, complete);
  const evaluation = evaluateRenderBudgets(complete, budgets, observed, lighting?.pixel);
  let lightingError: string | undefined;
  if (lighting) {
    const pixelError = lighting.pixel && lightingPixelError(lighting.pixel, diagnostic);
    const pixel = diagnostic.spatial?.views.find((view) => view.refreshed && view.lighting?.pixel)
      ?.lighting?.pixel;
    if (evidence.lighting !== "measured") {
      lightingError = captureError ?? "Lighting unavailable for the requested frame";
    } else if (pixelError) {
      lightingError = pixelError;
    } else if (budgets.maxLightVisibility !== undefined && !lighting.pixel) {
      lightingError = "A visibility budget requires a lighting pixel request";
    } else if (lighting.pixel && pixel?.status !== "measured") {
      lightingError =
        pixel?.status === "unavailable" ? pixel.reason : "Requested pixel view was not refreshed";
    } else if (lighting.pixel?.shadowMap && pixel?.status === "measured" && !pixel.shadowMap) {
      lightingError = "No depth preview available for the requested light";
    }
  }
  return {
    steps: step,
    hash,
    cameras,
    pending,
    evidence,
    diagnostic,
    summary: complete,
    ...evaluation,
    ...(lightingError && { lightingError, ok: false }),
    ...(backend !== "none" && captureError && { captureError, ok: false }),
  };
}

function formatLighting(report: SpatialLightingDiagnostic): string[] {
  const { width, height, projection, lights, shadows, probes, cost, clusters, pixel } = report;
  const local = lights.filter((l) => l.kind === "point" || l.kind === "spot");
  const decisions = new Map<string, number>();
  for (const { decision } of local) decisions.set(decision, (decisions.get(decision) ?? 0) + 1);
  const counts = Array.from(decisions, ([reason, count]) => reason + "=" + count).join(" ");
  const path = clusters
    ? "clustered"
    : report.directReason
      ? "direct/" + report.directReason
      : "direct";
  const lines = [
    `      lighting: ${width}x${height} ${projection.kind} ${path} exposure=${report.exposure ?? "n/a"} local=${local.length} ${counts} lightLimit=${report.lightLimit ?? "n/a"} shadowLimit=${report.shadowLimit ?? "n/a"}`,
    `      costs: viewCompilations=${cost.compilations ?? "n/a"} buildCpuMs=${cost.buildCpuMs?.toFixed(3) ?? "n/a"} tableUploadBytes=${cost.uploadBytes ?? "n/a"} tableBytes=${cost.tableBytes ?? "n/a"} shadowDraws=${cost.shadowDraws ?? "n/a"} shadowBytes=${cost.shadowBytes ?? "n/a"} shadowGpuMs=${cost.shadowGpuMs ?? "n/a"} compositeGpuMs=${cost.compositeGpuMs ?? "n/a"} probeBytes=${cost.probeBytes ?? "n/a"} probeUploadBytes=${cost.probeUploadBytes ?? "n/a"}`,
  ];
  for (const light of lights) {
    if (light.intensity === 0 && light.kind !== "point" && light.kind !== "spot")
      lines.push(
        `      ${light.kind} ${light.domain}/${light.entity}: ${light.decision} intensity=0`,
      );
  }
  for (const shadow of shadows) {
    lines.push(
      `      shadow ${shadow.domain}/${shadow.entity}: ${shadow.faces}x${shadow.size}px static=${shadow.static} dynamic=${shadow.dynamic} reason=${shadow.reason ?? "n/a"}`,
    );
  }
  if (probes.length) {
    lines.push(
      `      probes: ${probes.filter((p) => p.decision === "admitted").length}/${probes.length} admitted`,
    );
  }
  if (pixel?.status === "measured") {
    const source = pixel.light
      ? [pixel.light.domain, pixel.light.entity, pixel.light.birth]
          .filter((part) => part !== undefined)
          .join("/")
      : "none";
    if (pixel.shadowMap)
      lines.push(`      depth: ${pixel.shadowMap.faces.length} faces at ${pixel.shadowMap.size}px`);
    lines.push(
      `      pixel ${pixel.x},${pixel.y}: light=${source} ${pixel.encoding}=${pixel.color.join(",")} delta=${pixel.contribution?.join(",") ?? "n/a"} visibility=${pixel.visibleFraction ?? "n/a"}`,
    );
    if (pixel.region) {
      const { column, row, slice, candidates } = pixel.region;
      lines.push(
        `      tile=${column},${row} slice=${slice ?? "all"} localCandidates=${candidates.length}`,
      );
    }
    if (pixel.reference) {
      const { owner, depth, material, range, cone, facing, receiveShadow, skyVisibility } =
        pixel.reference;
      lines.push(
        `      geometry reference: owner=${owner ? owner.world + "/" + owner.entity : "n/a"} depth=${depth} material=${material} range=${range ?? "n/a"} cone=${cone ?? "n/a"} facing=${facing ?? "n/a"} receiveShadow=${receiveShadow} sky=${skyVisibility ?? "n/a"}`,
      );
    }
    const probe = pixel.reference?.probe;
    if (probe) {
      lines.push(
        `      probe reference ${probe.entity}: weights=${probe.weights.join(",")} irradiance=${probe.irradiance.join(",")}${probe.skipped ? " skipped=" + probe.skipped : ""}`,
      );
    }
  }
  return lines;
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
  if (report.lightingError) lines.push("  lighting: " + report.lightingError);
  else if (report.captureError) lines.push("  capture: " + report.captureError);
  if (report.diagnostic.spatial) {
    const { views, geometryBytes, textureBytes } = report.diagnostic.spatial;
    lines.push(
      `  spatial: ${report.evidence.spatial} geometryBytes=${geometryBytes} textureBytes=${textureBytes} (${report.evidence.textureBytes}) uploadBytes=${report.diagnostic.stats.uploadBytes}`,
    );
    if (views.some((view) => view.lighting)) {
      const { frame, deviceGeneration, resources, stats } = report.diagnostic;
      lines.push(
        `  frame=${frame ?? "n/a"} device=${deviceGeneration ?? "n/a"} programsCompiled=${stats.programsCompiled} trackedPeakBytesEstimate=${resources?.estimatedPeakBytes ?? "n/a"}`,
      );
      if (report.diagnostic.gpuUnavailable)
        lines.push(`  GPU timing unavailable: ${report.diagnostic.gpuUnavailable}`);
    }
    for (const [index, view] of views.entries()) {
      lines.push(
        `    ${view.world} camera=${view.camera} seat=${view.seat ?? 0} target=${view.target ?? "canvas"} refreshed=${view.refreshed} instances=${view.instances} draws=${view.draws}`,
      );
      const ranked = summary.spatialGroups?.[index];
      if (ranked) {
        const leaders = new Set([
          ...ranked.byDraws.slice(0, 3),
          ...ranked.byUploadedBytes.slice(0, 3),
        ]);
        for (const group of leaders) {
          lines.push(
            `      group=${group.key} instances=${group.instances} draws=${group.draws} uploadBytes=${group.uploadedBytes}` +
              (group.model ? " model=" + group.model : "") +
              (group.fallback ? " fallback=" + group.fallback : ""),
          );
        }
      }
      if (view.lighting && report.evidence.lighting === "measured")
        lines.push(...formatLighting(view.lighting));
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

  const lighting =
    options.lighting ||
    options.lightingPixel ||
    LIGHTING_RULES.some((rule) => validatedBudgets[rule.budget] !== undefined)
      ? { pixel: options.lightingPixel }
      : undefined;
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
              const frame = await game.measure(steps + i > 0, lighting);
              if (frame.step !== steps + i) {
                throw new Error(
                  `[audit-render] requested step ${steps + i}, reached ${frame.step}`,
                );
              }
              samples.push(auditSample(frame, validatedBudgets, lighting));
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
              const capture = render.requestFrameDiagnostic(undefined, lighting);
              try {
                app.frame(i === 0 ? 0 : app.stepDt);
                samples.push(
                  auditSample(
                    {
                      ...collectDisplayedFrame(app, render, capture),
                      hash: app.world.stateHash().toString(16).padStart(8, "0"),
                    },
                    validatedBudgets,
                    lighting,
                  ),
                );
              } finally {
                capture.cancel();
              }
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
