import { Clock, Context, Deferred, Effect, Exit, Layer } from "effect";
import { Headers } from "effect/http";
import { type Rpc, type RpcGroup, RpcMiddleware, RpcSchema } from "effect/rpc";

export const DEFAULT_ACCESS_REFRESH_LEEWAY_MS = 30_000;

interface AttemptTokenBox {
  token: string | undefined;
}

const AttemptTokenCapture = Context.Reference<AttemptTokenBox | undefined>(
  "@takten/api-client/rpc/AttemptTokenCapture",
  { defaultValue: () => undefined },
);

export interface SessionTokenPair {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAtMs: number;
}

export interface SplitTokenAuthController<E = never> {
  /** Reads the current in-memory/persisted token pair (or `undefined` when signed out). */
  readonly getTokens: Effect.Effect<SessionTokenPair | undefined>;
  /** Exchanges `refreshToken` for a new `SessionTokenPair` on the dedicated `RefreshSession` endpoint. */
  readonly refreshSession: (refreshToken: string) => Effect.Effect<SessionTokenPair, E>;
  /** Persists the newly minted `SessionTokenPair`. */
  readonly setTokens: (tokens: SessionTokenPair) => Effect.Effect<void>;
  /** Clears stored tokens on terminal revocation/logout. */
  readonly clearTokens?: Effect.Effect<void>;
  /** Proactive refresh leeway before `accessExpiresAtMs` (default `30_000ms`). */
  readonly refreshLeewayMs?: number;
}

export interface SingleFlightTokenManager<E = never> {
  readonly getValidAccessToken: (
    forceRefreshFromToken?: string,
  ) => Effect.Effect<string | undefined, E>;
  readonly getLastIssuedAccessToken: () => string | undefined;
}

/**
 * Builds an in-process single-flight coordinator for `RefreshSession` so concurrent RPCs
 * observing an expiring or expired `accessToken` coalesce onto a single refresh request.
 * Never exposes `refreshToken` to business RPC headers.
 */
export function createSingleFlightTokenManager<E = never>(
  controller: SplitTokenAuthController<E>,
): SingleFlightTokenManager<E> {
  const leewayMs = controller.refreshLeewayMs ?? DEFAULT_ACCESS_REFRESH_LEEWAY_MS;
  let inFlight: Deferred.Deferred<SessionTokenPair, E> | undefined;
  let lastAccessToken: string | undefined;

  const runSingleFlightRefresh = (
    staleAccessToken: string | undefined,
  ): Effect.Effect<SessionTokenPair | undefined, E> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (inFlight !== undefined) {
          return yield* restore(Deferred.await(inFlight));
        }

        const current = yield* controller.getTokens;
        if (current === undefined) {
          return undefined;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        // If another fiber already rotated past `staleAccessToken` and the token is fresh, reuse it!
        if (
          staleAccessToken !== undefined &&
          current.accessToken !== staleAccessToken &&
          nowMs + leewayMs < current.accessExpiresAtMs
        ) {
          lastAccessToken = current.accessToken;
          return current;
        }

        const deferred = Deferred.makeUnsafe<SessionTokenPair, E>();
        inFlight = deferred;

        const exit = yield* Effect.exit(
          Effect.gen(function* () {
            const nextTokens = yield* controller.refreshSession(current.refreshToken);
            yield* controller.setTokens(nextTokens);
            lastAccessToken = nextTokens.accessToken;
            return nextTokens;
          }),
        );

        inFlight = undefined;
        Deferred.doneUnsafe(deferred, exit);

        if (Exit.isFailure(exit)) {
          if (isTerminalUnauthorizedError(Exit.findErrorOption(exit))) {
            if (controller.clearTokens !== undefined) {
              yield* Effect.ignore(controller.clearTokens);
            }
          }
          return yield* Exit.failCause(exit.cause);
        }

        return exit.value;
      }),
    );

  const recordAttemptToken = (token: string | undefined): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      const capture = yield* AttemptTokenCapture;
      if (capture !== undefined) {
        capture.token = token;
      }
      return token;
    });

  const getValidAccessToken = (
    forceRefreshFromToken?: string,
  ): Effect.Effect<string | undefined, E> =>
    Effect.gen(function* () {
      if (forceRefreshFromToken !== undefined) {
        const refreshed = yield* runSingleFlightRefresh(forceRefreshFromToken);
        return refreshed?.accessToken;
      }

      const current = yield* controller.getTokens;
      if (current === undefined) {
        return yield* recordAttemptToken(undefined);
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (nowMs + leewayMs >= current.accessExpiresAtMs) {
        const refreshed = yield* runSingleFlightRefresh(current.accessToken);
        return yield* recordAttemptToken(refreshed?.accessToken);
      }
      lastAccessToken = current.accessToken;
      return yield* recordAttemptToken(current.accessToken);
    });

  return {
    getValidAccessToken,
    getLastIssuedAccessToken: () => lastAccessToken,
  };
}

function isExpiredUnauthorizedError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { readonly _tag?: unknown })._tag === "Unauthorized" &&
    (err as { readonly reason?: unknown }).reason === "expired"
  );
}

function isTerminalUnauthorizedError(
  errOpt: { readonly _tag: "Some"; readonly value: unknown } | { readonly _tag: "None" },
): boolean {
  if (errOpt._tag === "None") return false;
  const err = errOpt.value;
  if (typeof err !== "object" || err === null) return false;
  if ((err as { readonly _tag?: unknown })._tag !== "Unauthorized") return false;
  const reason = (err as { readonly reason?: unknown }).reason;
  return reason === "revoked" || reason === "malformed";
}

/**
 * Creates an `RpcMiddleware.layerClient` that attaches `authorization: Bearer <accessToken>`
 * via `Headers.set` (never comma-joining duplicate headers and never sending `refreshToken`),
 * proactively refreshing expiring access tokens via `SingleFlightTokenManager`.
 */
export function layerSplitTokenAuthClientMiddleware<Id extends RpcMiddleware.AnyId, S>(
  tag: Parameters<typeof RpcMiddleware.layerClient<Id, S, never>>[0],
  manager: SingleFlightTokenManager<Id[typeof RpcMiddleware.TypeId]["clientError"]>,
): Layer.Layer<RpcMiddleware.ForClient<Id>> {
  return RpcMiddleware.layerClient(tag, ({ request, next }) =>
    Effect.gen(function* () {
      const token = yield* manager.getValidAccessToken();
      const capture = yield* AttemptTokenCapture;
      if (capture !== undefined) {
        capture.token = token;
      }
      const nextHeaders =
        token !== undefined && token.length > 0
          ? Headers.set(request.headers, "authorization", `Bearer ${token}`)
          : Headers.remove(request.headers, "authorization");
      return yield* next({
        ...request,
        headers: nextHeaders,
      });
    }),
  );
}

/**
 * Wraps a typed `RpcClient` so unary RPCs failing with server-side `Unauthorized({ reason: "expired" })`
 * (e.g., clock skew before client leeway) trigger single-flight token refresh and retry once.
 * Streaming RPCs and non-`expired` `Unauthorized` errors (`revoked`, `malformed`, `missing`) are never retried.
 */
export function wrapClientWithReactiveRefresh<
  Rpcs extends Rpc.Any,
  Client extends Record<string, (...args: ReadonlyArray<any>) => any>,
  ERefresh = never,
>(
  group: RpcGroup.RpcGroup<Rpcs>,
  client: Client,
  manager: SingleFlightTokenManager<ERefresh>,
): Client {
  const wrapped: Record<string, unknown> = {};
  for (const [tag, rpc] of group.requests.entries()) {
    const fn = client[tag];
    if (typeof fn !== "function") continue;
    const isStream = RpcSchema.isStreamSchema((rpc as unknown as Rpc.AnyWithProps).successSchema);
    if (isStream) {
      wrapped[tag] = fn;
      continue;
    }
    wrapped[tag] = (payload: unknown, options?: unknown) =>
      Effect.gen(function* () {
        const beforeToken = manager.getLastIssuedAccessToken();
        const capture: AttemptTokenBox = { token: undefined };
        const firstExit = yield* Effect.exit(
          Effect.provideService(fn(payload, options), AttemptTokenCapture, capture),
        );
        if (Exit.isSuccess(firstExit)) {
          return firstExit.value;
        }
        const errOpt = Exit.findErrorOption(firstExit);
        if (errOpt._tag === "None" || !isExpiredUnauthorizedError(errOpt.value)) {
          return yield* Exit.failCause(firstExit.cause);
        }
        // Single-flight refresh keyed on the exact access token actually attached to this attempt
        // (avoids cold-start clock-skew skip and concurrent double-refresh races), then retry once.
        const staleToken = capture.token ?? beforeToken ?? manager.getLastIssuedAccessToken();
        const refreshed = yield* manager.getValidAccessToken(staleToken ?? "__force_refresh__");
        if (refreshed === undefined) {
          return yield* Exit.failCause(firstExit.cause);
        }
        return yield* fn(payload, options);
      });
  }
  return wrapped as Client;
}
