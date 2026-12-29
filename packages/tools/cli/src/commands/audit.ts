import { AssetsServiceKey, AuditServiceKey, auditTargets, BuildServiceKey } from "@takten/build";
import {
  CliExitError,
  CliRegistryService,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  remoteUrlFlag,
  reserveStdout,
  resolveCliProjectOverrides,
  ToolHostKey,
  wholeNumberFlag,
} from "@takten/tools-host";
import { Effect, Layer, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { openSnapshot, selectedInput, snapshotFlags } from "../snapshot";
import {
  answer,
  nextActionsForProblems,
  sortProblemsBySeverity,
  splitGlobPatterns,
  summarizeProblems,
} from "../answer";
import {
  auditTargetHelp,
  formatTargetSummaryLines,
  parseAuditTargets,
  summarizeTargetReports,
} from "../checkProject";
import { invalidScene, parseScene, sceneHelp } from "../sceneSelection";
import { auditRender, formatRenderAuditReport, lightingPixel } from "../renderAudit";

export const auditCommand = definePlugin({
  name: "command-audit",
  requires: [CliRegistryService, ToolHostKey, AuditServiceKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;

        const renderSubcommand = Command.make(
          "render",
          {
            ...snapshotFlags,
            scene: Argument.String("scene").pipe(
              Argument.withDescription(sceneHelp),
              Argument.mapTryCatch(parseScene, invalidScene),
              Argument.optional,
            ),
            project: Flag.String("project").pipe(
              Flag.filter(
                (value) => value.trim().length > 0,
                () => "--project must not be empty",
              ),
              Flag.withDescription("Project directory (defaults to current working directory)"),
              Flag.withDefault("."),
            ),
            steps: wholeNumberFlag("steps", {
              min: 0,
              max: 0xffffffff,
              default: 1,
              description: "Simulation steps before the first diagnostic capture",
            }),
            rendered: Flag.Boolean("rendered").pipe(
              Flag.withDescription("Measure frames in the project's web renderer"),
              Flag.withDefault(false),
            ),
            lighting: Flag.Boolean("lighting").pipe(
              Flag.withDescription(
                "Use with --rendered to capture per-view light decisions, clusters, shadows and probes",
              ),
              Flag.withDefault(false),
            ),
            pixel: Flag.String("lighting-pixel").pipe(
              Flag.withDescription(
                'Use with --rendered to inspect a physical view pixel, e.g. {"world":"game","camera":1,"x":32,"y":24,"light":{"domain":0,"entity":12}}',
              ),
              Flag.optional,
            ),
            frames: wholeNumberFlag("frames", {
              min: 1,
              max: 0xffffffff,
              default: 1,
              description: "Number of consecutive frames to capture",
            }),
            seed: wholeNumberFlag("seed", {
              min: 0,
              max: 0xffffffff,
              default: 0,
              description: "Deterministic RNG seed",
            }),
            maxGpuMs: wholeNumberFlag("max-gpu-ms", {
              description: "Maximum measured GPU milliseconds per frame (fails if unavailable)",
            }).pipe(Flag.optional),
            maxDraws: wholeNumberFlag("max-draws", {
              description: "Maximum allowed draw calls",
            }).pipe(Flag.optional),
            maxBatchBreaks: wholeNumberFlag("max-batch-breaks", {
              description: "Maximum allowed batch breaks",
            }).pipe(Flag.optional),
            maxTargetBytes: wholeNumberFlag("max-target-bytes", {
              description: "Maximum allowed render target bytes",
            }).pipe(Flag.optional),
            maxOver16Fallbacks: wholeNumberFlag("max-over16-fallbacks", {
              description: "Maximum allowed >16 float shader fallbacks",
            }).pipe(Flag.optional),
            maxOmittedLights: wholeNumberFlag("max-omitted-lights", {
              description: "Maximum lights dropped by the light budget across refreshed views",
            }).pipe(Flag.optional),
            maxSuppressedLights: wholeNumberFlag("max-suppressed-lights", {
              description: "Maximum lights suppressed for missing occlusion",
            }).pipe(Flag.optional),
            maxStaticShadowRedraws: wholeNumberFlag("max-static-shadow-redraws", {
              description: "Maximum local shadow maps with static geometry redrawn",
            }).pipe(Flag.optional),
            maxLightUploadBytes: wholeNumberFlag("max-light-upload-bytes", {
              description: "Maximum submitted direct light table bytes",
            }).pipe(Flag.optional),
            maxLightVisibility: Flag.Finite("max-light-visibility").pipe(
              Flag.withDescription(
                "Maximum visible fraction at --lighting-pixel (0 to 1, requires a positive linear shadow control)",
              ),
              Flag.optional,
            ),
            remoteUrl: remoteUrlFlag,
            json: jsonFlag,
          },
          ({
            source,
            expectedRevision,
            scene,
            project,
            steps,
            frames,
            rendered,
            lighting,
            pixel,
            seed,
            maxGpuMs,
            maxDraws,
            maxBatchBreaks,
            maxTargetBytes,
            maxOver16Fallbacks,
            maxOmittedLights,
            maxSuppressedLights,
            maxStaticShadowRedraws,
            maxLightUploadBytes,
            maxLightVisibility,
            remoteUrl,
            json,
          }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const sample = Option.isSome(pixel)
                ? yield* Schema.decodeUnknownEffect(Schema.fromJsonString(lightingPixel))(
                    pixel.value,
                    { onExcessProperty: "error" },
                  )
                : undefined;
              const overrides = yield* resolveCliProjectOverrides({ remoteUrl });
              yield* host.project.open(
                project,
                overrides !== undefined ? { overrides } : undefined,
              );
              const view = yield* openSnapshot(host, selectedInput(source, expectedRevision), {
                overrides,
              });
              const report = yield* auditRender(view.host, {
                scene: Option.getOrUndefined(scene),
                steps,
                frames,
                rendered,
                lighting,
                lightingPixel: sample,
                seed,
                budgets: {
                  maxGpuMs: Option.getOrUndefined(maxGpuMs),
                  maxDraws: Option.getOrUndefined(maxDraws),
                  maxBatchBreaks: Option.getOrUndefined(maxBatchBreaks),
                  maxTargetBytes: Option.getOrUndefined(maxTargetBytes),
                  maxOver16Fallbacks: Option.getOrUndefined(maxOver16Fallbacks),
                  maxOmittedLights: Option.getOrUndefined(maxOmittedLights),
                  maxSuppressedLights: Option.getOrUndefined(maxSuppressedLights),
                  maxStaticShadowRedraws: Option.getOrUndefined(maxStaticShadowRedraws),
                  maxLightUploadBytes: Option.getOrUndefined(maxLightUploadBytes),
                  maxLightVisibility: Option.getOrUndefined(maxLightVisibility),
                },
              });
              if (json) {
                print(JSON.stringify({ ...view.receipt, ...report }));
              } else {
                for (const line of formatRenderAuditReport(report)) print(line);
              }
              if (!report.ok) return yield* new CliExitError({ code: 1, message: "" });
            }).pipe(Effect.scoped),
        ).pipe(
          Command.withDescription(
            "capture headless or rendered frame diagnostics and check optional render budgets",
          ),
        );

        const command = Command.make(
          "audit",
          {
            ...snapshotFlags,
            dir: optionalDirArg(),
            remoteUrl: remoteUrlFlag,
            ignoreUnusedAssets: Flag.atLeast(Flag.String("ignore-unused-assets"), 0).pipe(
              Flag.withDescription(
                "Asset glob(s) to ignore in unused-asset checks (repeatable or comma-separated)",
              ),
            ),
            target: Flag.atLeast(Flag.String("target"), 0).pipe(
              Flag.withDescription(auditTargetHelp),
            ),
            json: jsonFlag,
          },
          ({ source, expectedRevision, dir, remoteUrl, ignoreUnusedAssets, target, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const targets = yield* Effect.try({
                try: () => parseAuditTargets(target),
                catch: (cause) => cause,
              });
              const overrides = yield* resolveCliProjectOverrides({ remoteUrl });
              yield* host.project.open(
                Option.getOrElse(dir, () => "."),
                overrides !== undefined ? { overrides } : undefined,
              );
              const view = yield* openSnapshot(host, selectedInput(source, expectedRevision), {
                overrides,
              });
              const audit = yield* view.host.service(AuditServiceKey);
              const selected = auditTargets(yield* view.host.project.current, targets);
              if (selected.includes("native")) {
                // The AOT compiler reads the project's generated tsconfig in this private snapshot.
                const build = yield* view.host.service(BuildServiceKey);
                yield* build.ensureTypes(undefined, new Set(["configs"]));
              }
              const globs = splitGlobPatterns(ignoreUnusedAssets);
              const report = yield* audit.runReport({
                revision: view.receipt.revision,
                ...(globs.length > 0 ? { ignoreUnusedAssets: globs } : {}),
                targets: selected,
              });
              const problems = sortProblemsBySeverity(report.problems);
              const next_actions = json
                ? nextActionsForProblems(["audit", Option.getOrElse(dir, () => ".")], problems)
                : undefined;
              const code = answer(
                print,
                json,
                {
                  problems,
                  ...(json
                    ? {
                        result: {
                          ...view.receipt,
                          summary: summarizeProblems(problems),
                          ...summarizeTargetReports(report),
                        },
                      }
                    : {}),
                  ...(next_actions !== undefined ? { next_actions } : {}),
                },
                json ? [] : formatTargetSummaryLines(report),
                { structured: true },
              );
              if (code !== 0) return yield* new CliExitError({ code, message: "" });
            }).pipe(Effect.scoped),
        ).pipe(
          Command.withDescription("failed build checks, unreferenced assets and package sizes"),
          Command.withSubcommands([renderSubcommand]),
        );

        yield* cli.register(command, "command-audit");
      }),
    ),
});
