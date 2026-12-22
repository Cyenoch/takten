import type { AdminSession, Player } from "@takten/api-client/admin";
import type { Effect } from "effect";
import type { HttpServerRequest } from "effect/http";

export interface AdminWallet {
  readonly accountId: (playerId: string) => string;
  readonly fundingAccountId: string;
  readonly currency: string;
  readonly maxAmount: bigint;
}

export interface AdminOptions<R = never> {
  /** Stable project, deployment and realm identity. */
  readonly target: string;
  /** Exact browser origin, including the port when non-default. */
  readonly origin: string;
  /**
   * Verify the host's operator session and load its current grants on each request.
   * `session.context` must be a non-empty printable ASCII token without whitespace (`^[!-~]+$`).
   */
  readonly resolveOperator: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<AdminSession | undefined, unknown, R>;
  /** Narrow target-wide grants when operators can access only some players. */
  readonly authorizePlayer?: (
    operator: AdminSession,
    permission: string,
    playerId: string,
  ) => Effect.Effect<boolean, unknown, R>;
  readonly getPlayer: (playerId: string) => Effect.Effect<Player | undefined, unknown, R>;
  /** Omit to expose session and player lookup without SQL dependencies. */
  readonly wallet?: AdminWallet;
}
