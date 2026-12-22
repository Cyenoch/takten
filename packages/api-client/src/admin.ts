import { Context, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware } from "effect/http-api";

export const AdminSession = Schema.Struct({
  operatorId: Schema.NonEmptyString,
  target: Schema.NonEmptyString,
  roleId: Schema.optionalKey(Schema.NonEmptyString),
  roleName: Schema.optionalKey(Schema.NonEmptyString),
  permissions: Schema.Array(Schema.String),
  context: Schema.String.check(Schema.isPattern(/^[!-~]+$/u)).annotateKey({
    description:
      "Opaque printable ASCII token without whitespace for lossless X-Admin-Context HTTP transport.",
  }),
});
export type AdminSession = typeof AdminSession.Type;

export class CurrentOperator extends Context.Service<CurrentOperator, AdminSession>()(
  "@takten/api-client/admin/CurrentOperator",
) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  {},
  { httpApiStatus: 401 },
) {}
export class Forbidden extends Schema.TaggedError<Forbidden>()(
  "Forbidden",
  {},
  { httpApiStatus: 403 },
) {}
export class StaleContext extends Schema.TaggedError<StaleContext>()(
  "StaleContext",
  {},
  { httpApiStatus: 409 },
) {}
export class ServiceUnavailable extends Schema.TaggedError<ServiceUnavailable>()(
  "ServiceUnavailable",
  {},
  { httpApiStatus: 503 },
) {}
export class PlayerNotFound extends Schema.TaggedError<PlayerNotFound>()(
  "PlayerNotFound",
  {},
  { httpApiStatus: 404 },
) {}
export class ReceiptNotFound extends Schema.TaggedError<ReceiptNotFound>()(
  "ReceiptNotFound",
  {},
  { httpApiStatus: 404 },
) {}
export class TicketConflict extends Schema.TaggedError<TicketConflict>()(
  "TicketConflict",
  {},
  { httpApiStatus: 409 },
) {}
export class RoleConflict extends Schema.TaggedError<RoleConflict>()(
  "RoleConflict",
  { code: Schema.Literals(["name", "version"]) },
  { httpApiStatus: 409 },
) {}
export class InvalidRole extends Schema.TaggedError<InvalidRole>()(
  "InvalidRole",
  { code: Schema.Literals(["name", "permissions", "requires", "builtIn", "version"]) },
  { httpApiStatus: 422 },
) {}
export class RoleNotFound extends Schema.TaggedError<RoleNotFound>()(
  "RoleNotFound",
  {},
  { httpApiStatus: 404 },
) {}
export class InvalidCredit extends Schema.TaggedError<InvalidCredit>()(
  "InvalidCredit",
  {
    code: Schema.String,
    field: Schema.optionalKey(Schema.String),
  },
  { httpApiStatus: 422 },
) {}
export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()(
  "InvalidRequest",
  {
    path: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
  },
  { httpApiStatus: 400 },
) {}

export class AdminAuth extends HttpApiMiddleware.Service<
  AdminAuth,
  { provides: CurrentOperator }
>()("@takten/api-client/admin/AdminAuth", {
  error: [Unauthorized, Forbidden, StaleContext, InvalidRequest, ServiceUnavailable],
}) {}

const PlayerParams = { playerId: Schema.NonEmptyString };
const PageQuery = { cursor: Schema.optionalKey(Schema.NonEmptyString) };
const NonBlank = Schema.String.check(Schema.isPattern(/\S/u));
const IntegerText = Schema.String.check(Schema.isPattern(/^(?:0|-?[1-9][0-9]*)$/u));
const Ticket = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));

export const Player = Schema.Struct({ id: PlayerParams.playerId, name: Schema.String });
export type Player = typeof Player.Type;
export const Wallet = Schema.Struct({
  currency: NonBlank,
  balance: IntegerText,
  version: Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u)),
});
export type Wallet = typeof Wallet.Type;
export const LedgerEntry = Schema.Struct({
  id: Schema.NonEmptyString,
  // Older games could supply any string as a transaction ID, including "".
  txId: Schema.String,
  kind: NonBlank,
  currency: NonBlank,
  amount: IntegerText,
  balanceAfter: IntegerText,
  createdAtMs: Schema.Natural,
});
export type LedgerEntry = typeof LedgerEntry.Type;

export const CreditInput = Schema.Struct({
  ticket: Ticket,
  currency: Schema.NonEmptyString.check(Schema.isTrimmed()),
  amount: Schema.String.check(
    Schema.isPattern(/^[1-9][0-9]{0,18}$/u),
    Schema.makeFilter((text: string) => text.length < 19 || text <= "9223372036854775807", {
      expected: "a positive signed 64-bit integer",
    }),
  ).annotateKey({ description: "A positive whole number up to 9223372036854775807." }),
  reason: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(512)),
});
export type CreditInput = typeof CreditInput.Type;

export const CreditReceipt = Schema.Struct({
  ...CreditInput.fields,
  ...PlayerParams,
  operatorId: AdminSession.fields.operatorId,
  target: AdminSession.fields.target,
  txId: NonBlank,
  balanceAfter: IntegerText,
  createdAtMs: LedgerEntry.fields.createdAtMs,
});
export type CreditReceipt = typeof CreditReceipt.Type;

// Keep semantic validation in the handler so callers receive the declared InvalidRole code.
const RolePayload = /* @__PURE__ */ Schema.Struct({
  name: Schema.String,
  permissions: AdminSession.fields.permissions,
});
export const RoleInput = /* @__PURE__ */ Schema.Struct({
  ...RolePayload.fields,
  name: Schema.Trim.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(80),
    Schema.makeFilter(
      (value: string) => !/[\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(value),
    ),
  ),
});
export type RoleInput = typeof RoleInput.Type;
export const AdminRole = /* @__PURE__ */ Schema.Struct({
  ...RoleInput.fields,
  id: Schema.NonEmptyString,
  builtIn: Schema.Boolean,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type AdminRole = typeof AdminRole.Type;

const prefix = "/api/admin";
export const SessionGroup = HttpApiGroup.make("session")
  .add(HttpApiEndpoint.get("get", "/session", { success: AdminSession }))
  .middleware(AdminAuth)
  .prefix(prefix);

export const PlayersGroup = HttpApiGroup.make("players")
  .add(
    HttpApiEndpoint.get("get", "/players/:playerId", {
      params: PlayerParams,
      success: Player,
      error: PlayerNotFound,
    }),
  )
  .middleware(AdminAuth)
  .prefix(prefix);

export const WalletGroup = /* @__PURE__ */ HttpApiGroup.make("wallet")
  .add(
    HttpApiEndpoint.get("get", "/players/:playerId/wallet", {
      params: PlayerParams,
      success: Wallet,
      error: PlayerNotFound,
    }),
    HttpApiEndpoint.get("entries", "/players/:playerId/entries", {
      params: PlayerParams,
      query: PageQuery,
      error: PlayerNotFound,
      success: Schema.Struct({
        items: Schema.Array(LedgerEntry),
        nextCursor: Schema.optionalKey(Schema.String),
      }),
    }),
  )
  .middleware(AdminAuth)
  .prefix(prefix);

export const CreditsGroup = /* @__PURE__ */ HttpApiGroup.make("credits")
  .add(
    HttpApiEndpoint.post("issue", "/players/:playerId/credits", {
      params: PlayerParams,
      payload: CreditInput,
      success: CreditReceipt,
      error: [PlayerNotFound, TicketConflict, InvalidCredit],
    }),
    HttpApiEndpoint.get("get", "/credits/:ticket", {
      params: { ticket: Ticket },
      success: CreditReceipt,
      error: ReceiptNotFound,
    }),
    HttpApiEndpoint.get("list", "/players/:playerId/credits", {
      params: PlayerParams,
      query: PageQuery,
      error: PlayerNotFound,
      success: Schema.Struct({
        items: Schema.Array(CreditReceipt),
        nextCursor: Schema.optionalKey(Schema.String),
      }),
    }),
  )
  .middleware(AdminAuth)
  .prefix(prefix);

export const RolesGroup = /* @__PURE__ */ HttpApiGroup.make("roles")
  .add(
    HttpApiEndpoint.get("list", "/roles", {
      success: Schema.Struct({
        roles: Schema.Array(AdminRole),
        permissions: Schema.Array(
          Schema.Struct({
            id: Schema.NonEmptyString,
            label: Schema.NonEmptyString,
            assignable: Schema.Boolean,
            requires: AdminSession.fields.permissions,
          }),
        ),
      }),
    }),
    HttpApiEndpoint.post("create", "/roles", {
      payload: RolePayload,
      success: AdminRole,
      error: [RoleConflict, InvalidRole],
    }),
    HttpApiEndpoint.put("update", "/roles/:roleId", {
      params: { roleId: AdminRole.fields.id },
      payload: Schema.Struct({ ...RolePayload.fields, version: Schema.Number }),
      success: AdminRole,
      error: [RoleConflict, InvalidRole, RoleNotFound],
    }),
  )
  .middleware(AdminAuth)
  .prefix(prefix);

export const ReadOnlyAdminApi = HttpApi.make("AdminApi").add(SessionGroup, PlayersGroup);
export const AdminApi = /* @__PURE__ */ ReadOnlyAdminApi.add(WalletGroup, CreditsGroup);

/** Check the same transport contract when mounting a group and when exporting a client. */
export function validateAdminEndpoint(group: HttpApiGroup.Top, endpoint: HttpApiEndpoint.Top) {
  const operation = group.identifier + "." + endpoint.identifier;
  if (
    !endpoint.path.startsWith("/api/admin/") ||
    !Array.from(endpoint.middlewares).some((key) => key.key === AdminAuth.key)
  ) {
    throw new Error(operation + " must use /api/admin/ and AdminAuth");
  }
  if (endpoint.method !== "GET" && endpoint.method !== "HEAD") {
    for (const [mediaType, { encoding }] of endpoint.payload) {
      if (encoding._tag !== "Json" || mediaType !== "application/json") {
        throw new Error(
          `${operation} requires application/json for writes, received ${mediaType} (${encoding._tag})`,
        );
      }
    }
  }
  return operation;
}
