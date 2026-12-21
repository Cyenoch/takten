import { parseArgs } from "node:util";
import { BunHttpServer, BunRuntime } from "@effect/platform-bun";
import { configureLogging, logger } from "@takten/log";
import { bunSqlClientLayer } from "@takten/server/db/bun";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { SqlClient } from "effect/sql";

import { createSaveServerLayer } from "./server";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "4720" },
    /** `0.0.0.0` lets other machines on the network in. */
    host: { type: "string", default: "localhost" },
    database: { type: "string", default: ":memory:" },
  },
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`--port must be a number from 0 to 65535, got "${values.port}"`);
}
const host = values.host;
const dbPath = values.database;
const isPg =
  dbPath.toLowerCase().startsWith("postgres://") ||
  dbPath.toLowerCase().startsWith("postgresql://");

configureLogging({ level: "info" });

const DbLayer = bunSqlClientLayer({
  dialect: isPg ? "pg" : "sqlite",
  url: dbPath,
});

// Whoever says a name is that player: for trying things out only.
const saveServerOptions = { signIn: (code: string) => Effect.succeed(code) };

const ServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    if (!isPg && dbPath !== ":memory:") {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe("PRAGMA journal_mode = WAL");
    }
    return createSaveServerLayer(saveServerOptions);
  }),
).pipe(Layer.provide(DbLayer));

const LogAddress = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    const addr = server.address;
    const boundPort = addr._tag === "UnixPathAddress" ? port : addr.port;
    const origin = `http://${host}:${boundPort}`;
    logger("save-server").info("Development save server on {url}. It believes every name.", {
      url: origin,
    });
  }),
);

const AppLayer = Layer.mergeAll(
  HttpRouter.serve(ServerLayer, { disableLogger: true }),
  LogAddress,
).pipe(Layer.provide(BunHttpServer.layer({ port, hostname: host })));

Layer.launch(AppLayer).pipe(BunRuntime.runMain);
