import {
  AssetsServiceKey,
  BuildServiceKey,
  EngineRestartRequired,
  startDevServer,
} from "@takten/build";
import { logger } from "@takten/log";
import {
  CliExitError,
  CliRegistryService,
  definePlugin,
  DevServicesLive,
  optionalDirArg,
  portFlag,
  ServerServiceKey,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option, Queue, Stream } from "effect";
import { Command, Flag } from "effect/cli";

import { openSnapshot, resolveSource, selectedInput, snapshotFlags } from "../snapshot";
import { sceneFlag } from "../sceneSelection";

import { devChildPort, ENGINE_RESTART_EXIT } from "../devSupervisor";

export const devCommand = definePlugin({
  name: "command-dev",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey, ServerServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const toolHost = yield* ToolHostKey;
        const command = Command.make(
          "dev",
          {
            ...snapshotFlags,
            dir: optionalDirArg(),
            port: portFlag({ default: 3100 }),
            host: Flag.String("host").pipe(
              Flag.withDescription("Hostname to listen on"),
              Flag.withDefault("localhost"),
            ),
            scene: sceneFlag,
            noServices: Flag.Boolean("no-services").pipe(
              Flag.withDescription("Skip starting local Docker services"),
              Flag.withDefault(false),
            ),
            noServer: Flag.Boolean("no-server").pipe(
              Flag.withDescription("Skip starting the project backend server"),
              Flag.withDefault(false),
            ),
            approveServices: Flag.Boolean("approve-services").pipe(
              Flag.withDescription("Approve running local Docker services for this project"),
              Flag.withDefault(false),
            ),
          },
          ({
            source,
            expectedRevision,
            dir,
            port,
            host: hostname,
            scene,
            noServices,
            noServer,
            approveServices,
          }) =>
            Effect.scoped(
              Effect.gen(function* () {
                const childPort = devChildPort();
                const changes = yield* Queue.sliding<boolean>(1);
                const project = yield* toolHost.project.open(Option.getOrElse(dir, () => "."));
                // A plain offline dev server keeps its file watcher. A selected preview
                // is pinned for the lifetime of this server, including lazy asset requests.
                const selection = selectedInput(source, expectedRevision);
                const selected = yield* resolveSource(project.root, selection.source);
                const preview =
                  selected === "session" ||
                  selection.source !== undefined ||
                  selection.expectedRevision !== undefined
                    ? yield* openSnapshot(toolHost, { ...selection, source: selected })
                    : undefined;
                const server = yield* startDevServer(preview?.host ?? toolHost, {
                  port: childPort || port,
                  hostname,
                  noServices,
                  noServer,
                  approveServices,
                  ...(Option.isSome(scene) ? { scene: scene.value } : {}),
                  onError: (error) => {
                    const log = logger("build");
                    if (error instanceof EngineRestartRequired) log.error(error.message);
                    else log.error("{error}", { error });
                  },
                  ...(childPort === undefined
                    ? {}
                    : {
                        onEngineChange: (error) => {
                          Queue.offerUnsafe(changes, error !== undefined);
                        },
                      }),
                }).pipe(Effect.provide(DevServicesLive));
                if (childPort !== undefined) process.send?.(server.port);
                console.log(`${project.config.name}: ${server.url}`);
                if (preview) console.log(preview.receipt.source, preview.receipt.revision);
                if (childPort === undefined) return yield* Effect.never;
                yield* Stream.fromQueue(changes).pipe(
                  Stream.debounce("750 millis"),
                  Stream.filter((changed) => changed),
                  Stream.runHead,
                );
                return yield* new CliExitError({ code: ENGINE_RESTART_EXIT, message: "" });
              }),
            ),
        ).pipe(
          Command.withDescription(
            "serve a pinned preview when attached or explicitly selected, with live reload for plain offline dev",
          ),
        );

        yield* cli.register(command, "command-dev");
      }),
    ),
});
