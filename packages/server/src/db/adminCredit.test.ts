import { describe, expect, test } from "bun:test";
import { Deferred, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { join } from "node:path";

import {
  type IssueAdminCreditInput,
  adminCreditMigration,
  getAdminCredit,
  issueAdminCredit,
  listAdminCredits,
  listLedgerEntries,
} from "./adminCredit";
import { bunSqlClientLayer } from "./bun";
import { withAdminTestDatabase } from "./tests/database";
import {
  MAX_PG_BIGINT,
  composeMigrations,
  createLedgerAccount,
  getAccountBalance,
  ledgerMigration,
  postTransfer,
  runMigrations,
} from "./index";

const credit: IssueAdminCreditInput = {
  target: "game:production:realm-a",
  ticket: "Case-123",
  playerId: "9007199254740993",
  operatorId: "operator-a",
  currency: "gold",
  amount: "9007199254740993",
  reason: "Missing settlement",
  accountId: "wallet-a",
  fundingAccountId: "reserve",
  maxAmount: MAX_PG_BIGINT,
  allowedCurrency: "gold",
};
const before = composeMigrations(ledgerMigration, {
  version: 2,
  name: "game",
  sql: "CREATE TABLE players (id TEXT PRIMARY KEY)",
});
const after = composeMigrations(before, adminCreditMigration);
const pgUrl = process.env.TAKTEN_ADMIN_TEST_PG_URL;

function startOperator(url: string, operation: "issue" | "recover") {
  const lookup = Deferred.makeUnsafe<unknown>();
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "tests/creditContender.ts")], {
    stdout: "pipe",
    stderr: "inherit",
    ipc: (message) => Deferred.doneUnsafe(lookup, Effect.succeed(message)),
    onDisconnect: () => {
      Deferred.doneUnsafe(lookup, Effect.succeed(undefined));
    },
  });
  child.send({ url, operation, input: { ...credit, operatorId: "operator-b" } });
  return {
    lookup: Deferred.await(lookup),
    async result() {
      expect(await child.exited).toBe(0);
      return new Response(child.stdout).json();
    },
  };
}

const upgrade = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations(before);
  yield* sql`INSERT INTO players VALUES (${credit.playerId})`;
  yield* createLedgerAccount({ accountId: credit.accountId, currency: "gold", initialBalance: 7n });
  yield* createLedgerAccount({
    accountId: credit.fundingAccountId,
    currency: "gold",
    initialBalance: MAX_PG_BIGINT,
  });
  expect((yield* Effect.flip(getAdminCredit(credit)))._tag).toBe("SqlError");
  expect((yield* runMigrations(after)).appliedVersions).toEqual([3]);
  expect((yield* runMigrations(after)).appliedVersions).toEqual([]);
  expect(yield* sql`SELECT id FROM players`).toEqual([{ id: credit.playerId }]);
  expect((yield* getAccountBalance(credit.accountId)).balance).toBe(7n);
  expect(yield* getAdminCredit(credit)).toBeUndefined();
});

// Reproduce the rows written by a5f30915 for a one-unit transfer between two accounts
// opened at 10. Seed them directly so upgrades exercise the original storage format.
const upgradeLedger = Effect.fnUntraced(function* (currency: string, txId: string) {
  const sql = yield* SqlClient.SqlClient;
  const ledger = composeMigrations(ledgerMigration);
  yield* runMigrations(ledger);
  const time = 1700000000000;
  yield* sql`
    INSERT INTO ledger_accounts (account_id, currency, balance, version, created_at_ms, updated_at_ms)
    VALUES ('A', ${currency}, 9, 2, ${time}, ${time}), ('B', ${currency}, 11, 2, ${time}, ${time})
  `;
  yield* sql`
    INSERT INTO ledger_transactions (tx_id, idempotency_key, currency, kind, created_at_ms)
    VALUES (${txId}, 'key', ${currency}, 'reward', ${time})
  `;
  yield* sql`
    INSERT INTO ledger_entries (entry_id, tx_id, account_id, seq, amount, balance_after, created_at_ms)
    VALUES (${txId + ":0"}, ${txId}, 'A', 0, -1, 9, ${time}),
           (${txId + ":1"}, ${txId}, 'B', 1, 1, 11, ${time})
  `;
  const result = yield* runMigrations(composeMigrations(ledger, adminCreditMigration));
  expect(result.appliedVersions).toEqual([2]);
});

for (const dialect of ["sqlite", "pg"] as const) {
  const pg = dialect === "pg" ? pgUrl : undefined;
  describe.skipIf(dialect === "pg" && !pg)(`admin credit (${dialect})`, () => {
    for (const [name, currency, txId] of [
      ["padded currency", " gold ", "TX-1"],
      ["empty transaction ID", "gold", ""],
      ["whitespace transaction ID", "gold", "   "],
    ] as const) {
      test(`upgrade preserves ledger history and replay with ${name}`, () =>
        withAdminTestDatabase(pg, "ledger", async (url) => {
          await Effect.runPromise(
            Effect.gen(function* () {
              yield* upgradeLedger(currency, txId);
              const legs = [
                { accountId: "A", amount: -1n },
                { accountId: "B", amount: 1n },
              ] as const;
              const original = { idempotencyKey: "key", txId, currency, kind: "reward", legs };
              yield* createLedgerAccount({ accountId: "B", currency, initialBalance: 10n });
              const next = { ...original, idempotencyKey: "next", txId: "next" };
              expect((yield* postTransfer(next)).replayed).toBe(false);
              expect(yield* postTransfer(original)).toMatchObject({
                replayed: true,
                txId,
                currency,
                createdAtMs: 1700000000000,
                entries: [{ balanceAfter: 9n }, { balanceAfter: 11n }],
              });
              const otherCurrency = currency === "gold" ? " gold " : "gold";
              for (const change of [
                { currency: otherCurrency },
                { kind: "refund" },
                { legs: legs.map((leg) => ({ ...leg, amount: leg.amount * 2n })) },
                { legs: [{ accountId: "C", amount: -1n }, legs[1]] },
                { legs: [...legs].reverse() },
              ]) {
                expect((yield* Effect.flip(postTransfer({ ...original, ...change })))._tag).toBe(
                  "LedgerIdempotencyConflictError",
                );
              }
              if (currency !== "gold") {
                const trimmed = {
                  ...next,
                  idempotencyKey: "trimmed",
                  txId: "trimmed",
                  currency: "gold",
                };
                expect((yield* Effect.flip(postTransfer(trimmed)))._tag).toBe(
                  "LedgerCurrencyMismatchError",
                );
                const paddedCredit = {
                  ...credit,
                  accountId: "B",
                  fundingAccountId: "A",
                  amount: "1",
                  currency,
                  allowedCurrency: currency,
                };
                expect((yield* Effect.flip(issueAdminCredit(paddedCredit)))._tag).toBe(
                  "AdminCreditInvalidInputError",
                );
                expect(yield* getAdminCredit(credit)).toBeUndefined();
              }
              expect(yield* getAccountBalance("A")).toEqual({ currency, balance: 8n, version: 3n });
              expect(yield* getAccountBalance("B")).toEqual({
                currency,
                balance: 12n,
                version: 3n,
              });
              const history = yield* listLedgerEntries({ ...credit, accountId: "B" });
              expect(history.items).toMatchObject([
                { txId: "next", currency, balanceAfter: "12" },
                { id: txId + ":1", txId, currency, balanceAfter: "11" },
              ]);
            }).pipe(Effect.provide(bunSqlClientLayer({ url, testDbNowMs: () => 1700000000001 }))),
          );
        }));
    }

    test("history rejects blank ledger currencies and empty credit receipt IDs", () =>
      withAdminTestDatabase(pg, "ledger", async (url) => {
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* upgradeLedger("   ", "");
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              INSERT INTO admin_credit_receipts (target, ticket, player_id, operator_id, currency, amount, reason, tx_id, balance_after, created_at_ms)
              VALUES (${credit.target}, ${credit.ticket}, ${credit.playerId}, ${credit.operatorId}, 'gold', 1, 'reward', '', 8, 1)
            `;
            const history = listLedgerEntries({ ...credit, accountId: "B" });
            expect((yield* Effect.flip(history))._tag).toBe("AdminCreditStorageError");
            expect((yield* Effect.flip(getAdminCredit(credit)))._tag).toBe(
              "AdminCreditStorageError",
            );
          }).pipe(Effect.provide(bunSqlClientLayer({ url }))),
        );
      }));

    test("racing operators share a receipt across connections, restarts and subsequent transfers", () =>
      withAdminTestDatabase(pg, "credit", async (url) => {
        const first = await Effect.runPromise(
          Effect.gen(function* () {
            yield* upgrade;
            const sql = yield* SqlClient.SqlClient;
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                const receipt = yield* issueAdminCredit(credit);
                const child = startOperator(url, "issue");
                expect(yield* child.lookup).toEqual({ found: false });
                return { receipt, child };
              }),
            );
          }).pipe(Effect.provide(bunSqlClientLayer({ url }))),
        );
        const receipt = first.receipt;
        expect(await first.child.result()).toEqual(receipt);
        expect(await startOperator(url, "recover").result()).toEqual(receipt);
        expect(receipt).toMatchObject({
          operatorId: credit.operatorId,
          reason: "Missing settlement",
          amount: credit.amount,
          balanceAfter: "9007199254741000",
        });

        await Effect.runPromise(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* runMigrations(after);
            expect(yield* getAdminCredit(credit)).toEqual(receipt);
            expect((yield* getAccountBalance(credit.accountId)).version).toBe(2n);
            expect((yield* getAccountBalance(credit.fundingAccountId)).balance).toBe(
              MAX_PG_BIGINT - BigInt(credit.amount),
            );
            expect((yield* listLedgerEntries(credit)).items).toEqual([
              {
                id: receipt.txId + ":1",
                txId: receipt.txId,
                kind: "admin.credit",
                currency: receipt.currency,
                amount: receipt.amount,
                balanceAfter: receipt.balanceAfter,
                createdAtMs: receipt.createdAtMs,
              },
            ]);
            for (const change of [
              { playerId: "other" },
              { currency: "silver" },
              { amount: "9", maxAmount: 1n },
              { reason: "changed" },
            ]) {
              expect((yield* Effect.flip(issueAdminCredit({ ...credit, ...change })))._tag).toBe(
                "AdminCreditConflictError",
              );
            }
            expect(
              (yield* Effect.flip(sql`UPDATE admin_credit_receipts SET reason = 'edited'`))._tag,
            ).toBe("SqlError");
            expect((yield* Effect.flip(sql`DELETE FROM admin_credit_receipts`))._tag).toBe(
              "SqlError",
            );
            yield* postTransfer({
              currency: credit.currency,
              kind: "spend",
              idempotencyKey: "spend",
              legs: [
                { accountId: credit.accountId, amount: -3n },
                { accountId: credit.fundingAccountId, amount: 3n },
              ],
            });
            expect(
              yield* issueAdminCredit({
                ...credit,
                operatorId: "third",
                reason: receipt.reason,
                maxAmount: 1n,
                allowedCurrency: "silver",
              }),
            ).toEqual(receipt);
            expect((yield* getAccountBalance(credit.accountId)).balance).toBe(
              BigInt(receipt.balanceAfter) - 3n,
            );
            expect(yield* listAdminCredits(credit)).toEqual({ items: [receipt] });
            expect(yield* getAdminCredit({ ...credit, target: "another" })).toBeUndefined();
            const other = yield* issueAdminCredit({ ...credit, target: "another" });
            expect(other.txId).not.toBe(receipt.txId);
            expect((yield* listAdminCredits(credit)).items).toEqual([receipt]);
            expect((yield* issueAdminCredit({ ...credit, ticket: "case-123" })).txId).not.toBe(
              receipt.txId,
            );
          }).pipe(Effect.provide(bunSqlClientLayer({ url }))),
        );
      }));

    test("failures after posting and economic rejections leave both accounts and the ticket untouched", () =>
      withAdminTestDatabase(pg, "credit", async (url) => {
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* upgrade;
            const sql = yield* SqlClient.SqlClient;
            for (const change of [
              { reason: "invalid\ud800" },
              { reason: "invalid\0text" },
              { currency: "silver" },
              { maxAmount: 1n },
              { accountId: credit.fundingAccountId },
            ]) {
              expect((yield* Effect.flip(issueAdminCredit({ ...credit, ...change })))._tag).toBe(
                "AdminCreditInvalidInputError",
              );
            }
            expect(
              (yield* Effect.flip(issueAdminCredit({ ...credit, accountId: "missing" })))._tag,
            ).toBe("LedgerAccountNotFoundError");
            expect(
              (yield* Effect.flip(
                issueAdminCredit({ ...credit, amount: MAX_PG_BIGINT.toString() }),
              ))._tag,
            ).toBe("LedgerOverflowError");
            yield* createLedgerAccount({ accountId: "empty", currency: "gold" });
            expect(
              (yield* Effect.flip(issueAdminCredit({ ...credit, fundingAccountId: "empty" })))._tag,
            ).toBe("LedgerInsufficientFundsError");

            yield* sql.unsafe(
              pg
                ? "CREATE TRIGGER fail_completion BEFORE UPDATE ON admin_credit_receipts FOR EACH ROW EXECUTE FUNCTION takten_forbid_ledger_mutation()"
                : "CREATE TRIGGER fail_completion BEFORE UPDATE ON admin_credit_receipts BEGIN SELECT RAISE(ABORT, 'fail completion'); END",
            );
            expect((yield* Effect.flip(issueAdminCredit(credit)))._tag).toBe("SqlError");
            expect(yield* getAdminCredit(credit)).toBeUndefined();
            expect(yield* sql`SELECT tx_id FROM ledger_transactions`).toHaveLength(0);
            expect(yield* sql`SELECT entry_id FROM ledger_entries`).toHaveLength(0);
            expect((yield* getAccountBalance(credit.accountId)).balance).toBe(7n);
            expect((yield* getAccountBalance(credit.fundingAccountId)).balance).toBe(MAX_PG_BIGINT);
            yield* sql.unsafe(
              pg
                ? "DROP TRIGGER fail_completion ON admin_credit_receipts"
                : "DROP TRIGGER fail_completion",
            );
            const receipt = yield* issueAdminCredit(credit);
            expect(yield* getAdminCredit(credit)).toEqual(receipt);

            // Never attribute a pre-existing transfer to a new operator without its original audit.
            const orphan = { ...credit, ticket: "orphan" };
            const amount = BigInt(orphan.amount);
            yield* postTransfer({
              kind: "admin.credit",
              idempotencyKey:
                "takten:admin.credit:" + JSON.stringify([orphan.target, orphan.ticket]),
              currency: orphan.currency,
              legs: [
                { accountId: orphan.fundingAccountId, amount: -amount },
                { accountId: orphan.accountId, amount },
              ],
            });
            expect((yield* Effect.flip(issueAdminCredit(orphan)))._tag).toBe(
              "AdminCreditStorageError",
            );
            expect(yield* getAdminCredit(orphan)).toBeUndefined();
            expect((yield* getAccountBalance(credit.accountId)).version).toBe(3n);
          }).pipe(Effect.provide(bunSqlClientLayer({ url }))),
        );
      }));

    test("equal-time pages stay scoped and stable when a newer transfer arrives", () =>
      withAdminTestDatabase(pg, "credit", async (url) => {
        let now = 1700000000000;
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* upgrade;
            const ids: string[] = [];
            for (let i = 0; i < 27; i++) {
              const receipt = yield* issueAdminCredit({ ...credit, ticket: String(i) });
              ids.push(receipt.txId);
            }
            const audit = yield* listAdminCredits(credit);
            const ledger = yield* listLedgerEntries(credit);
            expect(audit.items).toHaveLength(25);
            expect(ledger.items).toHaveLength(25);
            expect(audit.nextCursor).toBeDefined();
            expect(ledger.nextCursor).toBeDefined();
            now++;
            yield* issueAdminCredit(credit);
            const auditEnd = yield* listAdminCredits({ ...credit, cursor: audit.nextCursor });
            const ledgerEnd = yield* listLedgerEntries({ ...credit, cursor: ledger.nextCursor });
            expect(auditEnd.nextCursor).toBeUndefined();
            expect(ledgerEnd.nextCursor).toBeUndefined();
            const expected = ids.sort().reverse();
            expect([...audit.items, ...auditEnd.items].map((x) => x.txId)).toEqual(expected);
            expect([...ledger.items, ...ledgerEnd.items].map((x) => x.txId)).toEqual(expected);
            for (const change of [
              { playerId: "other" },
              { target: "other" },
              { cursor: "invalid" },
            ]) {
              expect(
                (yield* Effect.flip(
                  listAdminCredits({ ...credit, cursor: audit.nextCursor, ...change }),
                ))._tag,
              ).toBe("InvalidHistoryCursorError");
              expect(
                (yield* Effect.flip(
                  listLedgerEntries({ ...credit, cursor: ledger.nextCursor, ...change }),
                ))._tag,
              ).toBe("InvalidHistoryCursorError");
            }
            expect(
              (yield* Effect.flip(
                listLedgerEntries({ ...credit, accountId: "other", cursor: ledger.nextCursor }),
              ))._tag,
            ).toBe("InvalidHistoryCursorError");
            expect(
              (yield* Effect.flip(listLedgerEntries({ ...credit, cursor: audit.nextCursor })))._tag,
            ).toBe("InvalidHistoryCursorError");
          }).pipe(Effect.provide(bunSqlClientLayer({ url, testDbNowMs: () => now }))),
        );
      }));

    test("verifyEligible runs inside the credit transaction, rolls back on failure, and skips replays", () =>
      withAdminTestDatabase(pg, "credit", async (url) => {
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* upgrade;
            const sql = yield* SqlClient.SqlClient;
            let checks = 0;

            // 1. Failing verifyEligible rolls back the provisional receipt and leaves no ledger transfer.
            const denied = yield* Effect.flip(
              issueAdminCredit({
                ...credit,
                ticket: "elig-1",
                verifyEligible: Effect.gen(function* () {
                  checks++;
                  return yield* Effect.fail({ _tag: "NotEligible" as const });
                }),
              }),
            );
            expect(denied).toEqual({ _tag: "NotEligible" });
            expect(checks).toBe(1);
            expect(yield* getAdminCredit({ ...credit, ticket: "elig-1" })).toBeUndefined();
            expect(yield* sql`SELECT tx_id FROM ledger_transactions`).toHaveLength(0);
            expect((yield* getAccountBalance(credit.accountId)).balance).toBe(7n);

            // 2. verifyEligible sees uncommitted state from the same SQL transaction.
            const uncommittedPlayer = "uncommitted-player";
            const receipt = yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO players VALUES (${uncommittedPlayer})`;
                return yield* issueAdminCredit({
                  ...credit,
                  ticket: "elig-1",
                  playerId: uncommittedPlayer,
                  verifyEligible: Effect.gen(function* () {
                    checks++;
                    const db = yield* SqlClient.SqlClient;
                    const rows = yield* db`SELECT id FROM players WHERE id = ${uncommittedPlayer}`;
                    if (rows.length !== 1) {
                      return yield* Effect.fail({ _tag: "MissingInTx" as const });
                    }
                  }),
                });
              }),
            );
            expect(checks).toBe(2);
            expect(receipt.playerId).toBe(uncommittedPlayer);

            // 3. Replaying a committed ticket skips verifyEligible completely.
            const replayed = yield* issueAdminCredit({
              ...credit,
              ticket: "elig-1",
              playerId: uncommittedPlayer,
              verifyEligible: Effect.gen(function* () {
                checks++;
                return yield* Effect.fail({ _tag: "ShouldNotRun" as const });
              }),
            });
            expect(replayed).toEqual(receipt);
            expect(checks).toBe(2);
          }).pipe(Effect.provide(bunSqlClientLayer({ url }))),
        );
      }));

    test("new transfers reject invalid input and lookahead corruption stays isolated to page 2", () =>
      withAdminTestDatabase(pg, "credit", async (url) => {
        let now = 1700000000000;
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* upgrade;
            const sql = yield* SqlClient.SqlClient;

            // Untrimmed currency rejected on account creation and transfer.
            for (const currency of [" gold", "gold "]) {
              expect(
                (yield* Effect.flip(createLedgerAccount({ accountId: "bad-cur", currency })))._tag,
              ).toBe("LedgerValidationError");
              expect(
                (yield* Effect.flip(
                  postTransfer({
                    idempotencyKey: "bad-cur-" + currency,
                    currency,
                    kind: "game.reward",
                    legs: [
                      { accountId: credit.fundingAccountId, amount: -1n },
                      { accountId: credit.accountId, amount: 1n },
                    ],
                  }),
                ))._tag,
              ).toBe("LedgerValidationError");
            }

            // Empty or whitespace-only custom txId rejected by postTransfer.
            for (const txId of ["", "   ", "\t\n"]) {
              const err = yield* Effect.flip(
                postTransfer({
                  txId,
                  idempotencyKey: "bad-tx-" + txId.length,
                  currency: "gold",
                  kind: "game.reward",
                  legs: [
                    { accountId: credit.fundingAccountId, amount: -1n },
                    { accountId: credit.accountId, amount: 1n },
                  ],
                }),
              );
              expect(err._tag).toBe("LedgerValidationError");
            }

            // The invalid timestamp must land exactly in the lookahead slot of both histories.
            yield* sql`
              INSERT INTO ledger_transactions (tx_id, idempotency_key, currency, kind, created_at_ms)
              VALUES ('corrupt-tx', 'corrupt-key', 'gold', 'game.legacy', 0)
            `;
            yield* sql`
              INSERT INTO ledger_entries (entry_id, tx_id, account_id, seq, amount, balance_after, created_at_ms)
              VALUES ('corrupt-tx:0', 'corrupt-tx', ${credit.accountId}, 0, 1, 8, 0)
            `;
            yield* sql`
              INSERT INTO admin_credit_receipts (target, ticket, player_id, operator_id, currency, amount, reason, tx_id, balance_after, created_at_ms)
              VALUES (${credit.target}, 'corrupt-ticket', ${credit.playerId}, ${credit.operatorId}, 'gold', 1, 'legacy', 'corrupt-tx', 8, 0)
            `;

            for (let i = 0; i < 25; i++) {
              now += 1;
              yield* issueAdminCredit({ ...credit, ticket: `p-${i}`, amount: "1" });
            }

            // Page 1 of admin credits (25 valid items) succeeds despite corrupt 26th row; page 2 fails closed.
            const auditPage1 = yield* listAdminCredits(credit);
            expect(auditPage1.items).toHaveLength(25);
            expect(auditPage1.nextCursor).toBeDefined();
            expect(
              (yield* Effect.flip(listAdminCredits({ ...credit, cursor: auditPage1.nextCursor })))
                ._tag,
            ).toBe("AdminCreditStorageError");

            const ledgerPage1 = yield* listLedgerEntries(credit);
            expect(ledgerPage1.items).toHaveLength(25);
            expect(ledgerPage1.nextCursor).toBeDefined();
            expect(
              (yield* Effect.flip(listLedgerEntries({ ...credit, cursor: ledgerPage1.nextCursor })))
                ._tag,
            ).toBe("AdminCreditStorageError");

            // Also verify game transfers themselves are readable cleanly when not sharing a page with a corrupt row.
            const cleanAccount = "clean-game-wallet";
            yield* createLedgerAccount({ accountId: cleanAccount, currency: "gold" });
            const cleanAuto = yield* postTransfer({
              idempotencyKey: "clean-auto",
              currency: "gold",
              kind: "game.reward",
              legs: [
                { accountId: credit.fundingAccountId, amount: -4n },
                { accountId: cleanAccount, amount: 4n },
              ],
            });
            // Equal timestamps sort by entry ID, and the first transfer has a random ID.
            now += 1;
            const cleanCustom = yield* postTransfer({
              txId: "clean-custom-tx",
              idempotencyKey: "clean-custom",
              currency: "gold",
              kind: "game.reward",
              legs: [
                { accountId: credit.fundingAccountId, amount: -6n },
                { accountId: cleanAccount, amount: 6n },
              ],
            });
            const cleanPage = yield* listLedgerEntries({ ...credit, accountId: cleanAccount });
            expect(cleanPage.nextCursor).toBeUndefined();
            expect(cleanPage.items.map((item) => item.txId)).toEqual([
              cleanCustom.txId,
              cleanAuto.txId,
            ]);
            expect(cleanPage.items[0]).toMatchObject({
              id: "clean-custom-tx:1",
              txId: "clean-custom-tx",
              kind: "game.reward",
              currency: "gold",
              amount: "6",
              balanceAfter: "10",
            });
            expect(cleanAuto.txId.length).toBeGreaterThan(0);
          }).pipe(Effect.provide(bunSqlClientLayer({ url, testDbNowMs: () => now }))),
        );
      }));
  });
}
