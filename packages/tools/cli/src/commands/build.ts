import { relative } from "node:path";
import {
  BuildServiceKey,
  formatBytes,
  formatPackages,
  formatRemote,
  totalBytes,
  type AssetChange,
  type ServerBuildReport,
  type ServerDelivery,
  type SnapshotReceipt,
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

/** Computes the relative Docker build context path for a room container export. */
export function relativeBuildContext(projectRoot: string, outDir: string): string {
  const relContext = relative(projectRoot, outDir).replaceAll("\\", "/");
  if (relContext === "") return ".";
  if (relContext === ".." || relContext.startsWith("../")) return outDir;
  return relContext;
}

/** Builds the bounded machine-readable receipt shared by CLI `--json` and MCP `build_room_container`. */
export function buildRoomContainerReceipt(
  projectRoot: string,
  receipt: SnapshotReceipt,
  report: ServerBuildReport,
) {
  return {
    ...receipt,
    target: "server" as const,
    context: relativeBuildContext(projectRoot, report.outDir),
    dir: report.outDir,
    buildId: report.buildId,
    script: report.script,
    migrations: report.migrations.length,
    files: report.files.length,
    bytes: totalBytes(report.files),
    roomContainer: report.roomContainer!,
  };
}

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
            deviceFrames: Flag.Boolean("device-frames").pipe(
              Flag.withDescription(
                "Build a separate development capture package for WeChat or Douyin",
              ),
              Flag.withDefault(false),
            ),
            aot: Flag.Boolean("aot").pipe(
              Flag.withDescription(
                "Compile a server or native target to a standalone executable for this platform with Bun AOT",
              ),
              Flag.withDefault(false),
            ),
            roomContainer: Flag.Boolean("room-container").pipe(
              Flag.withDescription(
                "Export a self-contained Docker room container context alongside dist/server (only valid for --target server; mutually exclusive with --aot)",
              ),
              Flag.withDefault(false),
            ),
            json: jsonFlag,
          },
          ({
            source,
            expectedRevision,
            dir,
            target,
            out,
            appid,
            remoteUrl,
            deviceFrames,
            aot,
            roomContainer,
            json,
          }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              if (
                deviceFrames &&
                ((target !== "wechat" && target !== "douyin") || Option.isNone(out))
              )
                return yield* new CliUsageError({
                  message:
                    "--device-frames requires --target wechat or douyin and a separate --out directory",
                });
              if (roomContainer && aot) {
                return yield* new CliUsageError({
                  message: "--room-container cannot be combined with --aot",
                });
              }
              if (roomContainer && target !== "server") {
                return yield* new CliUsageError({
                  message: '--room-container is only valid for target "server"',
                });
              }
              if (aot && !isServerTarget(target) && target !== "native") {
                return yield* new CliUsageError({
                  message: "--aot is only valid for server, api, game-server, or native targets",
                });
              }
              const overrides = yield* resolveCliProjectOverrides({ target, appid, remoteUrl });
              const project = yield* host.project.open(
                Option.getOrElse(dir, () => "."),
                overrides !== undefined ? { overrides } : undefined,
              );
              const inputs = yield* savedInputs(host, selectedInput(source, expectedRevision));
              const build = yield* host.service(BuildServiceKey);
              const outDirArg = Option.getOrUndefined(out);
              const delivery: ServerDelivery = roomContainer ? { roomContainer: true } : { aot };
              const serverReport = isServerTarget(target)
                ? yield* build.runServer(target, outDirArg, {
                    ...delivery,
                    verifyInputs: inputs.verify,
                  })
                : undefined;
              const clientReport = isServerTarget(target)
                ? undefined
                : yield* build.run(target, outDirArg, {
                    deviceFrames,
                    verifyInputs: inputs.verify,
                    recordImport: inputs.recordImport,
                  });
              const report = serverReport ?? clientReport!;
              const { files, outDir, buildId, warnings } = report;
              if (json) {
                const result =
                  serverReport?.roomContainer !== undefined
                    ? buildRoomContainerReceipt(project.root, inputs.receipt, serverReport)
                    : {
                        ...inputs.receipt,
                        target,
                        dir: outDir,
                        buildId,
                        files: files.length,
                        bytes: totalBytes(files),
                        ...(clientReport?.effectPages && {
                          effectPages: clientReport.effectPages,
                        }),
                        ...(serverReport !== undefined && {
                          script: serverReport.script,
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
                if (serverReport.roomContainer !== undefined) {
                  const rc = serverReport.roomContainer;
                  const context = relativeBuildContext(project.root, outDir);
                  print(
                    `${target} (room-container, ${rc.qualification}): revision ${inputs.receipt.revision}, buildId ${buildId}, context ${context}, ${files.length} files (${formatBytes(totalBytes(files))}; runtime ${rc.runtimeFileCount} files, ${formatBytes(rc.runtimeBytes)}), ${serverReport.migrations.length} migrations, script ${serverReport.script}, base ${rc.baseImage} in ${outDir}`,
                  );
                  print(
                    `templates: ${rc.dockerfile}, ${rc.ignore}, ${rc.environment}, ${rc.compose}`,
                  );
                  return;
                }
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
