import {
  CliRegistryService,
  definePlugin,
  DevServicesLive,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  servicesDown,
  servicesLogs,
  servicesReset,
  servicesStatus,
  servicesUp,
  ToolHostKey,
  wholeNumberFlag,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { answer } from "../answer";

function formatPorts(ports: Readonly<Record<string, number>>): string {
  const entries = Object.entries(ports);
  if (entries.length === 0) return "-";
  return entries.map(([key, port]) => `${key}=127.0.0.1:${port}`).join(", ");
}

export const servicesCommand = definePlugin({
  name: "command-services",
  requires: [CliRegistryService, ToolHostKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;

        const up = Command.make(
          "up",
          {
            dir: optionalDirArg(),
            service: Flag.String("service").pipe(
              Flag.optional,
              Flag.withDescription("start only this configured service"),
            ),
            approve: Flag.Boolean("approve").pipe(
              Flag.withDefault(false),
              Flag.withDescription("approve running local Docker services for this project"),
            ),
            approveServices: Flag.Boolean("approve-services").pipe(
              Flag.withDefault(false),
              Flag.withDescription("alias for --approve"),
            ),
            allowCustomServices: Flag.Boolean("allow-custom-services").pipe(
              Flag.withDefault(false),
              Flag.withDescription("opt in to running custom containers declared in takten.json"),
            ),
            json: jsonFlag,
          },
          ({ dir, service, approve, approveServices, allowCustomServices, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const project = yield* host.project.open(Option.getOrElse(dir, () => "."));
              const serviceName = Option.getOrUndefined(service);
              const report = yield* servicesUp(project, {
                ...(serviceName !== undefined ? { service: serviceName } : {}),
                approve: approve || approveServices,
                allowCustomServices,
              }).pipe(Effect.provide(DevServicesLive));

              const lines: string[] = [];
              if (!report.configured) {
                lines.push("No local services configured in takten.json.");
              } else {
                for (const item of report.services) {
                  lines.push(
                    `${item.name} (${item.action})  ${item.image}  ${formatPorts(item.ports)}  env=[${item.envKeys.join(", ")}]`,
                  );
                }
                if (report.overriddenEnvKeys.length > 0) {
                  lines.push(`Host environment overrides: ${report.overriddenEnvKeys.join(", ")}`);
                }
              }
              answer(print, json, { problems: [], result: report }, lines);
            }),
        ).pipe(Command.withDescription("start declared local Docker development services"));

        const down = Command.make(
          "down",
          {
            dir: optionalDirArg(),
            service: Flag.String("service").pipe(
              Flag.optional,
              Flag.withDescription("stop only this configured service"),
            ),
            json: jsonFlag,
          },
          ({ dir, service, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const project = yield* host.project.open(Option.getOrElse(dir, () => "."));
              const serviceName = Option.getOrUndefined(service);
              const report = yield* servicesDown(
                project,
                serviceName !== undefined ? { service: serviceName } : undefined,
              ).pipe(Effect.provide(DevServicesLive));

              const lines: string[] = [];
              if (!report.configured && report.removedContainers.length === 0) {
                lines.push("No local services configured in takten.json.");
              } else if (report.removedContainers.length === 0) {
                lines.push("No running local service containers to stop.");
              } else {
                lines.push(
                  `Stopped and removed: ${report.removedContainers.join(", ")} (volumes preserved).`,
                );
                if (report.networkRemoved) {
                  lines.push("Removed unused project Docker network.");
                }
              }
              answer(print, json, { problems: [], result: report }, lines);
            }),
        ).pipe(
          Command.withDescription(
            "stop and remove local service containers while preserving data volumes",
          ),
        );

        const status = Command.make(
          "status",
          {
            dir: optionalDirArg(),
            json: jsonFlag,
          },
          ({ dir, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const project = yield* host.project.open(Option.getOrElse(dir, () => "."));
              const report = yield* servicesStatus(project).pipe(Effect.provide(DevServicesLive));

              const lines: string[] = [];
              if (
                !report.configured &&
                report.services.length === 0 &&
                report.orphanVolumes.length === 0
              ) {
                lines.push("No local services configured in takten.json.");
              } else {
                for (const item of report.services) {
                  const detail = item.reason ? ` (${item.reason})` : "";
                  lines.push(
                    `${item.name}  ${item.status}${detail}  ${item.image}  ${formatPorts(item.ports)}`,
                  );
                }
                if (report.orphanVolumes.length > 0) {
                  lines.push(`Orphan volumes: ${report.orphanVolumes.join(", ")}`);
                }
              }
              answer(print, json, { problems: [], result: report }, lines);
            }),
        ).pipe(Command.withDescription("inspect local Docker service status without secrets"));

        const logs = Command.make(
          "logs",
          {
            service: Argument.String("service").pipe(
              Argument.withDescription("configured service name"),
            ),
            dir: optionalDirArg(),
            follow: Flag.Boolean("follow").pipe(
              Flag.withAlias("f"),
              Flag.withDefault(false),
              Flag.withDescription("follow log output"),
            ),
            tail: wholeNumberFlag("tail", {
              min: 1,
              max: 10_000,
              default: 100,
              description: "number of trailing lines to print",
            }),
          },
          ({ service, dir, follow, tail }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const project = yield* host.project.open(Option.getOrElse(dir, () => "."));
              yield* servicesLogs(project, service, {
                tail,
                follow,
                onLine: print,
              }).pipe(Effect.provide(DevServicesLive));
            }),
        ).pipe(Command.withDescription("stream redacted logs for a local service container"));

        const reset = Command.make(
          "reset",
          {
            dir: optionalDirArg(),
            service: Flag.String("service").pipe(
              Flag.optional,
              Flag.withDescription("reset only this configured service"),
            ),
            volume: Flag.Boolean("volume").pipe(
              Flag.withDefault(false),
              Flag.withDescription("also delete owned service data volume(s) (requires --yes)"),
            ),
            yes: Flag.Boolean("yes").pipe(
              Flag.withDefault(false),
              Flag.withDescription("confirm destructive volume deletion"),
            ),
            json: jsonFlag,
          },
          ({ dir, service, volume, yes, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const project = yield* host.project.open(Option.getOrElse(dir, () => "."));
              const serviceName = Option.getOrUndefined(service);
              const report = yield* servicesReset(project, {
                ...(serviceName !== undefined ? { service: serviceName } : {}),
                volume,
                yes,
              }).pipe(Effect.provide(DevServicesLive));

              const lines: string[] = [];
              if (
                !report.configured &&
                report.removedContainers.length === 0 &&
                report.removedVolumes.length === 0
              ) {
                lines.push("No local services configured in takten.json.");
              } else {
                lines.push(
                  `Removed containers: ${report.removedContainers.join(", ") || "(none)"}`,
                );
                if (volume) {
                  lines.push(`Removed volumes: ${report.removedVolumes.join(", ") || "(none)"}`);
                }
              }
              answer(print, json, { problems: [], result: report }, lines);
            }),
        ).pipe(
          Command.withDescription(
            "reset local service containers and optionally delete data volumes (--volume --yes)",
          ),
        );

        const command = Command.make("services").pipe(
          Command.withDescription(
            "manage local Docker development services declared in takten.json",
          ),
          Command.withSubcommands([up, down, status, logs, reset]),
        );

        yield* cli.register(command, "command-services");
      }),
    ),
});
