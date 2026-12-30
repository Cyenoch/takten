import {
  AssetsServiceKey,
  BuildServiceKey,
  EngineRestartRequired,
  isLoopbackHostname,
  startDevServer,
} from "@takten/build";
import { logger } from "@takten/log";
import {
  CliExitError,
  CliRegistryService,
  CliUsageError,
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
            roomPeers: Flag.Int("room-peers").pipe(
              Flag.withDescription(
                "Launch paired local Web peers against the project backend (currently supports 2)",
              ),
              Flag.optional,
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
            roomPeers,
          }) =>
            Effect.scoped(
              Effect.gen(function* () {
                const requestedPeers = Option.getOrUndefined(roomPeers);
                if (requestedPeers !== undefined) {
                  if (requestedPeers !== 2) {
                    return yield* new CliUsageError({
                      message: `[dev] --room-peers currently supports only 2 local peers, got ${requestedPeers}`,
                    });
                  }
                  if (!isLoopbackHostname(hostname)) {
                    return yield* new CliUsageError({
                      message: `[dev] --room-peers 2 requires a loopback --host (localhost, 127.0.0.1, or ::1), got "${hostname}"`,
                    });
                  }
                  if (noServer) {
                    return yield* new CliUsageError({
                      message:
                        "[dev] --room-peers 2 cannot be combined with --no-server: a real bundled backend is required",
                    });
                  }
                  if (Option.isSome(scene)) {
                    return yield* new CliUsageError({
                      message:
                        "[dev] --room-peers 2 cannot be combined with --scene: paired room playtest preserves the project's ordinary launch intent",
                    });
                  }
                }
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
                  serviceRoot: project.root,
                  revision: preview?.receipt.revision,
                  noServices,
                  noServer,
                  approveServices,
                  ...(requestedPeers === 2
                    ? {
                        roomPeers: 2 as const,
                        roomDevMeta: {
                          source: preview ? preview.receipt.source : "disk",
                          revision: preview ? preview.receipt.revision : "live",
                        },
                      }
                    : {}),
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
                if (server.roomDev) {
                  const unsubscribe = server.roomDev.subscribe((phase, status) => {
                    const peers = Object.entries(status.peers).map(([label, peer]) => {
                      const base = `${label}=${peer.phase}`;
                      if ("seat" in peer)
                        return `${base} seat=${peer.seat} room=${peer.roomId} protocol=${peer.protocol}`;
                      return "reason" in peer ? base + " " + peer.reason : base;
                    });
                    const { generation, source, revision } = status;
                    console.log(
                      `paired-room peers=2 ${phase} generation=${generation} source=${source} revision=${revision} ${peers.join(" ")}`,
                    );
                  });
                  yield* Effect.addFinalizer(() =>
                    Effect.sync(() => {
                      unsubscribe();
                    }),
                  );
                }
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
