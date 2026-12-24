import { validOrigin, type RegionConfig } from "@takten/api-client/rooms";
import { logger } from "@takten/log";
import { Context, Deferred, Effect, Layer, type Redacted, type Scope } from "effect";
import { createBundledServer, type BundledApiLayer, type BundledServerOptions } from "./bundled";
import { MatchDirectory, type MatchDirectoryApi } from "./matchDirectory";
import {
  createRoomManager,
  type RoomManagerOptions,
  type RoomManagerApi,
  type PreparedRoomOptions,
} from "./roomManager";
import type { RoomLoadFailure } from "./errors";
import {
  loopback,
  RoomServerError,
  type RoomServerFailure,
  validateListen,
  validateSigningSecret,
} from "./roomConfig";

interface ProcessOptions {
  readonly listen: Pick<
    BundledServerOptions,
    | "hostname"
    | "port"
    | "wsLimits"
    | "wsPathPrefix"
    | "apiPathPrefixes"
    | "maxBodyBytes"
    | "dbPoolHealth"
  >;
  readonly startup?: () => Effect.Effect<void, RoomServerFailure, Scope.Scope>;
  readonly maintenance?: Effect.Effect<void>;
}
export interface RoomServerConfig extends ProcessOptions {
  readonly region: RegionConfig;
  readonly clientOrigin: string;
  readonly rooms: PreparedRoomOptions;
  readonly directory: (
    manager: RoomManagerApi<"replication">,
  ) => Layer.Layer<MatchDirectory, RoomLoadFailure>;
  readonly apiLayer: (directory: MatchDirectoryApi) => BundledApiLayer;
  readonly onDevelopmentOrigin?: (origin: string) => void;
}
type StarterRooms = Extract<RoomManagerOptions, { readonly mode?: "rollback" }>;
export interface StarterServerConfig extends ProcessOptions {
  readonly directory?: never;
  readonly rooms: Omit<StarterRooms, "ticketSecret" | "tickets"> & {
    readonly ticketSecret: Redacted.Redacted<string>;
  };
  readonly apiLayer: BundledApiLayer;
}

const failure = (stage: RoomServerError["stage"], detail: string) =>
  new RoomServerError({ stage, detail });
const boot = Effect.fn("RoomServer.boot")(
  function* (config: RoomServerConfig | StarterServerConfig) {
    const { listen, rooms } = config;
    yield* validateListen(listen.hostname ?? "127.0.0.1", listen.port ?? 0);
    yield* validateSigningSecret("TICKET_SECRET", rooms.ticketSecret);
    for (const [field, value] of Object.entries({
      maxBodyBytes: listen.maxBodyBytes,
      maxRooms: rooms.maxRooms,
      maxPlayers: rooms.maxPlayers,
      stepRate: rooms.stepRate,
      gracePeriodMs: rooms.gracePeriodMs,
      idleTimeoutMs: rooms.idleTimeoutMs,
      settleTimeoutMs: rooms.settleTimeoutMs,
      drainTimeoutMs: rooms.drainTimeoutMs,
    })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
        return yield* failure("config", field);
    }
    if (
      rooms.maxSpectators !== undefined &&
      (!Number.isSafeInteger(rooms.maxSpectators) || rooms.maxSpectators < 0)
    )
      return yield* failure("config", "maxSpectators");
    if (config.directory && (rooms.maxPlayers ?? 1) > 63)
      return yield* failure("config", "maxPlayers");
    if (config.directory && !validOrigin(config.clientOrigin, "https"))
      return yield* failure("config", "CLIENT_ORIGIN");
    if (config.startup)
      yield* Effect.suspend(config.startup).pipe(
        Effect.catchDefect(() => Effect.fail(failure("preflight", "startup"))),
      );
    if (listen.dbPoolHealth && !listen.dbPoolHealth.isHealthy())
      return yield* failure("preflight", "database health");
    if (!config.directory)
      return yield* createBundledServer({
        ...listen,
        rooms: config.rooms,
        apiLayer: config.apiLayer,
      });
    const manager = yield* createRoomManager(config.rooms).pipe(
      Effect.catchDefect(() => Effect.fail(failure("config", "rooms"))),
    );
    const ctx = yield* Effect.suspend(() => Layer.build(config.directory(manager))).pipe(
      Effect.catchDefect(() => Effect.fail(failure("directory", "room preparation"))),
    );
    const directory = Context.get(ctx, MatchDirectory);
    const status = directory.status();
    if (
      status.region !== config.region.region ||
      (status.state === "ready" && status.route !== config.region.region)
    )
      return yield* failure("directory", "REGION");
    return yield* createBundledServer({
      ...listen,
      rooms: manager,
      apiLayer: config.apiLayer(directory),
      clientOrigin: config.clientOrigin,
      ...(config.onDevelopmentOrigin && {
        pairedDevelopment: true,
        onDevelopmentOrigin: config.onDevelopmentOrigin,
      }),
    });
  },
  Effect.catchDefect(() => Effect.fail(failure("listen", "listener or HTTP routes"))),
);

/** The process owns one pair of signal handlers until all scoped finalizers finish. */
export const runRoomServer = Effect.fn("RoomServer.run")(function* (
  config: RoomServerConfig | StarterServerConfig,
): Effect.fn.Return<void, RoomServerFailure, Scope.Scope> {
  const stop = yield* Deferred.make<void>();
  const signal = () => {
    Deferred.doneUnsafe(stop, Effect.void);
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("SIGINT", signal);
      process.on("SIGTERM", signal);
    }),
    () =>
      Effect.sync(() => {
        process.off("SIGINT", signal);
        process.off("SIGTERM", signal);
      }),
  );
  if (config.maintenance)
    yield* Effect.forkScoped(config.maintenance.pipe(Effect.andThen(Effect.sync(signal))));
  const server = yield* Effect.raceFirst(boot(config), Deferred.await(stop));
  if (!server) return;
  if (!server.readiness.isReady().ready) return yield* failure("preflight", "database health");
  if (!Deferred.isDoneUnsafe(stop)) {
    if (process.send) {
      if (!loopback(server.hostname) || !server.port)
        return yield* failure("ipc", "loopback listener required");
      yield* Effect.try({
        try: () => process.send!({ type: "takten:server-ready", url: server.url }),
        catch: () => failure("ipc", "parent unavailable"),
      });
    } else logger("server").info("server listening on {url}", { url: server.url });
  }
  yield* Effect.raceFirst(
    server.stopped,
    Deferred.await(stop).pipe(Effect.andThen(server.drain())),
  ).pipe(
    Effect.mapError((error) =>
      failure(error.reason.startsWith("settle_") ? "settle" : "drain", error.reason),
    ),
  );
}, Effect.scoped);
