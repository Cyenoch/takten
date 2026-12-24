import { AssetsServiceKey, AuditServiceKey, BuildServiceKey } from "@takten/build";
import {
  CliRegistryService,
  definePlugin,
  optionalDirArg,
  reserveStdout,
  ServerServiceKey,
  ToolHostKey,
} from "@takten/tools-host";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { trustScriptsFlag } from "./script";

export const mcpCommand = definePlugin({
  name: "command-mcp",
  requires: [
    CliRegistryService,
    ToolHostKey,
    BuildServiceKey,
    AssetsServiceKey,
    AuditServiceKey,
    ServerServiceKey,
  ],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "mcp",
          {
            dir: optionalDirArg(),
            trustScripts: trustScriptsFlag,
            roomObserver: Flag.Boolean("room-observer").pipe(
              Flag.withDefault(false),
              Flag.withDescription(
                "Expose only read-only paired room observation for this local project",
              ),
            ),
          },
          ({ dir, trustScripts, roomObserver }) =>
            Effect.gen(function* () {
              // Standard output is the protocol, and plugins and the game run in this process.
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const [{ serveMcpEffect }, { projectTools }] = yield* Effect.tryPromise({
                try: () => Promise.all([import("../mcp/server"), import("../mcp/tools")]),
                catch: (error) => error,
              });
              const { tools, list, changes, close } = yield* projectTools(
                host,
                trustScripts,
                roomObserver,
              );
              yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  const serverExit = yield* Effect.exit(
                    restore(serveMcpEffect(tools, list, Bun.stdin.stream(), print, changes)),
                  );
                  const closeExit = yield* Effect.exit(close());
                  if (Exit.isFailure(serverExit)) {
                    if (Cause.hasInterruptsOnly(serverExit.cause)) {
                      if (Exit.isFailure(closeExit)) {
                        return yield* Effect.failCause(closeExit.cause);
                      }
                      return yield* Effect.failCause(serverExit.cause);
                    }
                    return yield* Effect.failCause(
                      Exit.isFailure(closeExit)
                        ? Cause.combine(serverExit.cause, closeExit.cause)
                        : serverExit.cause,
                    );
                  }
                  if (Exit.isFailure(closeExit)) {
                    return yield* Effect.failCause(closeExit.cause);
                  }
                }),
              );
            }),
        ).pipe(
          Command.withDescription(
            "let agents read, edit, run and look at the project (MCP over stdio)",
          ),
        );

        yield* cli.register(command, "command-mcp");
      }),
    ),
});
