import { migrations } from "@project/migrations.gen";
import { roomManifest } from "@project/rooms";
import { Closed, Unavailable } from "@takten/api-client/rooms";
import { configureLogging } from "@takten/log";
import {
  createBundledServer,
  createRoomManager,
  matchDirectoryLayer,
  regionalConfig,
  roomApiLayer,
  RoomServerError,
  runRoomServer,
} from "@takten/server";
import {
  authSessionsMigration,
  createAccessTokenAuthority,
  makeDbSessionAuthority,
} from "@takten/server/auth";
import { composeMigrations, DbPoolHealth, runMigrations } from "@takten/server/db";
import { bunSqlClientLayer } from "@takten/server/db/bun";
import { Clock, Config, ConfigProvider, Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { Member, Life } from "../royale/match";
import { valleyRooms } from "./valley";
import { network as valleyNetwork } from "../royale/network";
import { admission } from "./admission";

export const developmentProgram = Effect.fn("Suncrest.development")(function* (
  startPolicy: "automatic" | "manual",
) {
  const ticketSecret = yield* Config.Redacted("TICKET_SECRET");
  const paired = process.env.TAKTEN_ROOM_PEERS === "2";
  const queue = admission(paired, yield* Clock.Clock, valleyNetwork.fingerprint);
  const options = yield* valleyRooms(ticketSecret, queue.ready, queue.parties);
  const rooms = yield* createRoomManager({ ...options, idleTimeoutMs: Infinity });
  const room = yield* rooms.createRoom({
    roomId: "valley",
    ownerId: "server",
    start: "ready",
    minimumPlayers: queue.minimumPlayers,
    startWhenReady: paired && startPolicy === "automatic",
    allocation: queue.allocation,
  });
  const { apiLayer, start } = queue.bind(rooms, room, () => server.wsUrl(room.roomId));
  const server = yield* createBundledServer({
    pairedDevelopment: true,
    // Opt into the dev-origin handshake. server.wsUrl reads the accepted proxy origin.
    onDevelopmentOrigin() {},
    apiLayer,
    rooms,
    hostname: yield* Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
    port: yield* Config.Int("PORT").pipe(Config.withDefault(0)),
    installSignalHandlers: true,
  });
  process.send?.({ type: "takten:server-ready", url: server.url });
  if (startPolicy === "automatic") yield* Effect.raceFirst(start, room.closed);
  yield* room.closed;
});

const program = Effect.gen(function* () {
  const config = yield* regionalConfig(roomManifest);
  const database = Config.Redacted("DATABASE_URL");
  const url = yield* (
    config.development ? database.pipe(Config.withDefault(Redacted.make(":memory:"))) : database
  ).pipe(Effect.mapError(() => new RoomServerError({ stage: "config", detail: "DATABASE_URL" })));
  if (!Redacted.value(url).trim())
    return yield* new RoomServerError({ stage: "config", detail: "DATABASE_URL" });
  const { apiPrefix, wsPrefix } = roomManifest;
  const region = config.region.region;
  let publicRoomOrigin = config.development ? "" : config.roomOrigin;
  const rooms = yield* valleyRooms(config.ticketSecret).pipe(
    Effect.mapError(
      () => new RoomServerError({ stage: "preflight", detail: "valley simulation inputs" }),
    ),
  );
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const dbPoolHealth = yield* DbPoolHealth;
    const db = yield* Effect.context<
      SqlClient.SqlClient | import("@takten/server/db").TaktenDbMeta
    >();
    const sessions = yield* makeDbSessionAuthority({
      region,
      accessTokenAuthority: createAccessTokenAuthority({ signingKeys: config.signingKeys }),
    });
    yield* runRoomServer({
      ...(config.development && {
        onDevelopmentOrigin: (origin: string) => {
          publicRoomOrigin = origin.replace(/^http:/, "ws:");
        },
      }),
      region: config.region,
      clientOrigin: config.clientOrigin,
      listen: {
        ...config.listen,
        apiPathPrefixes: [apiPrefix],
        wsPathPrefix: wsPrefix,
        dbPoolHealth,
      },
      startup: () =>
        runMigrations(composeMigrations(authSessionsMigration, migrations)).pipe(
          Effect.provide(db),
          Effect.asVoid,
          Effect.mapError(
            () => new RoomServerError({ stage: "migration", detail: "session and result tables" }),
          ),
        ),
      rooms: {
        ...rooms,
        maxRooms: 1,
        gracePeriodMs: 30000,
        idleTimeoutMs: 60000,
        drainTimeoutMs: 210000,
        settleTimeoutMs: 5000,
        onDrainSnapshot: ({ matchId, roster, reason, app }) => {
          if (!roster) return Effect.void;
          const survivors = new Set<number>();
          app.world.query(Member, Life).each((_id, member, life) => {
            if (life.phase !== "eliminated") survivors.add(member.seat);
          });
          return sql.withTransaction(
            Effect.forEach(
              roster.players,
              ({ playerId, seat }) => {
                const outcome =
                  reason !== "match_ended"
                    ? "interrupted"
                    : survivors.has(seat)
                      ? "survived"
                      : "eliminated";
                return sql`INSERT INTO relay_results (match_id,player_id,outcome) VALUES (${matchId},${playerId},${outcome}) ON CONFLICT (match_id,player_id) DO NOTHING`;
              },
              { discard: true },
            ),
          );
        },
      },
      directory: (rooms) =>
        matchDirectoryLayer(rooms, {
          region,
          build: valleyNetwork.fingerprint,
          minimumPlayers: 2,
          wsPrefix,
          roomOrigin: () => publicRoomOrigin,
          healthy: () => dbPoolHealth.isHealthy(),
        }),
      apiLayer: (directory) =>
        roomApiLayer({
          prefix: apiPrefix,
          directory,
          sessions,
          auth: config.auth,
          result: ({ playerId }, matchId) =>
            Effect.gen(function* () {
              const [row] = yield* sql<{
                outcome: string;
              }>`SELECT outcome FROM relay_results WHERE match_id=${matchId} AND player_id=${playerId}`.pipe(
                Effect.mapError(() => new Unavailable({ retryAfterMs: 1000 })),
              );
              if (row) return { state: "complete" as const, result: { outcome: row.outcome } };
              return yield* new Closed({ roomId: "" });
            }),
        }),
    });
  }).pipe(
    Effect.provide(bunSqlClientLayer({ url })),
    Effect.catchTag("SqlError", () =>
      Effect.fail(new RoomServerError({ stage: "preflight", detail: "DATABASE_URL" })),
    ),
  );
});

if (import.meta.main) {
  configureLogging({ level: "info" });
  const entry = Effect.gen(function* () {
    if (process.env.TAKTEN_ROOM_PEERS || process.env.TAKTEN_DEV === "1")
      return yield* developmentProgram("automatic");
    return yield* program;
  });
  await Effect.runPromise(
    Effect.scoped(entry).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))),
    ),
  );
}
