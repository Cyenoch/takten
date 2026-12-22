import { Effect, Schema } from "effect";
import { SqlClient, SqlError } from "effect/sql";

import { TaktenDbMeta, selectDbNowMs } from "./meta";
import { isUniqueViolation } from "./classifyError";
import {
  MAX_PG_BIGINT,
  MIN_PG_BIGINT,
  decodePgNonNegSafeIntMs,
  decodePgPositiveBigInt,
  decodePgPositiveSafeIntMs,
  decodePgSignedBigInt,
} from "./int8";
import type { MigrationDefinition } from "./migrator";

export class LedgerValidationError extends Schema.TaggedError<LedgerValidationError>()(
  "LedgerValidationError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/ledger] validation error: ${this.detail}`;
  }
}

export class LedgerUnbalancedError extends Schema.TaggedError<LedgerUnbalancedError>()(
  "LedgerUnbalancedError",
  {
    netSum: Schema.BigInt,
  },
) {
  override get message(): string {
    return `[server/db/ledger] transfer legs do not sum to 0n (netSum=${this.netSum}n)`;
  }
}

export class LedgerAccountNotFoundError extends Schema.TaggedError<LedgerAccountNotFoundError>()(
  "LedgerAccountNotFoundError",
  {
    accountId: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/ledger] account "${this.accountId}" not found`;
  }
}

export class LedgerCurrencyMismatchError extends Schema.TaggedError<LedgerCurrencyMismatchError>()(
  "LedgerCurrencyMismatchError",
  {
    accountId: Schema.String,
    expectedCurrency: Schema.String,
    actualCurrency: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/ledger] account "${this.accountId}" currency "${this.actualCurrency}" !== "${this.expectedCurrency}"`;
  }
}

export class LedgerInsufficientFundsError extends Schema.TaggedError<LedgerInsufficientFundsError>()(
  "LedgerInsufficientFundsError",
  {
    accountId: Schema.String,
    currentBalance: Schema.BigInt,
    delta: Schema.BigInt,
  },
) {
  override get message(): string {
    return `[server/db/ledger] insufficient funds on "${this.accountId}" (balance=${this.currentBalance}n, delta=${this.delta}n)`;
  }
}

export class LedgerOverflowError extends Schema.TaggedError<LedgerOverflowError>()(
  "LedgerOverflowError",
  {
    accountId: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/ledger] int8 overflow on "${this.accountId}": ${this.detail}`;
  }
}

export class LedgerIdempotencyConflictError extends Schema.TaggedError<LedgerIdempotencyConflictError>()(
  "LedgerIdempotencyConflictError",
  {
    idempotencyKey: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/ledger] idempotency conflict for "${this.idempotencyKey}": ${this.detail}`;
  }
}

export class MatchSettlementConflictError extends Schema.TaggedError<MatchSettlementConflictError>()(
  "MatchSettlementConflictError",
  {
    matchId: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/ledger] match settlement conflict for "${this.matchId}": ${this.detail}`;
  }
}

export type LedgerError =
  | LedgerValidationError
  | LedgerUnbalancedError
  | LedgerAccountNotFoundError
  | LedgerCurrencyMismatchError
  | LedgerInsufficientFundsError
  | LedgerOverflowError
  | LedgerIdempotencyConflictError
  | MatchSettlementConflictError
  | SqlError.SqlError;

const COMMON_LEDGER_TABLES_SQL = `
  CREATE TABLE ledger_accounts (
    account_id TEXT PRIMARY KEY,
    currency TEXT NOT NULL,
    balance BIGINT NOT NULL DEFAULT 0,
    allow_negative INTEGER NOT NULL DEFAULT 0 CHECK (allow_negative IN (0, 1)),
    version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    CHECK (allow_negative = 1 OR balance >= 0)
  );

  CREATE TABLE ledger_transactions (
    tx_id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    currency TEXT NOT NULL,
    kind TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at_ms BIGINT NOT NULL
  );

  CREATE TABLE ledger_entries (
    entry_id TEXT PRIMARY KEY,
    tx_id TEXT NOT NULL REFERENCES ledger_transactions(tx_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    account_id TEXT NOT NULL REFERENCES ledger_accounts(account_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    seq INTEGER NOT NULL CHECK (seq >= 0),
    amount BIGINT NOT NULL CHECK (amount <> 0),
    balance_after BIGINT NOT NULL,
    created_at_ms BIGINT NOT NULL,
    UNIQUE (tx_id, seq),
    UNIQUE (tx_id, account_id)
  );

  CREATE INDEX idx_ledger_entries_account_created
    ON ledger_entries (account_id, created_at_ms DESC);

  CREATE TABLE match_settlements (
    match_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('pending', 'settled')),
    ledger_tx_id TEXT UNIQUE REFERENCES ledger_transactions(tx_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    created_at_ms BIGINT NOT NULL,
    settled_at_ms BIGINT,
    CHECK (
      (status = 'pending' AND ledger_tx_id IS NULL AND settled_at_ms IS NULL) OR
      (status = 'settled' AND ledger_tx_id IS NOT NULL AND settled_at_ms IS NOT NULL)
    )
  );
`;

export const ledgerMigration: MigrationDefinition = {
  version: 2,
  name: "takten_ledger_and_settlements",
  sql: {
    sqlite: `
      ${COMMON_LEDGER_TABLES_SQL}

      CREATE TRIGGER trg_ledger_tx_no_update
      BEFORE UPDATE ON ledger_transactions
      BEGIN
        SELECT RAISE(ABORT, 'ledger_transactions is append-only');
      END;

      CREATE TRIGGER trg_ledger_tx_no_delete
      BEFORE DELETE ON ledger_transactions
      BEGIN
        SELECT RAISE(ABORT, 'ledger_transactions is append-only');
      END;

      CREATE TRIGGER trg_ledger_entries_no_update
      BEFORE UPDATE ON ledger_entries
      BEGIN
        SELECT RAISE(ABORT, 'ledger_entries is append-only');
      END;

      CREATE TRIGGER trg_ledger_entries_no_delete
      BEFORE DELETE ON ledger_entries
      BEGIN
        SELECT RAISE(ABORT, 'ledger_entries is append-only');
      END;
    `,
    pg: `
      ${COMMON_LEDGER_TABLES_SQL}

      CREATE OR REPLACE FUNCTION takten_forbid_ledger_mutation()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $fn$
      BEGIN
        RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
      END;
      $fn$;

      CREATE TRIGGER trg_ledger_tx_immutable
      BEFORE UPDATE OR DELETE ON ledger_transactions
      FOR EACH ROW EXECUTE FUNCTION takten_forbid_ledger_mutation();

      CREATE TRIGGER trg_ledger_entries_immutable
      BEFORE UPDATE OR DELETE ON ledger_entries
      FOR EACH ROW EXECUTE FUNCTION takten_forbid_ledger_mutation();
    `,
  },
};

export interface CreateLedgerAccountInput {
  readonly accountId: string;
  readonly currency: string;
  readonly allowNegative?: boolean;
  readonly initialBalance?: bigint;
}

export const createLedgerAccount = Effect.fn("TaktenLedger.createAccount")(function* (
  input: CreateLedgerAccountInput,
): Effect.fn.Return<void, LedgerError, SqlClient.SqlClient | TaktenDbMeta> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const meta = yield* TaktenDbMeta;
  const allowNeg = input.allowNegative === true ? 1 : 0;
  const initialBalance = input.initialBalance ?? 0n;

  if (input.accountId.trim().length === 0 || input.currency.trim().length === 0) {
    return yield* new LedgerValidationError({
      detail: "accountId and currency must be non-empty",
    });
  }
  if (initialBalance < MIN_PG_BIGINT || initialBalance > MAX_PG_BIGINT) {
    return yield* new LedgerOverflowError({
      accountId: input.accountId,
      detail: "initialBalance out of int8 range",
    });
  }
  if (allowNeg === 0 && initialBalance < 0n) {
    return yield* new LedgerInsufficientFundsError({
      accountId: input.accountId,
      currentBalance: 0n,
      delta: initialBalance,
    });
  }
  if (input.currency !== input.currency.trim()) {
    // Reopening an existing account is idempotent even for a legacy currency.
    const [existing] = yield* sql<{ currency: string }>`
      SELECT currency FROM ledger_accounts WHERE account_id = ${input.accountId}
    `;
    if (existing?.currency === input.currency) return;
    return yield* new LedgerValidationError({
      detail: "New account currency must not have leading or trailing whitespace",
    });
  }

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const nowMs = yield* selectDbNowMs(sql, meta);
      const conflictClause =
        meta.dialect === "pg"
          ? sql.unsafe("ON CONFLICT (account_id) DO NOTHING")
          : sql.unsafe("ON CONFLICT (account_id) DO NOTHING");
      yield* sql`
        INSERT INTO ledger_accounts (account_id, currency, balance, allow_negative, version, created_at_ms, updated_at_ms)
        VALUES (${input.accountId}, ${input.currency}, ${initialBalance}, ${allowNeg}, 1, ${nowMs}, ${nowMs})
        ${conflictClause}
      `;
    }),
  );
});

export interface LedgerLeg {
  readonly accountId: string;
  readonly amount: bigint;
}

export interface PostTransferInput {
  readonly txId?: string;
  readonly idempotencyKey: string;
  readonly currency: string;
  readonly kind: string;
  readonly legs: ReadonlyArray<LedgerLeg>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PostedLedgerEntry {
  readonly entryId: string;
  readonly accountId: string;
  readonly seq: number;
  readonly amount: bigint;
  readonly balanceAfter: bigint;
}

export interface PostTransferReceipt {
  readonly txId: string;
  readonly idempotencyKey: string;
  readonly currency: string;
  readonly kind: string;
  readonly replayed: boolean;
  readonly createdAtMs: number;
  readonly entries: ReadonlyArray<PostedLedgerEntry>;
}

function compareAccountIdAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validateTransferLegs(
  legs: ReadonlyArray<LedgerLeg>,
): Effect.Effect<void, LedgerValidationError | LedgerUnbalancedError | LedgerOverflowError> {
  return Effect.try({
    try: () => {
      if (legs.length < 2) {
        throw new LedgerValidationError({
          detail: "A double-entry transfer requires at least 2 legs",
        });
      }
      const seenAccounts = new Set<string>();
      let netSum = 0n;

      for (const leg of legs) {
        if (leg.accountId.trim().length === 0) {
          throw new LedgerValidationError({
            detail: "Every transfer leg must have a non-empty accountId",
          });
        }
        if (typeof leg.amount !== "bigint") {
          throw new LedgerValidationError({
            detail: `Leg amount for "${leg.accountId}" must be a bigint`,
          });
        }
        if (leg.amount === 0n) {
          throw new LedgerValidationError({
            detail: `Leg amount for "${leg.accountId}" cannot be 0n`,
          });
        }
        if (leg.amount < MIN_PG_BIGINT || leg.amount > MAX_PG_BIGINT) {
          throw new LedgerOverflowError({
            accountId: leg.accountId,
            detail: "Leg amount exceeds signed int8 bounds",
          });
        }
        if (seenAccounts.has(leg.accountId)) {
          throw new LedgerValidationError({
            detail: `Duplicate accountId "${leg.accountId}" in single transfer; pre-aggregate legs first`,
          });
        }
        seenAccounts.add(leg.accountId);
        netSum += leg.amount;
      }

      if (netSum !== 0n) {
        throw new LedgerUnbalancedError({ netSum });
      }
    },
    catch: (err) => {
      if (
        err instanceof LedgerValidationError ||
        err instanceof LedgerUnbalancedError ||
        err instanceof LedgerOverflowError
      ) {
        return err;
      }
      return new LedgerValidationError({ detail: String(err) });
    },
  });
}

const loadExistingTransferReceipt = (
  sql: SqlClient.SqlClient,
  input: PostTransferInput,
): Effect.Effect<PostTransferReceipt | undefined, LedgerError> =>
  Effect.gen(function* () {
    const txRows = yield* sql<{
      readonly tx_id: string;
      readonly currency: string;
      readonly kind: string;
      readonly created_at_ms: unknown;
    }>`
      SELECT tx_id, currency, kind, created_at_ms
      FROM ledger_transactions
      WHERE idempotency_key = ${input.idempotencyKey}
    `;
    const tx = txRows[0];
    if (!tx) {
      return undefined;
    }
    if (tx.currency !== input.currency || tx.kind !== input.kind) {
      return yield* new LedgerIdempotencyConflictError({
        idempotencyKey: input.idempotencyKey,
        detail: `Existing transaction (${tx.currency}/${tx.kind}) differs from (${input.currency}/${input.kind})`,
      });
    }

    const entryRows = yield* sql<{
      readonly entry_id: string;
      readonly account_id: string;
      readonly seq: unknown;
      readonly amount: unknown;
      readonly balance_after: unknown;
    }>`
      SELECT entry_id, account_id, seq, amount, balance_after
      FROM ledger_entries
      WHERE tx_id = ${tx.tx_id}
      ORDER BY seq ASC
    `;

    if (entryRows.length !== input.legs.length) {
      return yield* new LedgerIdempotencyConflictError({
        idempotencyKey: input.idempotencyKey,
        detail: `Existing transaction leg count (${entryRows.length}) !== ${input.legs.length}`,
      });
    }

    const entries: Array<PostedLedgerEntry> = [];
    for (let i = 0; i < entryRows.length; i += 1) {
      const row = entryRows[i]!;
      const expectedLeg = input.legs[i]!;
      const amount = decodePgSignedBigInt(row.amount, "amount");
      if (row.account_id !== expectedLeg.accountId || amount !== expectedLeg.amount) {
        return yield* new LedgerIdempotencyConflictError({
          idempotencyKey: input.idempotencyKey,
          detail: `Existing leg #${i} (${row.account_id}:${amount}n) differs from (${expectedLeg.accountId}:${expectedLeg.amount}n)`,
        });
      }
      entries.push({
        entryId: row.entry_id,
        accountId: row.account_id,
        seq: decodePgNonNegSafeIntMs(row.seq, "seq"),
        amount,
        balanceAfter: decodePgSignedBigInt(row.balance_after, "balance_after"),
      });
    }

    return {
      txId: tx.tx_id,
      idempotencyKey: input.idempotencyKey,
      currency: tx.currency,
      kind: tx.kind,
      replayed: true,
      createdAtMs: decodePgPositiveSafeIntMs(tx.created_at_ms, "created_at_ms"),
      entries,
    };
  });

/**
 * Posts an atomic, `0n`-balanced multi-leg `BigInt` transfer across `ledger_accounts`,
 * `ledger_transactions`, and `ledger_entries`. Locks accounts in deterministic lexicographical order.
 */
export const postTransfer = Effect.fn("TaktenLedger.postTransfer")(function* (
  input: PostTransferInput,
): Effect.fn.Return<PostTransferReceipt, LedgerError, SqlClient.SqlClient | TaktenDbMeta> {
  if (
    input.idempotencyKey.trim().length === 0 ||
    input.currency.trim().length === 0 ||
    input.kind.trim().length === 0
  ) {
    return yield* new LedgerValidationError({
      detail: "idempotencyKey, currency, and kind must be non-empty",
    });
  }
  yield* validateTransferLegs(input.legs);

  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const meta = yield* TaktenDbMeta;

  if (!meta.supportsInteractiveTransactions) {
    return yield* new LedgerValidationError({
      detail:
        "postTransfer requires interactive SQL transactions for multi-account atomicity (not supported on Cloudflare D1)",
    });
  }

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const existing = yield* loadExistingTransferReceipt(sql, input);
      if (existing !== undefined) {
        return existing;
      }
      if (input.txId !== undefined && input.txId.trim().length === 0) {
        return yield* new LedgerValidationError({
          detail: "txId must be non-empty when provided",
        });
      }

      // Lock accounts in deterministic ascending code-unit order to prevent deadlocks
      const sortedLegs = [...input.legs].sort((a, b) =>
        compareAccountIdAsc(a.accountId, b.accountId),
      );
      const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");

      const balanceAfterByAccount = new Map<string, bigint>();
      for (const leg of sortedLegs) {
        const accRows = yield* sql<{
          readonly account_id: string;
          readonly currency: string;
          readonly balance: unknown;
          readonly allow_negative: unknown;
          readonly version: unknown;
        }>`
          SELECT account_id, currency, balance, allow_negative, version
          FROM ledger_accounts
          WHERE account_id = ${leg.accountId}${lockClause}
        `;
        const acc = accRows[0];
        if (!acc) {
          return yield* new LedgerAccountNotFoundError({ accountId: leg.accountId });
        }
        // A padded currency is valid only when every account already uses that exact string.
        if (acc.currency !== input.currency) {
          if (input.currency !== input.currency.trim()) {
            return yield* new LedgerValidationError({
              detail: "Untrimmed currency must match the existing account currency exactly",
            });
          }
          return yield* new LedgerCurrencyMismatchError({
            accountId: leg.accountId,
            expectedCurrency: input.currency,
            actualCurrency: acc.currency,
          });
        }
        const currentBalance = decodePgSignedBigInt(acc.balance, "balance");
        const allowNegative = decodePgNonNegSafeIntMs(acc.allow_negative, "allow_negative") === 1;
        // Validate version is valid int8
        decodePgPositiveBigInt(acc.version, "version");

        const nextBalance = currentBalance + leg.amount;
        if (nextBalance < MIN_PG_BIGINT || nextBalance > MAX_PG_BIGINT) {
          return yield* new LedgerOverflowError({
            accountId: leg.accountId,
            detail: `Balance after delta ${leg.amount}n exceeds int8 bounds`,
          });
        }
        if (!allowNegative && nextBalance < 0n) {
          return yield* new LedgerInsufficientFundsError({
            accountId: leg.accountId,
            currentBalance,
            delta: leg.amount,
          });
        }
        balanceAfterByAccount.set(leg.accountId, nextBalance);
      }

      const nowMs = yield* selectDbNowMs(sql, meta);
      const txId = input.txId ?? crypto.randomUUID();
      const metadataJson = JSON.stringify(input.metadata ?? {});

      yield* sql`
        INSERT INTO ledger_transactions (tx_id, idempotency_key, currency, kind, metadata_json, created_at_ms)
        VALUES (${txId}, ${input.idempotencyKey}, ${input.currency}, ${input.kind}, ${metadataJson}, ${nowMs})
      `.pipe(
        Effect.catchIf(isUniqueViolation, () =>
          Effect.fail(
            new LedgerIdempotencyConflictError({
              idempotencyKey: input.idempotencyKey,
              detail: "Concurrent transaction inserted the same idempotency_key or tx_id",
            }),
          ),
        ),
      );

      for (const leg of sortedLegs) {
        const nextBalance = balanceAfterByAccount.get(leg.accountId)!;
        yield* sql`
          UPDATE ledger_accounts
          SET balance = ${nextBalance},
              version = version + 1,
              updated_at_ms = ${nowMs}
          WHERE account_id = ${leg.accountId}
        `;
      }

      const entries: Array<PostedLedgerEntry> = [];
      for (let seq = 0; seq < input.legs.length; seq += 1) {
        const leg = input.legs[seq]!;
        const balanceAfter = balanceAfterByAccount.get(leg.accountId)!;
        const entryId = `${txId}:${seq}`;
        yield* sql`
          INSERT INTO ledger_entries (entry_id, tx_id, account_id, seq, amount, balance_after, created_at_ms)
          VALUES (${entryId}, ${txId}, ${leg.accountId}, ${seq}, ${leg.amount}, ${balanceAfter}, ${nowMs})
        `;
        entries.push({
          entryId,
          accountId: leg.accountId,
          seq,
          amount: leg.amount,
          balanceAfter,
        });
      }

      return {
        txId,
        idempotencyKey: input.idempotencyKey,
        currency: input.currency,
        kind: input.kind,
        replayed: false,
        createdAtMs: nowMs,
        entries,
      };
    }),
  );
});

export const getAccountBalance = Effect.fn("TaktenLedger.getAccountBalance")(function* (
  accountId: string,
): Effect.fn.Return<
  { readonly balance: bigint; readonly version: bigint; readonly currency: string },
  LedgerError,
  SqlClient.SqlClient
> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const rows = yield* sql<{
    readonly currency: string;
    readonly balance: unknown;
    readonly version: unknown;
  }>`
    SELECT currency, balance, version
    FROM ledger_accounts
    WHERE account_id = ${accountId}
  `;
  const row = rows[0];
  if (!row) {
    return yield* new LedgerAccountNotFoundError({ accountId });
  }
  return {
    currency: row.currency,
    balance: decodePgSignedBigInt(row.balance, "balance"),
    version: decodePgPositiveBigInt(row.version, "version"),
  };
});

export interface SettleMatchInput {
  readonly matchId: string;
  readonly currency: string;
  readonly legs: ReadonlyArray<LedgerLeg>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MatchSettlementReceipt {
  readonly matchId: string;
  readonly ledgerTxId: string;
  readonly settledAtMs: number;
  readonly replayed: boolean;
  readonly transfer: PostTransferReceipt;
}

/**
 * Immediate-FK-safe 3-step match settlement:
 * 1. Claim `match_settlements(match_id, status='pending', ledger_tx_id=NULL)` (or read existing `'settled'`);
 * 2. Post `0n`-balanced `ledger_transactions` + `ledger_entries` (`idempotencyKey = "match_settlement:" + matchId`);
 * 3. Promote `match_settlements` to `status='settled', ledger_tx_id=txId` (FK target already exists!).
 */
export const settleMatch = Effect.fn("TaktenLedger.settleMatch")(function* (
  input: SettleMatchInput,
): Effect.fn.Return<MatchSettlementReceipt, LedgerError, SqlClient.SqlClient | TaktenDbMeta> {
  if (input.matchId.trim().length === 0) {
    return yield* new LedgerValidationError({ detail: "matchId must be non-empty" });
  }
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const meta = yield* TaktenDbMeta;

  if (!meta.supportsInteractiveTransactions) {
    return yield* new LedgerValidationError({
      detail:
        "settleMatch requires interactive SQL transactions for atomic match settlement (not supported on Cloudflare D1)",
    });
  }

  const idempotencyKey = `match_settlement:${input.matchId}`;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");
      const existingRows = yield* sql<{
        readonly status: "pending" | "settled";
        readonly ledger_tx_id: string | null;
        readonly settled_at_ms: unknown;
      }>`
        SELECT status, ledger_tx_id, settled_at_ms
        FROM match_settlements
        WHERE match_id = ${input.matchId}${lockClause}
      `;

      const existing = existingRows[0];
      if (existing?.status === "settled" && existing.ledger_tx_id !== null) {
        const transfer = yield* loadExistingTransferReceipt(sql, {
          idempotencyKey,
          currency: input.currency,
          kind: "match_settlement",
          legs: input.legs,
          ...(input.metadata !== undefined && { metadata: input.metadata }),
        });
        if (transfer === undefined || transfer.txId !== existing.ledger_tx_id) {
          return yield* new MatchSettlementConflictError({
            matchId: input.matchId,
            detail: "Match already settled with incompatible ledger receipt",
          });
        }
        return {
          matchId: input.matchId,
          ledgerTxId: existing.ledger_tx_id,
          settledAtMs: decodePgPositiveSafeIntMs(existing.settled_at_ms, "settled_at_ms"),
          replayed: true,
          transfer,
        };
      }

      const createdNowMs = yield* selectDbNowMs(sql, meta);
      if (!existing) {
        yield* sql`
          INSERT INTO match_settlements (match_id, status, ledger_tx_id, created_at_ms, settled_at_ms)
          VALUES (${input.matchId}, 'pending', NULL, ${createdNowMs}, NULL)
        `.pipe(
          Effect.catchIf(isUniqueViolation, () =>
            Effect.fail(
              new MatchSettlementConflictError({
                matchId: input.matchId,
                detail: "Concurrent settlement claim race",
              }),
            ),
          ),
        );
      }

      const transfer = yield* postTransfer({
        idempotencyKey,
        currency: input.currency,
        kind: "match_settlement",
        legs: input.legs,
        ...(input.metadata !== undefined && { metadata: input.metadata }),
      });

      const settledAtMs = yield* selectDbNowMs(sql, meta);
      const updated = yield* sql<{ readonly match_id: string }>`
        UPDATE match_settlements
        SET status = 'settled',
            ledger_tx_id = ${transfer.txId},
            settled_at_ms = ${settledAtMs}
        WHERE match_id = ${input.matchId}
          AND status = 'pending'
        RETURNING match_id
      `;
      if (updated.length === 0) {
        return yield* new MatchSettlementConflictError({
          matchId: input.matchId,
          detail: "Failed to transition match_settlements from pending to settled",
        });
      }

      return {
        matchId: input.matchId,
        ledgerTxId: transfer.txId,
        settledAtMs,
        replayed: false,
        transfer,
      };
    }),
  );
});
