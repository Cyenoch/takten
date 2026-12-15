import { BunRuntime, BunServices } from "@effect/platform-bun";
import { configureLogging, logger } from "@takten/log";
import { Config, Effect } from "effect";
import { Command, Flag } from "effect/cli";

import { RelayPortSchema, startRelay } from "./relay";

const relayCommand = Command.make(
  "relay",
  {
    port: Flag.Int("port").pipe(
      Flag.withDescription("Port to listen on (0 picks an ephemeral port)"),
      Flag.withSchema(RelayPortSchema),
      Flag.withFallbackConfig(Config.Int("RELAY_PORT").pipe(Config.withDefault(4710))),
    ),
    /** `0.0.0.0` lets other machines on the network in. */
    host: Flag.String("host").pipe(
      Flag.withDescription("Hostname or IP to bind"),
      Flag.withFallbackConfig(Config.String("RELAY_HOST").pipe(Config.withDefault("localhost"))),
    ),
  },
  Effect.fn("Relay.cli")(function* ({ port, host }) {
    configureLogging({ level: "info" });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const relay = yield* startRelay({ port, hostname: host });
        logger("relay").info("Development relay on {url}. Not a production service.", {
          url: relay.url,
        });
        yield* Effect.never;
      }),
    );
  }),
).pipe(Command.withDescription("Development relay for @takten/net"));

relayCommand.pipe(
  Command.run({ version: "0.1.0" }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
