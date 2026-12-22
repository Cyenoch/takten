import {
  CreditsGroup,
  CurrentOperator,
  InvalidCredit,
  InvalidRequest,
  ReceiptNotFound,
  ServiceUnavailable,
  TicketConflict,
  WalletGroup,
} from "@takten/api-client/admin";
import { Effect, Layer } from "effect";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";

import { MAX_PG_BIGINT, TaktenDbMeta, getAccountBalance } from "../db";
import {
  type AdminCreditError,
  InvalidHistoryCursorError,
  getAdminCredit,
  issueAdminCredit,
  listAdminCredits,
  listLedgerEntries,
} from "../db/adminCredit";
import { authLayer, checkPlayerAccess, protectedApi, readPlayer } from "./auth";
import type { AdminOptions, AdminWallet } from "./options";
import { issueRequirements } from "./roles";

const api = protectedApi(HttpApi.make("AdminWallet").add(WalletGroup, CreditsGroup));
const grants: Readonly<Record<string, readonly string[]>> = {
  "wallet.get": ["wallet.read"],
  "wallet.entries": ["wallet.read"],
  "credits.issue": ["credits.issue", ...issueRequirements],
  "credits.get": ["credits.read"],
  "credits.list": ["audit.read"],
};

function creditError(error: AdminCreditError) {
  switch (error._tag) {
    case "AdminCreditConflictError":
      return new TicketConflict();
    case "AdminCreditInvalidInputError":
      return new InvalidCredit({ code: "invalid", field: error.field });
    case "LedgerCurrencyMismatchError":
      return new InvalidCredit({ code: "currency", field: "currency" });
    case "LedgerInsufficientFundsError":
      return new InvalidCredit({ code: "insufficient_funds", field: "amount" });
    case "LedgerOverflowError":
      return new InvalidCredit({ code: "overflow", field: "amount" });
    case "LedgerAccountNotFoundError":
      return new InvalidCredit({ code: "account_unavailable" });
    default:
      return new ServiceUnavailable();
  }
}

function historyError(error: unknown) {
  return error instanceof InvalidHistoryCursorError
    ? new InvalidRequest({ path: ["cursor"] })
    : new ServiceUnavailable();
}

export function walletLayer<R>(options: AdminOptions<R>, wallet: AdminWallet) {
  const { target } = options;
  const { accountId, fundingAccountId, currency, maxAmount } = wallet;
  if (typeof accountId !== "function" || !fundingAccountId?.trim() || !currency?.trim()) {
    throw new Error("Admin wallet requires accountId, fundingAccountId and currency");
  }
  if (typeof maxAmount !== "bigint" || maxAmount < 1n || maxAmount > MAX_PG_BIGINT) {
    throw new Error("Admin wallet maxAmount must be a positive signed 64-bit integer");
  }
  const auth = authLayer(options, api, (group, endpoint) => grants[group + "." + endpoint]);
  return Layer.unwrap(
    Effect.gen(function* () {
      const services = yield* Effect.context<R | SqlClient.SqlClient | TaktenDbMeta>();
      const meta = yield* TaktenDbMeta;
      if (!meta.supportsInteractiveTransactions) {
        return yield* Effect.die(new Error("Admin credits require interactive SQL transactions"));
      }
      const sql = yield* SqlClient.SqlClient;
      yield* sql`SELECT 1 FROM admin_credit_receipts, ledger_transactions, ledger_entries WHERE 1 = 0`.pipe(
        Effect.catch(() =>
          Effect.die(new Error("Admin credits require the ledger and admin credit migrations")),
        ),
      );
      const funding = yield* getAccountBalance(fundingAccountId).pipe(
        Effect.catch(() => Effect.die(new Error("Admin funding account is unavailable"))),
      );
      if (funding.currency !== currency) {
        return yield* Effect.die(
          new Error("Admin funding account currency does not match wallet.currency"),
        );
      }

      const player = (playerId: string) =>
        readPlayer(options, playerId).pipe(Effect.provideContext(services));
      const receipt = (ticket: string) =>
        getAdminCredit({ target, ticket }).pipe(
          Effect.provideContext(services),
          Effect.mapError(() => new ServiceUnavailable()),
        );

      const wallets = HttpApiBuilder.group(api, "wallet", (handlers) =>
        handlers
          .handle("get", ({ params: { playerId } }) =>
            Effect.gen(function* () {
              yield* player(playerId);
              const row = yield* getAccountBalance(accountId(playerId)).pipe(
                Effect.provideContext(services),
                Effect.mapError(() => new ServiceUnavailable()),
              );
              if (row.currency !== currency) return yield* new ServiceUnavailable();
              return { currency, balance: String(row.balance), version: String(row.version) };
            }),
          )
          .handle("entries", ({ params: { playerId }, query }) =>
            Effect.gen(function* () {
              yield* player(playerId);
              return yield* listLedgerEntries({
                target,
                playerId,
                accountId: accountId(playerId),
                cursor: query.cursor,
              }).pipe(Effect.provideContext(services), Effect.mapError(historyError));
            }),
          ),
      );
      const credits = HttpApiBuilder.group(api, "credits", (handlers) =>
        handlers
          .handle("issue", ({ params: { playerId }, payload }) =>
            Effect.gen(function* () {
              const { operatorId } = yield* CurrentOperator;
              // Eligibility runs inside the credit transaction after claiming a new ticket,
              // so replays of committed tickets still succeed and failures roll back the claim.
              return yield* issueAdminCredit({
                ...payload,
                target,
                playerId,
                operatorId,
                accountId: accountId(playerId),
                fundingAccountId,
                allowedCurrency: currency,
                maxAmount,
                verifyEligible: readPlayer(options, playerId).pipe(Effect.asVoid),
              }).pipe(
                Effect.provideContext(services),
                Effect.mapError((error) =>
                  error._tag === "PlayerNotFound" || error._tag === "ServiceUnavailable"
                    ? error
                    : creditError(error),
                ),
              );
            }),
          )
          .handle("get", ({ params }) =>
            Effect.gen(function* () {
              const operator = yield* CurrentOperator;
              const found = yield* receipt(params.ticket);
              if (!found) return yield* new ReceiptNotFound();
              yield* checkPlayerAccess(options, operator, "credits.read", found.playerId).pipe(
                Effect.provideContext(services),
              );
              return found;
            }),
          )
          .handle("list", ({ params: { playerId }, query }) =>
            Effect.gen(function* () {
              yield* player(playerId);
              return yield* listAdminCredits({ target, playerId, cursor: query.cursor }).pipe(
                Effect.provideContext(services),
                Effect.mapError(historyError),
              );
            }),
          ),
      );
      return HttpApiBuilder.layer(api).pipe(Layer.provide([wallets, credits]), Layer.provide(auth));
    }),
  );
}
