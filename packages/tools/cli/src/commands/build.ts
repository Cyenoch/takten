import {
  BuildServiceKey,
  formatBytes,
  formatPackages,
  formatRemote,
  totalBytes,
  type AssetChange,
} from "@takten/build";
import { logger } from "@takten/log";
import {
  appidFlag,
  CliExitError,
  CliRegistryService,
  CliUsageError,
  definePlugin,
  formatProblem,
  isServerTarget,
  jsonFlag,
  optionalDirArg,
  remoteUrlFlag,
  reserveStdout,
  resolveCliProjectOverrides,
  SERVER_TARGETS,
  TARGETS,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";

import { savedInputs, selectedInput, snapshotFlags } from "../snapshot";
import { answer, nextActionsForProblems } from "../answer";
import { quoteShellArg } from "./new";

/** What each step did to the size of the assets it touched. */
function sizeReport(changes: readonly AssetChange[]): string[] {
  return [...new Set(changes.map((change) => change.by))].flatMap((by) => {
    const own = changes.filter((change) => change.by === by);
    const sum = (key: "bytesBefore" | "bytesAfter") =>
      formatBytes(own.reduce((total, change) => total + change[key], 0));
    const lines = own.map(({ from, to, bytesBefore, bytesAfter }) => {
      const source = from.length === 1 ? from[0] : `${from.length} files`;
      return `  ${source} ${formatBytes(bytesBefore)} -> ${to} ${formatBytes(bytesAfter)}`;
    });
    return [`${by}: ${sum("bytesBefore")} -> ${sum("bytesAfter")}`, ...lines];
  });
}

const BUILD_TARGETS = [...TARGETS, ...SERVER_TARGETS] as const;

export const buildCommand = definePlugin({
  name: "command-build",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "build",
          {
            source: Flag.Literals("source", ["disk"]).pipe(
              Flag.withDescription("Build from saved project files."),
              Flag.optional,
            ),
            expectedRevision: snapshotFlags.expectedRevision,
            dir: optionalDirArg(),
            target: Flag.Literals("target", BUILD_TARGETS).pipe(
              Flag.withDescription(`Build target (${BUILD_TARGETS.join(", ")})`),
            ),
            out: Flag.String("out").pipe(Flag.withDescription("Output directory"), Flag.optional),
            appid: appidFlag,
            remoteUrl: remoteUrlFlag,
            aot: Flag.Boolean("aot").pipe(
              Flag.withDescription(
                "Compile a server or native target to a standalone executable for this platform with Bun AOT",
              ),
              Flag.withDefault(false),
            ),
            json: jsonFlag,
          },
          ({ source, expectedRevision, dir, target, out, appid, remoteUrl, aot, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              if (aot && !isServerTarget(target) && target !== "native") {
                return yield* new CliUsageError({
                  message: "--aot is only valid for server, api, game-server, or native targets",
                });
              }
              const overrides = yield* resolveCliProjectOverrides({ target, appid, remoteUrl });
              yield* host.project.open(
                Option.getOrElse(dir, () => "."),
                overrides !== undefined ? { overrides } : undefined,
              );
              const inputs = yield* savedInputs(host, selectedInput(source, expectedRevision));
              const build = yield* host.service(BuildServiceKey);
              const outDirArg = Option.getOrUndefined(out);
              const serverReport = isServerTarget(target)
                ? yield* build.runServer(target, outDirArg, { aot, verifyInputs: inputs.verify })
                : undefined;
              const clientReport = isServerTarget(target)
                ? undefined
                : yield* build.run(target, outDirArg, {
                    verifyInputs: inputs.verify,
                    recordImport: inputs.recordImport,
                  });
              const report = serverReport ?? clientReport!;
              const { files, outDir, buildId, warnings } = report;
              if (json) {
                const result = {
                  ...inputs.receipt,
                  target,
                  dir: outDir,
                  buildId,
                  files: files.length,
                  bytes: totalBytes(files),
                  ...(clientReport?.effectPages && { effectPages: clientReport.effectPages }),
                  ...(serverReport !== undefined && {
                    migrations: serverReport.migrations.length,
                    ...(serverReport.aot && { aot: true }),
                  }),
                  ...(clientReport?.target === "native" && { aot: true }),
                };
                const projectDir = Option.getOrElse(dir, () => ".");
                const next_actions = warnings.some((w) => w.severity === "error")
                  ? nextActionsForProblems(["build", projectDir], warnings)
                  : [
                      {
                        command: `takten check${projectDir === "." ? "" : ` ${quoteShellArg(projectDir)}`} --json`,
                        description: "Run full type, scene, and recording checks",
                      },
                    ];
                const code = answer(print, true, { problems: warnings, result, next_actions });
                if (code !== 0) return yield* new CliExitError({ code, message: "" });
                return;
              }
              // The log writes line breaks inside a value as "\n".
              for (const line of warnings.flatMap((warning) =>
                formatProblem(warning).split("\n"),
              )) {
                logger("build").warn("{line}", { line });
              }
              if (serverReport !== undefined) {
                print(
                  `${target}: ${files.length} files (${formatBytes(totalBytes(files))}), ${serverReport.migrations.length} migrations${serverReport.aot ? " (AOT)" : ""} in ${outDir}`,
                );
                return;
              }
              for (const line of sizeReport(clientReport!.assetChanges)) print(line);
              const suffix = clientReport!.target === "native" ? " (AOT)" : "";
              print(
                `${target}: ${files.length} files, ${formatPackages(files)}${suffix} in ${outDir}`,
              );
              const remote = formatRemote(clientReport!);
              if (remote !== undefined) print(remote);
            }).pipe(Effect.scoped),
        ).pipe(Command.withDescription("write a release build, by default to <dir>/dist/<target>"));

        yield* cli.register(command, "command-build");
      }),
    ),
});
