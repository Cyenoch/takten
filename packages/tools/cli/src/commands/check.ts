import {
  AssetsServiceKey,
  AuditServiceKey,
  auditTargets,
  BuildServiceKey,
  verifyPageCursor,
} from "@takten/build";
import {
  CliExitError,
  CliRegistryService,
  CliUsageError,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  PLATFORM_TARGETS,
  remoteUrlFlag,
  reserveStdout,
  resolveCliProjectOverrides,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";

import {
  openSnapshot,
  resolveSource,
  savedInputs,
  selectedInput,
  snapshotFlags,
} from "../snapshot";
import { answer, nextActionsForProblems, splitGlobPatterns, summarizeProblems } from "../answer";
import {
  auditTargetHelp,
  checkProjectReport,
  formatTargetSummaryLines,
  parseAuditTargets,
  summarizeTargetReports,
} from "../checkProject";
import { quoteShellArg } from "./new";

export const checkCommand = definePlugin({
  name: "command-check",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey, AuditServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "check",
          {
            ...snapshotFlags,
            dir: optionalDirArg(),
            remoteUrl: remoteUrlFlag,
            frozen: Flag.Boolean("frozen").pipe(
              Flag.withDescription(
                "Check saved files only. Fail if .takten generated types are out of date.",
              ),
              Flag.withDefault(false),
            ),
            ignoreUnusedAssets: Flag.atLeast(Flag.String("ignore-unused-assets"), 0).pipe(
              Flag.withDescription(
                "Asset glob(s) to ignore in unused-asset checks (repeatable or comma-separated)",
              ),
            ),
            target: Flag.atLeast(Flag.String("target"), 0).pipe(
              Flag.withDescription(auditTargetHelp),
            ),
            filesTarget: Flag.Literals("files-target", PLATFORM_TARGETS).pipe(
              Flag.withDescription("Target whose staged file evidence should be paged"),
              Flag.optional,
            ),
            cursor: Flag.String("cursor").pipe(
              Flag.withDescription("Pagination cursor for target file evidence"),
              Flag.optional,
            ),
            limit: Flag.Int("limit").pipe(
              Flag.filter(
                (n) => n >= 1 && n <= 200,
                () => "--limit must be between 1 and 200",
              ),
              Flag.withDescription("Maximum file evidence entries per page (1-200)"),
              Flag.optional,
            ),
            json: jsonFlag,
          },
          ({
            source,
            expectedRevision,
            dir,
            remoteUrl,
            frozen,
            ignoreUnusedAssets,
            target,
            filesTarget,
            cursor,
            limit,
            json,
          }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const targets = yield* Effect.try({
                try: () => parseAuditTargets(target),
                catch: (cause) => cause,
              });
              const overrides = yield* resolveCliProjectOverrides({ remoteUrl });
              const project = yield* host.project.open(
                Option.getOrElse(dir, () => "."),
                overrides !== undefined ? { overrides } : undefined,
              );
              const wantsPaging =
                Option.isSome(cursor) || Option.isSome(limit) || Option.isSome(filesTarget);
              const selection = selectedInput(source, expectedRevision);
              const selected = frozen
                ? selection
                : { ...selection, source: yield* resolveSource(project.root, selection.source) };
              // Standalone check also maintains local type declarations for subsequent tsc runs.
              const localTypes =
                !frozen &&
                Option.isNone(source) &&
                Option.isNone(expectedRevision) &&
                selected.source === "disk";
              const view = localTypes
                ? { host, ...(yield* savedInputs(host, selected)) }
                : yield* openSnapshot(host, selected, { frozen, overrides });
              const effectiveTargets = auditTargets(yield* view.host.project.current, targets);
              const resolvedFilesTarget =
                Option.getOrUndefined(filesTarget) ??
                (wantsPaging && effectiveTargets.length === 1 ? effectiveTargets[0] : undefined);
              if (wantsPaging && resolvedFilesTarget === undefined) {
                return yield* new CliUsageError({
                  message: `--cursor/--limit requires --files-target <${PLATFORM_TARGETS.join("|")}> or a single --target`,
                });
              }
              if (
                resolvedFilesTarget !== undefined &&
                !effectiveTargets.includes(resolvedFilesTarget)
              ) {
                return yield* new CliUsageError({
                  message: `--files-target "${resolvedFilesTarget}" is not included in the audited targets (${effectiveTargets.join(", ")})`,
                });
              }
              if (Option.isSome(cursor) && resolvedFilesTarget !== undefined) {
                const verified = verifyPageCursor(
                  cursor.value,
                  view.receipt.revision,
                  resolvedFilesTarget,
                );
                if ("stale" in verified) {
                  const staleProblems = [
                    {
                      severity: "error" as const,
                      code: "stale-cursor",
                      target: resolvedFilesTarget,
                      currentRevision: view.receipt.revision,
                      message: verified.reason,
                      fix: "Run a fresh `takten check` without --cursor to start from the current revision.",
                    },
                  ];
                  const code = answer(
                    print,
                    json,
                    {
                      problems: staleProblems,
                      ...(json
                        ? {
                            result: {
                              ...view.receipt,
                              frozen,
                              targets: effectiveTargets,
                              reports: [],
                              incomplete: [],
                              summary: summarizeProblems(staleProblems),
                              filesPage: verified,
                            },
                          }
                        : {}),
                    },
                    [],
                    { structured: true },
                  );
                  return yield* new CliExitError({ code, message: "" });
                }
              }
              const report = yield* checkProjectReport(view.host, {
                frozenTypes: frozen,
                ignoreUnusedAssets: splitGlobPatterns(ignoreUnusedAssets),
                revision: view.receipt.revision,
                targets: effectiveTargets,
              });
              const { problems } = report;
              if ("verify" in view)
                yield* Effect.try({ try: view.verify, catch: (cause) => cause });
              const projectDir = Option.getOrElse(dir, () => ".");
              const suffix = projectDir === "." ? "" : ` ${quoteShellArg(projectDir)}`;
              const next_actions = json
                ? problems.some((p) => p.severity === "error")
                  ? nextActionsForProblems(["check", projectDir], problems)
                  : [
                      {
                        command: `takten run${suffix} --steps 60 --json`,
                        description: "Run headless simulation steps and verify deterministic hash",
                      },
                      {
                        command: `takten build${suffix} --target ${report.targets[0]} --json`,
                        description: `Produce a ${report.targets[0]} release build`,
                      },
                    ]
                : undefined;
              const auditSummary = json
                ? summarizeTargetReports(
                    report,
                    wantsPaging && resolvedFilesTarget !== undefined
                      ? {
                          filesTarget: resolvedFilesTarget,
                          ...(Option.isSome(cursor) ? { cursor: cursor.value } : {}),
                          ...(Option.isSome(limit) ? { limit: limit.value } : {}),
                          ...(Option.isSome(expectedRevision)
                            ? { expectedRevision: expectedRevision.value }
                            : {}),
                        }
                      : undefined,
                  )
                : undefined;
              const allProblems = auditSummary?.filesPage?.stale
                ? [
                    ...problems,
                    {
                      severity: "error" as const,
                      code: "stale-cursor",
                      target: auditSummary.filesPage.target,
                      currentRevision: auditSummary.filesPage.currentRevision,
                      message: auditSummary.filesPage.reason,
                    },
                  ]
                : problems;
              const code = answer(
                print,
                json,
                {
                  problems: allProblems,
                  ...(json
                    ? {
                        result: {
                          ...view.receipt,
                          frozen,
                          summary: summarizeProblems(allProblems),
                          ...auditSummary,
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
          Command.withDescription(
            "types, scenes, assets, sizes and recordings, without writing a build",
          ),
        );

        yield* cli.register(command, "command-check");
      }),
    ),
});
