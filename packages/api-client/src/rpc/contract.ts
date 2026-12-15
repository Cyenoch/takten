import { Context, Schema } from "effect";
import { RpcMiddleware } from "effect/rpc";

export const AuthFailureReasonSchema = Schema.Literals([
  "missing",
  "malformed",
  "expired",
  "revoked",
]);
export type AuthFailureReason = typeof AuthFailureReasonSchema.Type;

export const AuthProviderKindSchema = Schema.Literals(["wechat", "douyin", "guest"]);
export type AuthProviderKind = typeof AuthProviderKindSchema.Type;

/**
 * Canonical V2 RPC & HTTP authentication failure error (`401`).
 */
export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  {
    reason: AuthFailureReasonSchema,
  },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return `[server/auth] unauthorized (${this.reason})`;
  }
}

export interface AuthenticatedPrincipal {
  readonly sessionId: string;
  readonly playerId: string;
  readonly provider: AuthProviderKind;
  readonly sessionEpoch: bigint;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export class CurrentPlayer extends Context.Service<CurrentPlayer, AuthenticatedPrincipal>()(
  "@takten/server/auth/CurrentPlayer",
) {}

export const ResourceExhaustedDimensionSchema = Schema.Literals([
  "connections",
  "ip_connections",
  "unauthed_connections",
  "http_batch",
  "http_concurrency",
  "http_body_bytes",
  "client_inflight",
  "stream_global_quota",
  "stream_player_quota",
  "stream_client_quota",
  "unary_active",
  "unary_queue",
]);
export type ResourceExhaustedDimension = typeof ResourceExhaustedDimensionSchema.Type;

export class ResourceExhausted extends Schema.TaggedError<ResourceExhausted>()(
  "ResourceExhausted",
  {
    dimension: ResourceExhaustedDimensionSchema,
    retryAfterMs: Schema.Int,
  },
  { httpApiStatus: 429 },
) {
  override get message(): string {
    return `[server/rpc] resource exhausted (${this.dimension}, retryAfterMs=${this.retryAfterMs})`;
  }
}

/**
 * Outermost admission budget RPC middleware (`requiredForClient: false`).
 * Must be the last middleware chained on every RPC (`mws[mws.length - 1] === AdmissionRpc`)
 * so it wraps `AuthRpc` and the handler from the outside.
 */
export class AdmissionRpc extends RpcMiddleware.Service<AdmissionRpc>()(
  "@takten/server/rpc/AdmissionRpc",
  {
    error: ResourceExhausted,
    requiredForClient: false,
  },
) {}

/**
 * Session-validating RPC middleware (`requiredForClient: true`) providing `CurrentPlayer`.
 */
export class AuthRpc extends RpcMiddleware.Service<AuthRpc, { provides: CurrentPlayer }>()(
  "@takten/server/rpc/AuthRpc",
  {
    error: Unauthorized,
    requiredForClient: true,
  },
) {}
