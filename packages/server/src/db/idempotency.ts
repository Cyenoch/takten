import { Effect, Schema } from "effect";
import { SqlClient, SqlError } from "effect/sql";

import { randomUUID, sha256Hex } from "../crypto";
import { TaktenDbMeta, dbNowMsFragment, selectDbNowMs } from "./meta";
import { isUniqueViolation } from "./classifyError";
import { decodePgPositiveBigInt, decodePgPositiveSafeIntMs } from "./int8";
import type { MigrationDefinition } from "./migrator";

export type IdempotencyMode = "permanent_key" | "signed_envelope_ttl";

export class IdempotencyConfigError extends Schema.TaggedError<IdempotencyConfigError>()(
  "IdempotencyConfigError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/idempotency] invalid configuration: ${this.detail}`;
  }
}

export class IdempotencyPayloadMismatchError extends Schema.TaggedError<IdempotencyPayloadMismatchError>()(
  "IdempotencyPayloadMismatchError",
  {
    scope: Schema.String,
    key: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/idempotency] payload hash mismatch for key "${this.scope}:${this.key}"`;
  }
}

export class IdempotencyInFlightError extends Schema.TaggedError<IdempotencyInFlightError>()(
  "IdempotencyInFlightError",
  {
    scope: Schema.String,
    key: Schema.String,
    retryAfterMs: Schema.Int,
  },
) {
  override get message(): string {
    return `[server/db/idempotency] key "${this.scope}:${this.key}" is currently in flight`;
  }
}

export class IdempotencyKeyArchivedError extends Schema.TaggedError<IdempotencyKeyArchivedError>()(
  "IdempotencyKeyArchivedError",
  {
    scope: Schema.String,
    key: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/idempotency] permanent key "${this.scope}:${this.key}" has been archived and cannot be replayed`;
  }
}

export class SignedEnvelopeExpiredError extends Schema.TaggedError<SignedEnvelopeExpiredError>()(
  "SignedEnvelopeExpiredError",
  {
    scope: Schema.String,
    key: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/idempotency] signed envelope "${this.scope}:${this.key}" rejected: ${this.detail}`;
  }
}

export class IdempotencyLeaseLostError extends Schema.TaggedError<IdempotencyLeaseLostError>()(
  "IdempotencyLeaseLostError",
  {
    scope: Schema.String,
    key: Schema.String,
    leaseEpoch: Schema.BigInt,
  },
) {
  override get message(): string {
    return `[server/db/idempotency] pending lease epoch ${this.leaseEpoch} lost before completion for "${this.scope}:${this.key}"`;
  }
}

export const idempotencyMigration: MigrationDefinition = {
  version: 1,
  name: "takten_idempotency",
  dialect: "portable",
  sql: `
    CREATE TABLE takten_idempotency (
      scope TEXT NOT NULL,
      idem_key TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('permanent_key', 'signed_envelope_ttl')),
      state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'archived')),
      request_hash TEXT NOT NULL,
      lease_epoch BIGINT NOT NULL CHECK (lease_epoch >= 1),
      owner_id TEXT NOT NULL,
      pending_expires_at_ms BIGINT NOT NULL,
      retention_until_ms BIGINT,
      response_json TEXT,
      created_at_ms BIGINT NOT NULL,
      updated_at_ms BIGINT NOT NULL,
      PRIMARY KEY (scope, idem_key)
    );
    CREATE INDEX idx_takten_idempotency_retention
      ON takten_idempotency (mode, state, retention_until_ms);
  `,
};

export interface SignedEnvelopeTtlPolicy {
  readonly idempotencyTtlMs: number;
  readonly maxSignedEnvelopeAgeMs: number;
  readonly maxClockSkewMs: number;
}

export function assertSignedEnvelopeTtlPolicy(policy: SignedEnvelopeTtlPolicy): void {
  if (
    !Number.isSafeInteger(policy.idempotencyTtlMs) ||
    policy.idempotencyTtlMs <= 0 ||
    !Number.isSafeInteger(policy.maxSignedEnvelopeAgeMs) ||
    policy.maxSignedEnvelopeAgeMs <= 0 ||
    !Number.isSafeInteger(policy.maxClockSkewMs) ||
    policy.maxClockSkewMs < 0
  ) {
    throw new IdempotencyConfigError({
      detail: "Signed envelope TTL parameters must be positive safe integers (maxClockSkewMs >= 0)",
    });
  }
  const requiredMinTtl = 2 * policy.maxSignedEnvelopeAgeMs + policy.maxClockSkewMs;
  if (policy.idempotencyTtlMs < requiredMinTtl) {
    throw new IdempotencyConfigError({
      detail: `idempotencyTtlMs (${policy.idempotencyTtlMs}) must be >= 2 * maxSignedEnvelopeAgeMs + maxClockSkewMs (${requiredMinTtl}) to prevent replay after TTL expiry`,
    });
  }
}

export function hashIdempotencyPayload(
  scope: string,
  principal: string,
  payloadCanonical: string,
): string {
  return sha256Hex(
    `${scope.length}:${scope}\n${principal.length}:${principal}\n${payloadCanonical}`,
  );
}

export type ExecuteIdempotentInput<A, E, R> =
  | {
      readonly mode: "permanent_key";
      readonly scope: string;
      readonly key: string;
      readonly principal: string;
      readonly payloadCanonical: string;
      readonly ownerId: string;
      readonly pendingLeaseMs?: number;
      /** Optional archival horizon after which response_json may be compacted to state='archived' (never deleted!). */
      readonly archiveAfterMs?: number;
      readonly encodeResult: (value: A) => string;
      readonly decodeResult: (json: string) => A;
      readonly effect: Effect.Effect<A, E, R>;
    }
  | {
      readonly mode: "signed_envelope_ttl";
      readonly scope: string;
      readonly key: string;
      readonly principal: string;
      readonly payloadCanonical: string;
      readonly ownerId: string;
      readonly envelopeIssuedAtMs: number;
      readonly policy: SignedEnvelopeTtlPolicy;
      readonly pendingLeaseMs?: number;
      readonly encodeResult: (value: A) => string;
      readonly decodeResult: (json: string) => A;
      readonly effect: Effect.Effect<A, E, R>;
    };

export interface IdempotentExecutionResult<A> {
  readonly value: A;
  readonly replayed: boolean;
  readonly leaseEpoch: bigint;
}

interface IdempotencyRow {
  readonly mode: IdempotencyMode;
  readonly state: "pending" | "completed" | "archived";
  readonly request_hash: string;
  readonly owner_id: string;
  readonly lease_epoch: unknown;
  readonly pending_expires_at_ms: unknown;
  readonly retention_until_ms: unknown;
  readonly response_json: string | null;
}

type ClaimOutcome<A> =
  | { readonly _tag: "replayed"; readonly value: A; readonly leaseEpoch: bigint }
  | { readonly _tag: "claimed"; readonly leaseEpoch: bigint };

export type IdempotencyError =
  | IdempotencyConfigError
  | IdempotencyPayloadMismatchError
  | IdempotencyInFlightError
  | IdempotencyKeyArchivedError
  | SignedEnvelopeExpiredError
  | IdempotencyLeaseLostError
  | SqlError.SqlError;

/**
 * Executes `input.effect` with anti-replay idempotency protection.
 * - `permanent_key`: never purged back to empty; archived keys reject replay with `IdempotencyKeyArchivedError`.
 * - `signed_envelope_ttl`: enforces `idempotencyTtlMs >= 2 * maxSignedEnvelopeAgeMs + maxClockSkewMs` and envelope age window before claim.
 */
export const executeIdempotent = <A, E, R>(
  input: ExecuteIdempotentInput<A, E, R>,
): Effect.Effect<
  IdempotentExecutionResult<A>,
  E | IdempotencyError,
  R | SqlClient.SqlClient | TaktenDbMeta
> =>
  Effect.gen(function* () {
    if (input.mode === "signed_envelope_ttl") {
      yield* Effect.try({
        try: () => assertSignedEnvelopeTtlPolicy(input.policy),
        catch: (err) =>
          err instanceof IdempotencyConfigError
            ? err
            : new IdempotencyConfigError({ detail: String(err) }),
      });
    }

    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const meta = yield* TaktenDbMeta;
    // Epochs restart at 1 after TTL cleanup, even on the same worker.
    const executionId = `${input.ownerId}:${randomUUID()}`;
    const pendingLeaseMs = input.pendingLeaseMs ?? 30_000;
    const requestHash = hashIdempotencyPayload(
      input.scope,
      input.principal,
      input.payloadCanonical,
    );

    const claimOutcome: ClaimOutcome<A> = yield* sql.withTransaction(
      Effect.gen(function* () {
        const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");
        const existingRows = yield* sql<IdempotencyRow>`
          SELECT mode, state, request_hash, owner_id, lease_epoch, pending_expires_at_ms, retention_until_ms, response_json
          FROM takten_idempotency
          WHERE scope = ${input.scope} AND idem_key = ${input.key}${lockClause}
        `;
        const nowMs = yield* selectDbNowMs(sql, meta);

        if (input.mode === "signed_envelope_ttl") {
          const maxDrift = input.policy.maxSignedEnvelopeAgeMs + input.policy.maxClockSkewMs;
          if (
            !Number.isSafeInteger(input.envelopeIssuedAtMs) ||
            nowMs - input.envelopeIssuedAtMs > maxDrift ||
            input.envelopeIssuedAtMs - nowMs > input.policy.maxClockSkewMs
          ) {
            return yield* new SignedEnvelopeExpiredError({
              scope: input.scope,
              key: input.key,
              detail: `Envelope timestamp ${input.envelopeIssuedAtMs} outside allowed window around db_now_ms=${nowMs}`,
            });
          }
        }

        const existing = existingRows[0];
        if (existing !== undefined) {
          const existingEpoch = decodePgPositiveBigInt(existing.lease_epoch, "lease_epoch");
          const retentionUntil =
            existing.retention_until_ms !== null && existing.retention_until_ms !== undefined
              ? decodePgPositiveSafeIntMs(existing.retention_until_ms, "retention_until_ms")
              : null;

          // If signed_envelope_ttl row has already expired past retention_until_ms, reclaim it cleanly
          if (
            existing.mode === "signed_envelope_ttl" &&
            input.mode === "signed_envelope_ttl" &&
            retentionUntil !== null &&
            nowMs >= retentionUntil
          ) {
            const nextEpoch = existingEpoch + 1n;
            const nextRetention = nowMs + input.policy.idempotencyTtlMs;
            const reclaimed = yield* sql<{ readonly lease_epoch: unknown }>`
              UPDATE takten_idempotency
              SET state = 'pending',
                  request_hash = ${requestHash},
                  lease_epoch = ${nextEpoch},
                  owner_id = ${executionId},
                  pending_expires_at_ms = ${nowMs + pendingLeaseMs},
                  retention_until_ms = ${nextRetention},
                  response_json = NULL,
                  updated_at_ms = ${nowMs}
              WHERE scope = ${input.scope}
                AND idem_key = ${input.key}
                AND lease_epoch = ${existingEpoch}
                AND owner_id = ${existing.owner_id}
                AND mode = 'signed_envelope_ttl' AND retention_until_ms <= ${nowMs}
              RETURNING lease_epoch
            `;
            if (reclaimed.length === 0) {
              return yield* new IdempotencyInFlightError({
                scope: input.scope,
                key: input.key,
                retryAfterMs: 50,
              });
            }
            return { _tag: "claimed", leaseEpoch: nextEpoch } as const;
          }

          if (existing.mode !== input.mode || existing.request_hash !== requestHash) {
            return yield* new IdempotencyPayloadMismatchError({
              scope: input.scope,
              key: input.key,
            });
          }

          if (
            existing.state === "archived" ||
            (existing.mode === "permanent_key" &&
              retentionUntil !== null &&
              nowMs >= retentionUntil)
          ) {
            return yield* new IdempotencyKeyArchivedError({
              scope: input.scope,
              key: input.key,
            });
          }

          if (existing.state === "completed") {
            if (existing.response_json === null) {
              return yield* new IdempotencyKeyArchivedError({
                scope: input.scope,
                key: input.key,
              });
            }
            return {
              _tag: "replayed",
              value: input.decodeResult(existing.response_json),
              leaseEpoch: existingEpoch,
            } as const;
          }

          // state === 'pending'
          const pendingExpiresAt = decodePgPositiveSafeIntMs(
            existing.pending_expires_at_ms,
            "pending_expires_at_ms",
          );
          if (nowMs < pendingExpiresAt) {
            return yield* new IdempotencyInFlightError({
              scope: input.scope,
              key: input.key,
              retryAfterMs: Math.max(1, pendingExpiresAt - nowMs),
            });
          }

          // Expired pending lease -> steal with atomic CAS + RETURNING verification so concurrent isolates cannot double-steal
          const nextEpoch = existingEpoch + 1n;
          const stolen = yield* sql<{ readonly lease_epoch: unknown }>`
            UPDATE takten_idempotency
            SET lease_epoch = ${nextEpoch},
                owner_id = ${executionId},
                pending_expires_at_ms = ${nowMs + pendingLeaseMs},
                updated_at_ms = ${nowMs}
            WHERE scope = ${input.scope}
              AND idem_key = ${input.key}
              AND state = 'pending'
              AND lease_epoch = ${existingEpoch}
              AND owner_id = ${existing.owner_id}
            RETURNING lease_epoch
          `;
          if (stolen.length === 0) {
            return yield* new IdempotencyInFlightError({
              scope: input.scope,
              key: input.key,
              retryAfterMs: 50,
            });
          }
          return { _tag: "claimed", leaseEpoch: nextEpoch } as const;
        }

        const retentionUntilMs =
          input.mode === "signed_envelope_ttl"
            ? nowMs + input.policy.idempotencyTtlMs
            : input.archiveAfterMs !== undefined
              ? nowMs + input.archiveAfterMs
              : null;

        yield* sql`
          INSERT INTO takten_idempotency (
            scope, idem_key, mode, state, request_hash, lease_epoch, owner_id,
            pending_expires_at_ms, retention_until_ms, response_json, created_at_ms, updated_at_ms
          ) VALUES (
            ${input.scope}, ${input.key}, ${input.mode}, 'pending', ${requestHash}, 1,
            ${executionId}, ${nowMs + pendingLeaseMs}, ${retentionUntilMs}, NULL, ${nowMs}, ${nowMs}
          )
        `.pipe(
          Effect.catchIf(isUniqueViolation, () =>
            Effect.fail(
              new IdempotencyInFlightError({
                scope: input.scope,
                key: input.key,
                retryAfterMs: 50,
              }),
            ),
          ),
        );

        return { _tag: "claimed", leaseEpoch: 1n } as const;
      }),
    );

    if (claimOutcome._tag === "replayed") {
      return {
        value: claimOutcome.value,
        replayed: true,
        leaseEpoch: claimOutcome.leaseEpoch,
      };
    }

    const value = yield* input.effect;
    const encoded = input.encodeResult(value);

    const now = dbNowMsFragment(sql, meta);
    const updated = yield* sql`
      UPDATE takten_idempotency
      SET state = 'completed', owner_id = ${input.ownerId},
          response_json = ${encoded}, updated_at_ms = ${now}
      WHERE scope = ${input.scope} AND idem_key = ${input.key}
        AND state = 'pending' AND lease_epoch = ${claimOutcome.leaseEpoch}
        AND owner_id = ${executionId} AND pending_expires_at_ms > ${now}
        AND (mode = 'permanent_key' OR retention_until_ms > ${now})
      RETURNING lease_epoch
    `;
    if (!updated.length) {
      return yield* new IdempotencyLeaseLostError({
        scope: input.scope,
        key: input.key,
        leaseEpoch: claimOutcome.leaseEpoch,
      });
    }

    return {
      value,
      replayed: false,
      leaseEpoch: claimOutcome.leaseEpoch,
    };
  });

/**
 * Compacts aged `permanent_key` rows to `state = 'archived'` (`response_json = NULL`) while
 * preserving the primary-key tombstone forever, and deletes only expired `signed_envelope_ttl` rows.
 */
export const sweepIdempotencyRecords = Effect.fn("TaktenDb.sweepIdempotencyRecords")(function* (
  limit = 256,
): Effect.fn.Return<
  { readonly archivedPermanent: number; readonly purgedSignedTtl: number },
  SqlError.SqlError,
  SqlClient.SqlClient | TaktenDbMeta
> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const meta = yield* TaktenDbMeta;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const nowMs = yield* selectDbNowMs(sql, meta);

      const archivedRows = yield* sql<{ readonly idem_key: string }>`
        UPDATE takten_idempotency
        SET state = 'archived',
            response_json = NULL,
            updated_at_ms = ${nowMs}
        WHERE (scope, idem_key) IN (
          SELECT scope, idem_key
          FROM takten_idempotency
          WHERE mode = 'permanent_key'
            AND state = 'completed'
            AND retention_until_ms IS NOT NULL
            AND retention_until_ms <= ${nowMs}
          LIMIT ${limit}
        )
        RETURNING idem_key
      `;

      const deletedRows = yield* sql<{ readonly idem_key: string }>`
        DELETE FROM takten_idempotency
        WHERE mode = 'signed_envelope_ttl' AND retention_until_ms <= ${nowMs}
          AND (scope, idem_key) IN (
          SELECT scope, idem_key
          FROM takten_idempotency
          WHERE mode = 'signed_envelope_ttl'
            AND retention_until_ms IS NOT NULL
            AND retention_until_ms <= ${nowMs}
          LIMIT ${limit}
        )
        RETURNING idem_key
      `;

      return {
        archivedPermanent: archivedRows.length,
        purgedSignedTtl: deletedRows.length,
      };
    }),
  );
});
