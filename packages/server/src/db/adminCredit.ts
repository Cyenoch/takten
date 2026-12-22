import { CreditInput, CreditReceipt, LedgerEntry } from "@takten/api-client/admin";
import { Effect, Schema } from "effect";
import { SqlClient, type SqlError } from "effect/sql";

import { sha256Hex } from "../crypto";
import { type LedgerError, postTransfer } from "./ledger";
import { TaktenDbMeta } from "./meta";
import type { MigrationDefinition } from "./migrator";

const receiptTable = `
  CREATE TABLE admin_credit_receipts (
    target TEXT NOT NULL,
    ticket TEXT NOT NULL,
    player_id TEXT NOT NULL,
    operator_id TEXT NOT NULL,
    currency TEXT NOT NULL,
    amount BIGINT NOT NULL CHECK (amount > 0),
    reason TEXT NOT NULL,
    tx_id TEXT UNIQUE REFERENCES ledger_transactions(tx_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    balance_after BIGINT,
    created_at_ms BIGINT,
    PRIMARY KEY (target, ticket),
    CHECK (
      (tx_id IS NULL AND balance_after IS NULL AND created_at_ms IS NULL) OR
      (tx_id IS NOT NULL AND balance_after IS NOT NULL AND created_at_ms IS NOT NULL)
    )
  );

  CREATE INDEX idx_admin_credit_player_history
    ON admin_credit_receipts (target, player_id, created_at_ms DESC, tx_id DESC);
`;

export const adminCreditMigration: MigrationDefinition = {
  version: 3,
  name: "takten_admin_credit_receipts",
  sql: {
    sqlite: `
      ${receiptTable}
      CREATE TRIGGER trg_admin_credit_no_update
      BEFORE UPDATE ON admin_credit_receipts WHEN OLD.tx_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'admin credit receipt is immutable');
      END;

      CREATE TRIGGER trg_admin_credit_no_delete
      BEFORE DELETE ON admin_credit_receipts
      BEGIN
        SELECT RAISE(ABORT, 'admin credit receipt is immutable');
      END;
    `,
    pg: `
      ${receiptTable}
      CREATE TRIGGER trg_admin_credit_immutable
      BEFORE UPDATE OR DELETE ON admin_credit_receipts
      FOR EACH ROW WHEN (OLD.tx_id IS NOT NULL)
      EXECUTE FUNCTION takten_forbid_ledger_mutation();
    `,
  },
};

export interface IssueAdminCreditInput<E = never, R = never> extends CreditInput {
  readonly target: string;
  readonly operatorId: string;
  readonly playerId: string;
  readonly accountId: string;
  readonly fundingAccountId: string;
  readonly allowedCurrency: string;
  readonly maxAmount: bigint;
  /** Runs inside the transaction after claiming a new ticket and before posting the transfer; skipped on replays. */
  readonly verifyEligible?: Effect.Effect<void, E, R>;
}

interface HistoryInput {
  readonly target: string;
  readonly playerId: string;
  readonly cursor?: string;
}

interface Page<A> {
  readonly items: ReadonlyArray<A>;
  readonly nextCursor?: string;
}

export class AdminCreditConflictError extends Schema.TaggedError<AdminCreditConflictError>()(
  "AdminCreditConflictError",
  {},
) {}

export class AdminCreditInvalidInputError extends Schema.TaggedError<AdminCreditInvalidInputError>()(
  "AdminCreditInvalidInputError",
  { field: Schema.String },
) {}

export class InvalidHistoryCursorError extends Schema.TaggedError<InvalidHistoryCursorError>()(
  "InvalidHistoryCursorError",
  {},
) {}

export class AdminCreditStorageError extends Schema.TaggedError<AdminCreditStorageError>()(
  "AdminCreditStorageError",
  { detail: Schema.String },
) {}

type ReadError = SqlError.SqlError | AdminCreditStorageError;
export type AdminCreditError =
  LedgerError | AdminCreditConflictError | AdminCreditInvalidInputError | AdminCreditStorageError;

const receiptColumns = `target, ticket, player_id AS "playerId", operator_id AS "operatorId",
  currency, CAST(amount AS TEXT) AS amount, reason, tx_id AS "txId",
  CAST(balance_after AS TEXT) AS "balanceAfter", CAST(created_at_ms AS TEXT) AS "createdAtMs"`;

const timestamp = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0));
const receiptRow = Schema.Struct({ ...CreditReceipt.fields, createdAtMs: timestamp });
const entryRow = Schema.Struct({ ...LedgerEntry.fields, createdAtMs: timestamp });

const decodeReceipt = Schema.decodeUnknownEffect(receiptRow);
const isCreditCurrency = Schema.is(CreditInput.fields.currency);
const invalidReceipt = () =>
  new AdminCreditStorageError({ detail: "Invalid or missing credit receipt" });

export const getAdminCredit = Effect.fn("TaktenLedger.getAdminCredit")(function* (input: {
  readonly target: string;
  readonly ticket: string;
}): Effect.fn.Return<CreditReceipt | undefined, ReadError, SqlClient.SqlClient> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const rows = yield* sql`
    SELECT ${sql.unsafe(receiptColumns)} FROM admin_credit_receipts
    WHERE target = ${input.target} AND ticket = ${input.ticket}
  `;
  if (rows.length === 0) return undefined;
  return yield* decodeReceipt(rows[0]).pipe(Effect.mapError(invalidReceipt));
});

export const issueAdminCredit = Effect.fn("TaktenLedger.issueAdminCredit")(function* <
  E = never,
  R = never,
>(
  input: IssueAdminCreditInput<E, R>,
): Effect.fn.Return<CreditReceipt, AdminCreditError | E, SqlClient.SqlClient | TaktenDbMeta | R> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const meta = yield* TaktenDbMeta;
  if (!meta.supportsInteractiveTransactions) {
    return yield* new AdminCreditStorageError({
      detail: "Credits require interactive transactions",
    });
  }
  const {
    target,
    playerId,
    operatorId,
    accountId,
    fundingAccountId,
    ticket,
    currency,
    reason,
    amount,
  } = input;
  // The HTTP contract normalizes the intent. Reject text that cannot round-trip through both drivers.
  for (const field of [
    "target",
    "playerId",
    "operatorId",
    "currency",
    "reason",
    "accountId",
    "fundingAccountId",
  ] as const) {
    if (input[field].includes("\0") || /\p{Surrogate}/u.test(input[field])) {
      return yield* new AdminCreditInvalidInputError({ field });
    }
  }
  const value = BigInt(amount);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const claimed = yield* sql`
        INSERT INTO admin_credit_receipts (target, ticket, player_id, operator_id, currency, amount, reason)
        VALUES (${target}, ${ticket}, ${playerId}, ${operatorId}, ${currency}, ${value}, ${reason})
        ON CONFLICT (target, ticket) DO NOTHING RETURNING ticket
      `;
      if (claimed.length === 0) {
        const prior = yield* getAdminCredit({ target, ticket });
        if (!prior) return yield* invalidReceipt();
        if (
          prior.playerId !== playerId ||
          prior.currency !== currency ||
          prior.amount !== amount ||
          prior.reason !== reason
        ) {
          return yield* new AdminCreditConflictError();
        }
        return prior;
      }

      if (!isCreditCurrency(currency) || currency !== input.allowedCurrency) {
        return yield* new AdminCreditInvalidInputError({ field: "currency" });
      }
      if (value > input.maxAmount) {
        return yield* new AdminCreditInvalidInputError({ field: "amount" });
      }
      if (accountId === fundingAccountId) {
        return yield* new AdminCreditInvalidInputError({ field: "fundingAccountId" });
      }
      if (input.verifyEligible !== undefined) {
        yield* input.verifyEligible;
      }
      const transfer = yield* postTransfer({
        kind: "admin.credit",
        idempotencyKey: "takten:admin.credit:" + JSON.stringify([target, ticket]),
        currency,
        legs: [
          { accountId: fundingAccountId, amount: -value },
          { accountId, amount: value },
        ],
      });
      const credit = transfer.entries[1];
      if (transfer.replayed || !credit) {
        return yield* new AdminCreditStorageError({
          detail: "Ledger transfer without its credit receipt",
        });
      }
      const { txId, createdAtMs } = transfer;
      const completed = yield* sql`
        UPDATE admin_credit_receipts
        SET tx_id = ${txId}, balance_after = ${credit.balanceAfter}, created_at_ms = ${createdAtMs}
        WHERE target = ${target} AND ticket = ${ticket} AND tx_id IS NULL
        RETURNING tx_id
      `;
      if (completed.length !== 1) return yield* invalidReceipt();
      return {
        target,
        ticket,
        playerId,
        operatorId,
        currency,
        amount,
        reason,
        txId,
        createdAtMs,
        balanceAfter: credit.balanceAfter.toString(),
      };
    }),
  );
});

const pageSize = 25;
const historyCursor = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Struct({
        scope: Schema.String,
        createdAtMs: Schema.Natural,
        id: Schema.NonEmptyString,
      }),
    ),
  ),
);

function historyScope(input: HistoryInput, accountId?: string) {
  return sha256Hex(JSON.stringify([input.target, input.playerId, accountId]));
}

const readCursor = Effect.fnUntraced(function* (scope: string, cursor?: string) {
  if (cursor === undefined) return undefined;
  const position = yield* Schema.decodeUnknownEffect(historyCursor)(cursor).pipe(
    Effect.mapError(() => new InvalidHistoryCursorError()),
  );
  if (position.scope !== scope) return yield* new InvalidHistoryCursorError();
  return position;
});

function historyPage<A extends { readonly createdAtMs: number }>(
  items: ReadonlyArray<A>,
  hasMore: boolean,
  scope: string,
  id: (row: A) => string,
): Page<A> {
  const last = items[pageSize - 1];
  if (!hasMore || !last) return { items };
  return {
    items,
    nextCursor: Schema.encodeSync(historyCursor)({
      scope,
      createdAtMs: last.createdAtMs,
      id: id(last),
    }),
  };
}

export const listAdminCredits = Effect.fn("TaktenLedger.listAdminCredits")(function* (
  input: HistoryInput,
): Effect.fn.Return<
  Page<CreditReceipt>,
  ReadError | InvalidHistoryCursorError,
  SqlClient.SqlClient
> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const scope = historyScope(input);
  const after = yield* readCursor(scope, input.cursor);
  const rows = yield* sql`
    SELECT ${sql.unsafe(receiptColumns)} FROM admin_credit_receipts
    WHERE target = ${input.target} AND player_id = ${input.playerId} AND tx_id IS NOT NULL
      ${after ? sql`AND (created_at_ms, tx_id) < (${after.createdAtMs}, ${after.id})` : sql``}
    ORDER BY admin_credit_receipts.created_at_ms DESC, tx_id DESC LIMIT ${pageSize + 1}
  `;
  const hasMore = rows.length > pageSize;
  const credits = yield* Schema.decodeUnknownEffect(Schema.Array(receiptRow))(
    rows.slice(0, pageSize),
  ).pipe(Effect.mapError(invalidReceipt));
  return historyPage(credits, hasMore, scope, (row) => row.txId);
});

export const listLedgerEntries = Effect.fn("TaktenLedger.listLedgerEntries")(function* (
  input: HistoryInput & { readonly accountId: string },
): Effect.fn.Return<Page<LedgerEntry>, ReadError | InvalidHistoryCursorError, SqlClient.SqlClient> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const scope = historyScope(input, input.accountId);
  const after = yield* readCursor(scope, input.cursor);
  const rows = yield* sql`
    SELECT e.entry_id AS id, e.tx_id AS "txId", t.kind, t.currency, CAST(e.amount AS TEXT) AS amount,
           CAST(e.balance_after AS TEXT) AS "balanceAfter", CAST(e.created_at_ms AS TEXT) AS "createdAtMs"
    FROM ledger_entries e JOIN ledger_transactions t ON t.tx_id = e.tx_id
    WHERE e.account_id = ${input.accountId}
      ${after ? sql`AND (e.created_at_ms, e.entry_id) < (${after.createdAtMs}, ${after.id})` : sql``}
    ORDER BY e.created_at_ms DESC, e.entry_id DESC LIMIT ${pageSize + 1}
  `;
  const hasMore = rows.length > pageSize;
  const entries = yield* Schema.decodeUnknownEffect(Schema.Array(entryRow))(
    rows.slice(0, pageSize),
  ).pipe(Effect.mapError(() => new AdminCreditStorageError({ detail: "Invalid ledger entry" })));
  return historyPage(entries, hasMore, scope, (row) => row.id);
});
