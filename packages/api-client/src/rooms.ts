import { Platform, PlatformError } from "@takten/platform";
import {
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Result,
  Schedule,
  Schema,
  SchemaIssue,
  Scope,
  Semaphore,
} from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { Host } from "effect/net";
import { ApiDecodeError, ApiHttpError, makeApiClient, Unauthorized } from "./index";
import {
  createPlatformSocketNetTransport,
  SplitJoinTicketResponseSchema,
  type SplitNetTransport,
  type SplitRoomFence,
} from "./split";

export interface ApiOriginConfig {
  readonly web?: string;
  readonly miniGame?: string;
  readonly headless?: string;
}

/** Exact ASCII origins. Effect's host codec handles domains, IPv4 and bracketed IPv6 without URL. */
export function validOrigin(raw: string, scheme: "https" | "wss" | "http" | "ws"): boolean {
  const match = /^(https?|wss?):\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(raw);
  if (!match || match[1] !== scheme || match[2]!.endsWith(".")) return false;
  const defaultPort = scheme.endsWith("s") ? "443" : "80";
  if (match[3] === defaultPort) return false;
  const parsed = Host.hostPortFromString(match[2] + ":" + (match[3] ?? defaultPort));
  return (
    Result.isSuccess(parsed) &&
    Host.formatHostPort(parsed.success) === match[2] + ":" + (match[3] ?? defaultPort)
  );
}

export function resolveApiBaseUrl(platform: string, origins: ApiOriginConfig = {}) {
  const mini = platform === "wechat" || platform === "douyin";
  const raw = platform === "web" ? (origins.web ?? "") : mini ? origins.miniGame : origins.headless;
  if (
    (platform === "web" && raw === "") ||
    (raw && (validOrigin(raw, "https") || (!mini && validOrigin(raw, "http"))))
  )
    return Effect.succeed(raw);
  return Effect.fail(new PlatformError({ detail: "[api] invalid " + platform + " API origin" }));
}

export const Region = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/));
export type Region = typeof Region.Type;
export const RegionConfig = Schema.Struct({
  region: Region,
  apiOrigin: Schema.NonEmptyString,
  allowedRoomOrigins: Schema.NonEmptyArray(Schema.NonEmptyString),
});
export type RegionConfig = typeof RegionConfig.Type;
export interface RoomManifest {
  readonly regions: readonly RegionConfig[];
  readonly apiPrefix: string;
  readonly wsPrefix: string;
}
export const RegionStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("ready"), region: Region, route: Schema.NonEmptyString }),
  Schema.Struct({ state: Schema.Literals(["draining", "full", "offline"]), region: Region }),
]);
export type RegionStatus = typeof RegionStatus.Type;
const identifier = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const match = Schema.Struct({ requestId: identifier, build: identifier });
const resume = Schema.Struct({ roomIncarnation: identifier });
export type JoinRequest =
  | ({ readonly kind: "match" } & typeof match.Type)
  | ({ readonly kind: "resume"; readonly roomId: string } & typeof resume.Type);
export const JoinResponse = Schema.Struct({
  ...SplitJoinTicketResponseSchema.fields,
  matchId: identifier,
  region: Region,
  // Absolute server time. Only the issuing server can adjudicate expiration.
  expiresAtMs: Schema.Int.check(Schema.isGreaterThan(0)),
  acceptedProtocol: Schema.Literal("takten.v1"),
});
export type JoinResponse = typeof JoinResponse.Encoded;
export type RegionalTicket = typeof JoinResponse.Type;
export interface AdmittedRoom {
  readonly ticket: RegionalTicket;
  readonly transport: SplitNetTransport;
}
export class Unavailable extends Schema.TaggedError<Unavailable>()(
  "Unavailable",
  { retryAfterMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) },
  { httpApiStatus: 503 },
) {}
export class Denied extends Schema.TaggedError<Denied>()(
  "Denied",
  { reason: Schema.Literals(["session", "region", "version", "expired"]) },
  { httpApiStatus: 403 },
) {}
export class VersionConflict extends Schema.TaggedError<VersionConflict>()(
  "VersionConflict",
  {},
  { httpApiStatus: 409 },
) {}
export class Closed extends Schema.TaggedError<Closed>()(
  "Closed",
  { roomId: Schema.String },
  { httpApiStatus: 410 },
) {}
export class Connection extends Schema.TaggedError<Connection>()("Connection", {
  stage: Schema.Literals(["http", "upgrade", "hello", "baseline"]),
  status: Schema.optionalKey(Schema.Int),
  field: Schema.optionalKey(Schema.String),
}) {}
export type RoomFailure = Unavailable | Denied | Closed | Connection;
export const Login = Schema.Union([
  Schema.Struct({ provider: Schema.Literal("guest") }),
  Schema.Struct({
    provider: Schema.Literals(["wechat", "douyin"]),
    code: Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  }),
]);
export const Session = Schema.Struct({
  accessToken: Schema.NonEmptyString,
  refreshToken: Schema.NonEmptyString,
  accessExpiresAtMs: Schema.Int,
  refreshExpiresAtMs: Schema.Int,
});
export const MatchResult = Schema.Union([
  Schema.Struct({ state: Schema.Literal("pending"), expiresAtMs: Schema.Int }),
  Schema.Struct({ state: Schema.Literal("complete"), result: Schema.Json }),
]);
const headers = { authorization: Schema.optionalKey(Schema.String) };
const error = [Unavailable, Denied, VersionConflict, Closed, Unauthorized] as const;
export const RoomGroup = HttpApiGroup.make("rooms").add(
  HttpApiEndpoint.get("discover", "/regions", { success: RegionStatus, error }),
  HttpApiEndpoint.post("login", "/session", { payload: Login, success: Session, error }),
  HttpApiEndpoint.post("refresh", "/session/refresh", {
    payload: Schema.Struct({ refreshToken: Schema.NonEmptyString }),
    success: Session,
    error,
  }),
  HttpApiEndpoint.post("match", "/matches", {
    headers,
    payload: match,
    success: JoinResponse,
    error,
  }),
  HttpApiEndpoint.post("resume", "/rooms/:roomId/resume", {
    params: { roomId: identifier },
    headers,
    payload: resume,
    success: JoinResponse,
    error,
  }),
  HttpApiEndpoint.get("result", "/matches/:matchId/result", {
    params: { matchId: identifier },
    headers,
    success: MatchResult,
    error,
  }),
);
export const RoomApi = HttpApi.make("roomDirectory").add(RoomGroup);
export function roomPath(prefix: string, roomId: string) {
  return prefix + "/" + encodeURIComponent(roomId) + "/ws";
}
export function selectRegion(manifest: RoomManifest, region: Region) {
  const config = manifest.regions.find((entry) => entry.region === region);
  return config ? Effect.succeed(config) : Effect.fail(new Denied({ reason: "region" }));
}

function failure(error: unknown, roomId = ""): RoomFailure {
  if (error instanceof Denied || error instanceof Unavailable || error instanceof Closed)
    return error;
  if (error instanceof VersionConflict) return new Denied({ reason: "version" });
  if (error instanceof Unauthorized) return new Denied({ reason: "session" });
  if (error instanceof ApiDecodeError) {
    const field =
      error.cause instanceof Schema.SchemaError
        ? SchemaIssue.makeFormatterStandardSchemaV1()(error.cause.issue).issues[0]?.path?.join(".")
        : undefined;
    return new Connection({
      stage: "http",
      field: field || error.phase,
      ...(error.status && { status: error.status }),
    });
  }
  if (error instanceof ApiHttpError) {
    const { status } = error;
    if (status === 401 || status === 403) return new Denied({ reason: "session" });
    if (status === 409) return new Denied({ reason: "version" });
    if (status === 410) return new Closed({ roomId });
    if (status === 429 || status === 503) {
      const seconds = Number(error.headers["retry-after"]);
      return new Unavailable({
        retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 0,
      });
    }
    return new Connection({ stage: "http", status });
  }
  return new Connection({ stage: "http" });
}

export interface RoomDirectory {
  readonly region: RegionConfig;
  discover(): Effect.Effect<RegionStatus, RoomFailure>;
  login(input: typeof Login.Type): Effect.Effect<void, RoomFailure>;
  result(matchId: string): Effect.Effect<typeof MatchResult.Type, RoomFailure>;
  open(
    request: JoinRequest,
    active?: SplitRoomFence,
  ): Effect.Effect<AdmittedRoom, RoomFailure, Platform | Scope.Scope>;
}

export const makeRoomDirectory = Effect.fn("Rooms.directory")(function* (
  manifest: RoomManifest,
  selected: Region,
): Effect.fn.Return<RoomDirectory, RoomFailure, Platform> {
  const configured = yield* selectRegion(manifest, selected);
  const platform = yield* Platform;
  const proxy = platform.name === "web" ? platform.developmentOrigin : undefined;
  if (proxy && configured !== manifest.regions[0]) return yield* new Denied({ reason: "region" });
  const region: RegionConfig = proxy
    ? {
        region: selected,
        apiOrigin: proxy,
        allowedRoomOrigins: [proxy.replace(/^http:/, "ws:")],
      }
    : configured;
  const local =
    /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?$/.test(region.apiOrigin) &&
    (platform.name === "headless" || !!proxy) &&
    validOrigin(region.apiOrigin, "http") &&
    region.allowedRoomOrigins.every(
      (origin) =>
        origin === region.apiOrigin.replace(/^http:/, "ws:") ||
        (platform.name === "headless" && validOrigin(origin, "wss")),
    );
  if (
    !local &&
    (proxy !== undefined ||
      !validOrigin(region.apiOrigin, "https") ||
      !region.allowedRoomOrigins.every((origin) => validOrigin(origin, "wss")))
  )
    return yield* new Denied({ reason: "region" });
  const client = yield* makeApiClient<typeof RoomApi, never, true>(RoomApi, {
    baseUrl: region.apiOrigin + manifest.apiPrefix,
    httpSend: (req) => platform.httpSend({ ...req, redirect: "error" }),
  }).pipe(Effect.mapError(() => new Connection({ stage: "http", field: "contract" })));
  const api = client.rooms;
  let session: typeof Session.Type | undefined;
  const lock = yield* Semaphore.make(1);
  const login = (payload: typeof Login.Type) =>
    lock.withPermit(
      api.login({ payload }).pipe(
        Effect.mapError((e) => failure(e)),
        Effect.map((value) => {
          session = value;
        }),
      ),
    );
  const authorized = <A>(
    call: (headers: { authorization: string }) => Effect.Effect<A, unknown>,
    roomId?: string,
  ) =>
    Effect.gen(function* () {
      const current = session;
      if (!current) return yield* new Denied({ reason: "session" });
      const send = (value: typeof Session.Type) =>
        call({ authorization: "Bearer " + value.accessToken });
      return yield* send(current).pipe(
        Effect.catchIf(
          (e) => e instanceof Unauthorized || (e instanceof ApiHttpError && e.status === 401),
          () =>
            Effect.gen(function* () {
              const next = yield* lock.withPermit(
                Effect.gen(function* () {
                  if (session && session !== current) return session;
                  session = yield* api.refresh({ payload: { refreshToken: current.refreshToken } });
                  return session;
                }),
              );
              return yield* send(next);
            }),
        ),
        Effect.mapError((e) => failure(e, roomId)),
      );
    });
  const open = Effect.fn("Rooms.open")(function* (request: JoinRequest, active?: SplitRoomFence) {
    const resuming = request.kind === "resume";
    if (
      resuming &&
      active &&
      (request.roomId !== active.roomId || request.roomIncarnation !== active.roomIncarnation)
    )
      return yield* new Denied({ reason: "version" });
    if (resuming && !request.roomId.startsWith(selected + ":"))
      return yield* new Denied({ reason: "region" });
    const ticket = yield* authorized(
      (headers) =>
        resuming
          ? api.resume({
              headers,
              params: { roomId: request.roomId },
              payload: { roomIncarnation: request.roomIncarnation },
            })
          : api.match({ headers, payload: { requestId: request.requestId, build: request.build } }),
      resuming ? request.roomId : undefined,
    );
    if (
      ticket.region !== selected ||
      !/^[a-z][a-z0-9-]*:[A-Za-z0-9_-]+$/.test(ticket.roomId) ||
      !ticket.roomId.startsWith(selected + ":") ||
      !region.allowedRoomOrigins.some(
        (origin) => ticket.wsUrl === origin + roomPath(manifest.wsPrefix, ticket.roomId),
      )
    )
      return yield* new Denied({ reason: "region" });
    if (
      (resuming &&
        (request.roomId !== ticket.roomId || request.roomIncarnation !== ticket.roomIncarnation)) ||
      (active &&
        (ticket.roomId !== active.roomId ||
          ticket.roomIncarnation !== active.roomIncarnation ||
          ticket.fenceEpoch !== active.fenceEpoch ||
          ("ownerGen" in active && ticket.ownerGen !== active.ownerGen) ||
          ("ownerServerId" in active && ticket.ownerServerId !== active.ownerServerId) ||
          ("matchId" in active && ticket.matchId !== active.matchId)))
    )
      return yield* new Denied({ reason: "version" });
    if (!/^[A-Za-z0-9._-]+$/.test(ticket.ticket)) return yield* new Denied({ reason: "version" });
    const socket = yield* platform
      .connectSocket(ticket.wsUrl, {
        protocols: ["ticket." + ticket.ticket, ticket.acceptedProtocol],
      })
      .pipe(Effect.mapError(() => new Connection({ stage: "upgrade" })));
    yield* Effect.callback<void, Connection | Denied>((resume) => {
      const off = socket.onEvent((event) => {
        if (event.type === "message") return;
        off();
        if (event.type === "open")
          resume(
            event.protocol === ticket.acceptedProtocol
              ? Effect.void
              : Effect.fail(new Denied({ reason: "version" })),
          );
        if (event.type === "close") resume(Effect.fail(new Connection({ stage: "upgrade" })));
      });
      return Effect.sync(off);
    }).pipe(Effect.onError(() => Effect.sync(() => socket.close())));
    const transport = yield* Effect.acquireRelease(
      Effect.sync(() => createPlatformSocketNetTransport(socket)),
      (t) => Effect.sync(() => t.close()),
    );
    return { ticket, transport };
  });
  return {
    region,
    login,
    open,
    result: (matchId) => authorized((headers) => api.result({ headers, params: { matchId } })),
    discover: () =>
      api.discover().pipe(
        Effect.mapError((e) => failure(e)),
        Effect.flatMap((status) =>
          status.region !== selected || (status.state === "ready" && status.route !== selected)
            ? Effect.fail(new Denied({ reason: "region" }))
            : Effect.succeed(status),
        ),
      ),
  };
});

/** Construct once per player and intent. Join concurrent triggers, retaining only the successful scope. */
export const roomRecovery = Effect.fn("Rooms.recovery")(function* (
  attempt: () => Effect.Effect<AdmittedRoom, RoomFailure, Scope.Scope | Platform>,
  deadlineMs: number | (() => Effect.Effect<number>),
) {
  const parent = yield* Effect.scope;
  let active: Scope.Closeable | undefined;
  const run = Effect.gen(function* () {
    const deadline = typeof deadlineMs === "number" ? deadlineMs : yield* deadlineMs();
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    const expired = () => new Denied({ reason: "expired" });
    if (remaining <= 0) return yield* expired();
    const candidate = Effect.gen(function* () {
      const scope = yield* Scope.fork(parent);
      return yield* Effect.suspend(attempt).pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => {
          if (Exit.isFailure(exit)) return Scope.close(scope, exit);
          const prior = active;
          active = scope;
          return prior ? Scope.close(prior, Exit.void) : Effect.void;
        }),
      );
    });
    const schedule = Schedule.exponential(250).pipe(
      Schedule.setInputType<RoomFailure>(),
      Schedule.modifyDelay(({ duration }) =>
        Effect.succeed(Duration.min(duration, Duration.millis(2000))),
      ),
      Schedule.jittered,
      Schedule.modifyDelay(({ input, duration, output }) =>
        Effect.succeed(
          Duration.millis(
            Math.max(
              input._tag === "Unavailable" ? input.retryAfterMs : 0,
              Duration.toMillis(output) <= 2000
                ? Duration.toMillis(output)
                : Duration.toMillis(duration),
            ),
          ),
        ),
      ),
    );
    return yield* candidate.pipe(
      Effect.retry({
        schedule,
        while: (e) =>
          e._tag === "Unavailable" ||
          (e._tag === "Connection" && !e.field && e.status === undefined),
      }),
      Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail(expired()) }),
    );
  });
  const scopedRun = Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(Effect.forkIn(run, parent), (worker) =>
      restore(Fiber.join(worker)).pipe(Effect.onInterrupt(() => Fiber.interrupt(worker))),
    ),
  );
  return yield* Effect.cachedWithTTL(scopedRun, 0);
});
