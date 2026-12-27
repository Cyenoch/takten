import {
  Closed,
  Denied,
  RoomApi,
  Unavailable,
  VersionConflict,
  type Login,
  type MatchResult,
  type RoomFailure,
} from "@takten/api-client/rooms";
import { Effect, Layer } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import {
  type AuthenticatedPrincipal,
  type DouyinAuthConfig,
  issueGuestSession,
  type IssuedSessionBundle,
  loginWithDouyinCode,
  loginWithWechatCode,
  SessionAuthority,
  type SessionAuthorityService,
  type WechatAuthConfig,
} from "./auth";
import type { MatchDirectoryApi } from "./matchDirectory";

export interface RoomApiOptions {
  readonly prefix: string;
  readonly directory: MatchDirectoryApi;
  readonly sessions: SessionAuthorityService;
  readonly auth: {
    readonly allowGuest: boolean;
    readonly wechat?: WechatAuthConfig | undefined;
    readonly douyin?: DouyinAuthConfig | undefined;
  };
  readonly result: (
    player: AuthenticatedPrincipal,
    matchId: string,
  ) => Effect.Effect<Extract<typeof MatchResult.Type, { state: "complete" }>, RoomFailure>;
  /** Games authorize completed pages against the authenticated player, even during settlement. */
  readonly resultPage?: (
    player: AuthenticatedPrincipal,
    matchId: string,
    page: string,
  ) => Effect.Effect<Extract<typeof MatchResult.Type, { state: "complete" }>, RoomFailure>;
}

function publicSession({
  accessToken,
  refreshToken,
  accessExpiresAtMs,
  refreshExpiresAtMs,
}: IssuedSessionBundle) {
  return { accessToken, refreshToken, accessExpiresAtMs, refreshExpiresAtMs };
}
export function roomApiLayer({
  prefix,
  directory,
  sessions,
  auth,
  result,
  resultPage,
}: RoomApiOptions) {
  const api = RoomApi.prefix(prefix as `/${string}`);
  const unavailable = () => new Unavailable({ retryAfterMs: 1000 });
  const denied = () => new Denied({ reason: "session" });
  const login = Effect.fn("Rooms.login")(function* (input: typeof Login.Type) {
    if (input.provider === "guest") return yield* issueGuestSession(auth);
    if (input.provider === "wechat" && auth.wechat)
      return yield* loginWithWechatCode(auth.wechat, input.code);
    if (input.provider === "douyin" && auth.douyin)
      return yield* loginWithDouyinCode(auth.douyin, input.code);
    return yield* denied();
  });
  const authenticate = (authorization?: string) =>
    sessions
      .validateBearerToken(authorization?.match(/^Bearer (\S+)$/i)?.[1])
      .pipe(Effect.catchTag("SqlError", () => Effect.fail(unavailable())));
  const admissionError = (error: RoomFailure) => {
    if (error._tag === "Connection") return unavailable();
    if (error._tag === "Denied" && error.reason === "version") return new VersionConflict({});
    return error;
  };
  const handlers = HttpApiBuilder.group(api, "rooms", (h) =>
    h
      .handle("discover", () => Effect.sync(directory.status))
      .handle("login", ({ payload }) =>
        login(payload).pipe(
          Effect.provideService(SessionAuthority, sessions),
          Effect.map(publicSession),
          Effect.mapError((e) =>
            e._tag === "SqlError" ||
            (e._tag === "AuthProviderError" && e.reason === "UPSTREAM_ERROR")
              ? unavailable()
              : denied(),
          ),
        ),
      )
      .handle("refresh", ({ payload }) =>
        sessions.refreshSession(payload.refreshToken).pipe(
          Effect.map(publicSession),
          Effect.catchTag("SqlError", () => Effect.fail(unavailable())),
        ),
      )
      .handle("match", ({ payload, headers }) =>
        Effect.flatMap(authenticate(headers.authorization), (player) =>
          directory
            .admit(player, { kind: "match", ...payload })
            .pipe(Effect.mapError(admissionError)),
        ),
      )
      .handle("resume", ({ payload, params, headers }) =>
        Effect.flatMap(authenticate(headers.authorization), (player) =>
          directory
            .admit(player, { kind: "resume", ...params, ...payload })
            .pipe(Effect.mapError(admissionError)),
        ),
      )
      .handle("resultPage", ({ params, headers, query }) =>
        Effect.gen(function* () {
          const player = yield* authenticate(headers.authorization);
          if (!resultPage) return yield* new Closed({ roomId: "" });
          return yield* resultPage(player, params.matchId, query.page).pipe(
            Effect.catchTag("Connection", () => Effect.fail(unavailable())),
          );
        }),
      )
      .handle("result", ({ params, headers }) =>
        Effect.gen(function* () {
          const player = yield* authenticate(headers.authorization);
          const expiresAtMs = directory.pendingUntil(player, params.matchId);
          if (expiresAtMs !== undefined) return { state: "pending" as const, expiresAtMs };
          return yield* result(player, params.matchId).pipe(
            Effect.catchTag("Connection", () => Effect.fail(unavailable())),
          );
        }),
      ),
  );
  return HttpApiBuilder.layer(api).pipe(Layer.provide(handlers));
}
