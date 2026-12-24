import { Clock, Context, Effect, Exit } from "effect";
import { SqlClient, SqlError } from "effect/sql";

import { constantTimeEqualStrings, randomBytes, sha256HexWebCrypto, toBase64Url } from "../crypto";
import { TaktenDbMeta, selectDbNowMs } from "../db/meta";
import { decodePgPositiveBigInt, decodePgPositiveSafeIntMs } from "../db/int8";
import type { MigrationDefinition } from "../db/migrator";
import { assertPositivePgBigInt } from "../u64Codec";
import type { AccessTokenAuthority } from "./accessToken";
import { type AuthProviderKind, type AuthenticatedPrincipal, Unauthorized } from "./errors";

export const authSessionsMigration: MigrationDefinition = {
  version: 1,
  name: "takten_auth_sessions",
  dialect: "portable",
  sql: `
    CREATE TABLE auth_sessions (
      session_id TEXT PRIMARY KEY,
      player_id TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('wechat', 'douyin', 'guest')),
      provider_subject TEXT NOT NULL,
      session_epoch BIGINT NOT NULL CHECK (session_epoch >= 1),
      current_refresh_hash TEXT NOT NULL UNIQUE,
      refresh_expires_at_ms BIGINT NOT NULL,
      revoked_at_ms BIGINT,
      revoke_reason TEXT,
      created_at_ms BIGINT NOT NULL,
      updated_at_ms BIGINT NOT NULL
    );

    CREATE INDEX idx_auth_sessions_player
      ON auth_sessions (player_id, revoked_at_ms);

    CREATE TABLE auth_rotated_refresh_tokens (
      refresh_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
      rotated_from_epoch BIGINT NOT NULL CHECK (rotated_from_epoch >= 1),
      grace_until_ms BIGINT NOT NULL,
      rotated_at_ms BIGINT NOT NULL
    );

    CREATE INDEX idx_auth_rotated_refresh_session
      ON auth_rotated_refresh_tokens (session_id, grace_until_ms);
  `,
};

export interface IssuedSessionBundle {
  readonly sessionId: string;
  readonly playerId: string;
  readonly provider: AuthProviderKind;
  readonly sessionEpoch: bigint;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAtMs: number;
  readonly refreshExpiresAtMs: number;
}

export interface SessionLifecycleHooks {
  readonly onSessionRevoked?: (event: {
    readonly sessionId: string;
    readonly playerId: string;
    readonly reason: string;
  }) => void;
  readonly onSessionRefreshed?: (event: {
    readonly sessionId: string;
    readonly playerId: string;
    readonly nextEpoch: bigint;
    readonly accessExpiresAtMs: number;
  }) => void;
}

export interface DbSessionAuthorityOptions {
  /** Isolate refresh and access sessions even when regional services share storage. */
  readonly region?: string;
  readonly accessTokenAuthority: AccessTokenAuthority;
  readonly accessTokenTtlMs?: number;
  readonly refreshTokenTtlMs?: number;
  readonly rotationGraceMs?: number;
  readonly hooks?: SessionLifecycleHooks;
}

export interface SessionAuthorityService {
  readonly issueSession: (input: {
    readonly playerId: string;
    readonly provider: AuthProviderKind;
    readonly providerSubject: string;
  }) => Effect.Effect<IssuedSessionBundle, SqlError.SqlError>;
  readonly refreshSession: (
    rawRefreshToken: string,
  ) => Effect.Effect<IssuedSessionBundle, Unauthorized | SqlError.SqlError>;
  readonly validateBearerToken: (
    rawBearerToken: string | undefined,
  ) => Effect.Effect<AuthenticatedPrincipal, Unauthorized | SqlError.SqlError>;
  readonly revokeSession: (
    sessionId: string,
    reason: string,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
}

export class SessionAuthority extends Context.Service<SessionAuthority, SessionAuthorityService>()(
  "@takten/server/auth/SessionAuthority",
) {}

const sha256HexEffect = (input: string): Effect.Effect<string> =>
  Effect.promise(() => sha256HexWebCrypto(input));

function generateRefreshToken(sessionId: string): string {
  const secretPart = toBase64Url(randomBytes(32));
  return `${sessionId}.${secretPart}`;
}

function parseRefreshToken(
  raw: string,
): { readonly sessionId: string; readonly secretPart: string } | undefined {
  if (typeof raw !== "string" || raw.length < 20 || raw.length > 512) {
    return undefined;
  }
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot !== raw.lastIndexOf(".")) {
    return undefined;
  }
  const sessionId = raw.slice(0, dot);
  const secretPart = raw.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(sessionId) || !/^[A-Za-z0-9_-]{16,256}$/.test(secretPart)) {
    return undefined;
  }
  return { sessionId, secretPart };
}

function isSqlConstraintConflict(err: unknown): boolean {
  if (!(err instanceof SqlError.SqlError)) return false;
  return err.reason._tag === "UniqueViolation" || err.reason._tag === "ConstraintError";
}

interface AuthSessionRow {
  readonly session_id: string;
  readonly player_id: string;
  readonly provider: AuthProviderKind;
  readonly session_epoch: unknown;
  readonly current_refresh_hash: string;
  readonly refresh_expires_at_ms: unknown;
  readonly revoked_at_ms: unknown;
}

/**
 * DB-authoritative session authority implementing:
 * - Two-statement post-lock `db_now_ms()` sampling on `RefreshSession`;
 * - Prove-possession before revocation (forged unknown refresh tokens return `Unauthorized("malformed")` WITHOUT revoking active players);
 * - Supersede-on-Retry within `rotationGraceMs` vs immediate full-session revocation on post-grace historical token reuse;
 * - Dual clock sampling (`preNowMs` & `postNowMs` around DB validation) on `validateBearerToken`.
 */
export const makeDbSessionAuthority = (
  options: DbSessionAuthorityOptions,
): Effect.Effect<SessionAuthorityService, never, SqlClient.SqlClient | TaktenDbMeta> =>
  Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const meta = yield* TaktenDbMeta;
    const accessTtlMs = options.accessTokenTtlMs ?? 5 * 60 * 1_000;
    const refreshTtlMs = options.refreshTokenTtlMs ?? 30 * 24 * 60 * 60 * 1_000;
    const rotationGraceMs = options.rotationGraceMs ?? 10_000;

    const sessionPrefix = options.region === undefined ? "ses_" : "ses_" + options.region + "_";
    const ownsSession = (id: string) =>
      options.region === undefined ||
      (id.startsWith(sessionPrefix) && id.length === sessionPrefix.length + 22);
    const issueSession: SessionAuthorityService["issueSession"] = (input) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* selectDbNowMs(sql, meta);
          const sessionId = sessionPrefix + toBase64Url(randomBytes(16));
          const refreshToken = generateRefreshToken(sessionId);
          const refreshHash = yield* sha256HexEffect(refreshToken);
          const refreshExpiresAtMs = nowMs + refreshTtlMs;
          const initialEpoch = 1n;

          yield* sql`
            INSERT INTO auth_sessions (
              session_id, player_id, provider, provider_subject, session_epoch,
              current_refresh_hash, refresh_expires_at_ms, revoked_at_ms, revoke_reason,
              created_at_ms, updated_at_ms
            ) VALUES (
              ${sessionId}, ${input.playerId}, ${input.provider}, ${input.providerSubject}, ${initialEpoch},
              ${refreshHash}, ${refreshExpiresAtMs}, NULL, NULL,
              ${nowMs}, ${nowMs}
            )
          `;

          const signed = options.accessTokenAuthority.signAccessToken({
            sessionId,
            playerId: input.playerId,
            provider: input.provider,
            sessionEpoch: initialEpoch,
            issuedAtMs: nowMs,
            expiresAtMs: nowMs + accessTtlMs,
          });

          return {
            sessionId,
            playerId: input.playerId,
            provider: input.provider,
            sessionEpoch: initialEpoch,
            accessToken: signed.token,
            refreshToken,
            accessExpiresAtMs: signed.expiresAtMs,
            refreshExpiresAtMs,
          };
        }),
      );

    const refreshSession: SessionAuthorityService["refreshSession"] = (rawRefreshToken) =>
      Effect.gen(function* () {
        const parsed = parseRefreshToken(rawRefreshToken);
        if (parsed === undefined || !ownsSession(parsed.sessionId)) {
          return yield* new Unauthorized({ reason: "malformed" });
        }
        const presentedHash = yield* sha256HexEffect(rawRefreshToken);

        type TxDecision =
          | { readonly _tag: "issued"; readonly bundle: IssuedSessionBundle }
          | {
              readonly _tag: "revoked_reuse";
              readonly sessionId: string;
              readonly playerId: string;
            }
          | {
              readonly _tag: "rejected";
              readonly reason: "malformed" | "expired" | "revoked";
            };

        const decision: TxDecision = yield* sql.withTransaction(
          Effect.gen(function* () {
            const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");
            // Statement 1: Lock row FIRST
            const rows = yield* sql<AuthSessionRow>`
              SELECT session_id, player_id, provider, session_epoch,
                     current_refresh_hash, refresh_expires_at_ms, revoked_at_ms
              FROM auth_sessions
              WHERE session_id = ${parsed.sessionId}${lockClause}
            `;
            const session = rows[0];
            if (session === undefined) {
              return { _tag: "rejected", reason: "malformed" } as const;
            }

            // Statement 2: Sample db_now_ms() AFTER row lock is held!
            const dbNowMs = yield* selectDbNowMs(sql, meta);

            if (session.revoked_at_ms !== null && session.revoked_at_ms !== undefined) {
              return { _tag: "rejected", reason: "revoked" } as const;
            }

            const refreshExpiresAtMs = decodePgPositiveSafeIntMs(
              session.refresh_expires_at_ms,
              "refresh_expires_at_ms",
            );
            if (dbNowMs >= refreshExpiresAtMs) {
              return { _tag: "rejected", reason: "expired" } as const;
            }

            const currentEpoch = decodePgPositiveBigInt(session.session_epoch, "session_epoch");

            // Branch A: Current active refresh token -> standard rotation (constant-time digest check)
            if (constantTimeEqualStrings(presentedHash, session.current_refresh_hash)) {
              const nextEpoch = assertPositivePgBigInt(currentEpoch + 1n, "session_epoch");
              const nextRefreshToken = generateRefreshToken(session.session_id);
              const nextRefreshHash = yield* sha256HexEffect(nextRefreshToken);
              const nextRefreshExpiresAtMs = dbNowMs + refreshTtlMs;

              if (!meta.supportsInteractiveTransactions) {
                // Execute session rotation atomically via D1 db.batch([...]); the NOT NULL subquery on
                // `nextRefreshHash` aborts and rolls back the entire batch if the session_epoch CAS lost a race.
                const batchExit = yield* Effect.exit(
                  sql.batch([
                    sql`
                      UPDATE auth_sessions
                      SET session_epoch = ${nextEpoch},
                          current_refresh_hash = ${nextRefreshHash},
                          refresh_expires_at_ms = ${nextRefreshExpiresAtMs},
                          updated_at_ms = ${dbNowMs}
                      WHERE session_id = ${session.session_id}
                        AND session_epoch = ${currentEpoch}
                        AND revoked_at_ms IS NULL
                    `,
                    sql`
                      INSERT INTO auth_rotated_refresh_tokens (
                        refresh_hash, session_id, rotated_from_epoch, grace_until_ms, rotated_at_ms
                      ) VALUES (
                        ${session.current_refresh_hash},
                        (SELECT session_id FROM auth_sessions
                         WHERE session_id = ${session.session_id}
                           AND session_epoch = ${nextEpoch}
                           AND current_refresh_hash = ${nextRefreshHash}
                           AND revoked_at_ms IS NULL),
                        ${currentEpoch},
                        ${dbNowMs + rotationGraceMs},
                        ${dbNowMs}
                      )
                    `,
                  ]),
                );
                if (Exit.isFailure(batchExit)) {
                  const errOpt = Exit.findErrorOption(batchExit);
                  if (errOpt._tag === "Some" && isSqlConstraintConflict(errOpt.value)) {
                    return { _tag: "rejected", reason: "revoked" } as const;
                  }
                  return yield* Exit.failCause(batchExit.cause);
                }
              } else {
                const updated = yield* sql<{ readonly session_epoch: unknown }>`
                  UPDATE auth_sessions
                  SET session_epoch = ${nextEpoch},
                      current_refresh_hash = ${nextRefreshHash},
                      refresh_expires_at_ms = ${nextRefreshExpiresAtMs},
                      updated_at_ms = ${dbNowMs}
                  WHERE session_id = ${session.session_id}
                    AND session_epoch = ${currentEpoch}
                    AND revoked_at_ms IS NULL
                  RETURNING session_epoch
                `;
                if (updated.length === 0) {
                  return { _tag: "rejected", reason: "revoked" } as const;
                }

                yield* sql`
                  INSERT INTO auth_rotated_refresh_tokens (
                    refresh_hash, session_id, rotated_from_epoch, grace_until_ms, rotated_at_ms
                  ) VALUES (
                    ${session.current_refresh_hash}, ${session.session_id}, ${currentEpoch},
                    ${dbNowMs + rotationGraceMs}, ${dbNowMs}
                  )
                `;
              }

              const signed = options.accessTokenAuthority.signAccessToken({
                sessionId: session.session_id,
                playerId: session.player_id,
                provider: session.provider,
                sessionEpoch: nextEpoch,
                issuedAtMs: dbNowMs,
                expiresAtMs: dbNowMs + accessTtlMs,
              });

              return {
                _tag: "issued",
                bundle: {
                  sessionId: session.session_id,
                  playerId: session.player_id,
                  provider: session.provider,
                  sessionEpoch: nextEpoch,
                  accessToken: signed.token,
                  refreshToken: nextRefreshToken,
                  accessExpiresAtMs: signed.expiresAtMs,
                  refreshExpiresAtMs: nextRefreshExpiresAtMs,
                },
              } as const;
            }

            // Look up historical rotated refresh tokens for this session
            const rotatedRows = yield* sql<{
              readonly rotated_from_epoch: unknown;
              readonly grace_until_ms: unknown;
            }>`
              SELECT rotated_from_epoch, grace_until_ms
              FROM auth_rotated_refresh_tokens
              WHERE refresh_hash = ${presentedHash}
                AND session_id = ${session.session_id}
            `;
            const rotated = rotatedRows[0];

            // Branch B: Unknown / forged refresh token -> NEVER revoke active player!
            if (rotated === undefined) {
              return { _tag: "rejected", reason: "malformed" } as const;
            }

            const rotatedFromEpoch = decodePgPositiveBigInt(
              rotated.rotated_from_epoch,
              "rotated_from_epoch",
            );
            const graceUntilMs = decodePgPositiveSafeIntMs(
              rotated.grace_until_ms,
              "grace_until_ms",
            );

            // Branch C: Supersede-on-Retry within narrow grace window for the immediately preceding epoch
            if (dbNowMs <= graceUntilMs && rotatedFromEpoch + 1n === currentEpoch) {
              const nextEpoch = assertPositivePgBigInt(currentEpoch + 1n, "session_epoch");
              const nextRefreshToken = generateRefreshToken(session.session_id);
              const nextRefreshHash = yield* sha256HexEffect(nextRefreshToken);
              const nextRefreshExpiresAtMs = dbNowMs + refreshTtlMs;

              if (!meta.supportsInteractiveTransactions) {
                const batchExit = yield* Effect.exit(
                  sql.batch([
                    sql`
                      UPDATE auth_sessions
                      SET session_epoch = ${nextEpoch},
                          current_refresh_hash = ${nextRefreshHash},
                          refresh_expires_at_ms = ${nextRefreshExpiresAtMs},
                          updated_at_ms = ${dbNowMs}
                      WHERE session_id = ${session.session_id}
                        AND session_epoch = ${currentEpoch}
                        AND revoked_at_ms IS NULL
                    `,
                    sql`
                      INSERT INTO auth_rotated_refresh_tokens (
                        refresh_hash, session_id, rotated_from_epoch, grace_until_ms, rotated_at_ms
                      ) VALUES (
                        ${session.current_refresh_hash},
                        (SELECT session_id FROM auth_sessions
                         WHERE session_id = ${session.session_id}
                           AND session_epoch = ${nextEpoch}
                           AND current_refresh_hash = ${nextRefreshHash}
                           AND revoked_at_ms IS NULL),
                        ${currentEpoch},
                        ${dbNowMs - 1},
                        ${dbNowMs}
                      )
                    `,
                    // Expire the grace token immediately so a 2nd replay triggers revocation
                    sql`
                      UPDATE auth_rotated_refresh_tokens
                      SET grace_until_ms = ${dbNowMs - 1}
                      WHERE refresh_hash = ${presentedHash}
                    `,
                  ]),
                );
                if (Exit.isFailure(batchExit)) {
                  const errOpt = Exit.findErrorOption(batchExit);
                  if (errOpt._tag === "Some" && isSqlConstraintConflict(errOpt.value)) {
                    return { _tag: "rejected", reason: "revoked" } as const;
                  }
                  return yield* Exit.failCause(batchExit.cause);
                }
              } else {
                const updated = yield* sql<{ readonly session_epoch: unknown }>`
                  UPDATE auth_sessions
                  SET session_epoch = ${nextEpoch},
                      current_refresh_hash = ${nextRefreshHash},
                      refresh_expires_at_ms = ${nextRefreshExpiresAtMs},
                      updated_at_ms = ${dbNowMs}
                  WHERE session_id = ${session.session_id}
                    AND session_epoch = ${currentEpoch}
                    AND revoked_at_ms IS NULL
                  RETURNING session_epoch
                `;
                if (updated.length === 0) {
                  return { _tag: "rejected", reason: "revoked" } as const;
                }

                // Expire the grace token immediately so a 2nd replay triggers revocation
                yield* sql`
                  UPDATE auth_rotated_refresh_tokens
                  SET grace_until_ms = ${dbNowMs - 1}
                  WHERE refresh_hash = ${presentedHash}
                `;

                yield* sql`
                  INSERT INTO auth_rotated_refresh_tokens (
                    refresh_hash, session_id, rotated_from_epoch, grace_until_ms, rotated_at_ms
                  ) VALUES (
                    ${session.current_refresh_hash}, ${session.session_id}, ${currentEpoch},
                    ${dbNowMs - 1}, ${dbNowMs}
                  )
                `;
              }

              const signed = options.accessTokenAuthority.signAccessToken({
                sessionId: session.session_id,
                playerId: session.player_id,
                provider: session.provider,
                sessionEpoch: nextEpoch,
                issuedAtMs: dbNowMs,
                expiresAtMs: dbNowMs + accessTtlMs,
              });

              return {
                _tag: "issued",
                bundle: {
                  sessionId: session.session_id,
                  playerId: session.player_id,
                  provider: session.provider,
                  sessionEpoch: nextEpoch,
                  accessToken: signed.token,
                  refreshToken: nextRefreshToken,
                  accessExpiresAtMs: signed.expiresAtMs,
                  refreshExpiresAtMs: nextRefreshExpiresAtMs,
                },
              } as const;
            }

            // Branch D: Proven replay of an authentic historical refresh token outside grace -> commit revocation!
            yield* sql`
              UPDATE auth_sessions
              SET revoked_at_ms = ${dbNowMs},
                  revoke_reason = 'refresh_token_reuse',
                  updated_at_ms = ${dbNowMs}
              WHERE session_id = ${session.session_id}
            `;

            return {
              _tag: "revoked_reuse",
              sessionId: session.session_id,
              playerId: session.player_id,
            } as const;
          }),
        );

        if (decision._tag === "issued") {
          options.hooks?.onSessionRefreshed?.({
            sessionId: decision.bundle.sessionId,
            playerId: decision.bundle.playerId,
            nextEpoch: decision.bundle.sessionEpoch,
            accessExpiresAtMs: decision.bundle.accessExpiresAtMs,
          });
          return decision.bundle;
        }

        if (decision._tag === "revoked_reuse") {
          options.hooks?.onSessionRevoked?.({
            sessionId: decision.sessionId,
            playerId: decision.playerId,
            reason: "refresh_token_reuse",
          });
          return yield* new Unauthorized({ reason: "revoked" });
        }

        return yield* new Unauthorized({ reason: decision.reason });
      });

    const validateBearerToken: SessionAuthorityService["validateBearerToken"] = (rawBearerToken) =>
      Effect.gen(function* () {
        // Sample #1 BEFORE DB lookup
        const preNowMs = yield* Clock.currentTimeMillis;
        const verified = options.accessTokenAuthority.verifyAccessToken(rawBearerToken, preNowMs);
        if (!verified.ok) {
          return yield* new Unauthorized({ reason: verified.reason });
        }

        const { principal } = verified;
        if (!ownsSession(principal.sessionId))
          return yield* new Unauthorized({ reason: "malformed" });
        const rows = yield* sql<{
          readonly player_id: string;
          readonly session_epoch: unknown;
          readonly revoked_at_ms: unknown;
          readonly refresh_expires_at_ms: unknown;
        }>`
          SELECT player_id, session_epoch, revoked_at_ms, refresh_expires_at_ms
          FROM auth_sessions
          WHERE session_id = ${principal.sessionId}
        `;
        const row = rows[0];
        if (row === undefined || row.player_id !== principal.playerId) {
          return yield* new Unauthorized({ reason: "revoked" });
        }
        if (row.revoked_at_ms !== null && row.revoked_at_ms !== undefined) {
          return yield* new Unauthorized({ reason: "revoked" });
        }

        const dbEpoch = decodePgPositiveBigInt(row.session_epoch, "session_epoch");
        if (principal.sessionEpoch < dbEpoch) {
          return yield* new Unauthorized({ reason: "expired" });
        }
        if (principal.sessionEpoch > dbEpoch) {
          return yield* new Unauthorized({ reason: "malformed" });
        }

        // Sample #2 AFTER DB lookup so a slow SQL checkout cannot admit a token that expired mid-flight
        const postNowMs = yield* Clock.currentTimeMillis;
        const refreshExpiresAtMs = decodePgPositiveSafeIntMs(
          row.refresh_expires_at_ms,
          "refresh_expires_at_ms",
        );
        if (postNowMs >= principal.expiresAtMs || postNowMs >= refreshExpiresAtMs) {
          return yield* new Unauthorized({ reason: "expired" });
        }

        return principal;
      });

    const revokeSession: SessionAuthorityService["revokeSession"] = (sessionId, reason) =>
      Effect.gen(function* () {
        const committedRow = yield* sql.withTransaction(
          Effect.gen(function* () {
            const nowMs = yield* selectDbNowMs(sql, meta);
            const updated = yield* sql<{
              readonly session_id: string;
              readonly player_id: string;
            }>`
              UPDATE auth_sessions
              SET revoked_at_ms = COALESCE(revoked_at_ms, ${nowMs}),
                  revoke_reason = COALESCE(revoke_reason, ${reason}),
                  updated_at_ms = ${nowMs}
              WHERE session_id = ${sessionId}
              RETURNING session_id, player_id
            `;
            return updated[0];
          }),
        );

        if (committedRow !== undefined) {
          options.hooks?.onSessionRevoked?.({
            sessionId: committedRow.session_id,
            playerId: committedRow.player_id,
            reason,
          });
          return true;
        }
        return false;
      });

    return {
      issueSession,
      refreshSession,
      validateBearerToken,
      revokeSession,
    };
  });
