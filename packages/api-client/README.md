# `@takten/api-client`

Typed Effect `HttpApi` client over `@takten/platform`'s `httpSend` abstraction, supporting Web, WeChat Mini Game, Douyin Mini Game, and headless targets.

## Entry Points

- `@takten/api-client` — `createApiClient` and client request/response types.
- `@takten/api-client/admin` — Portable operator contracts and shared input schemas.
- `@takten/api-client/web` — Promise calls bound to the selected admin contract.
- `@takten/api-client/rpc` — Typed RPC endpoint helpers.
- `@takten/api-client/rpc/virtual` — Virtual/in-memory transport helpers for tests and local runs.
- `@takten/api-client/split` — Client/server split contract helpers.
- `@takten/api-client/rooms` — Regional discovery, sessions, tickets, recovery and results.

## Connect to a regional room

Declare `server.regions` in `takten.json`. Each entry supplies a unique `region`, one HTTPS `apiOrigin` and a nonempty list of WSS `allowedRoomOrigins`. Use bare origins without paths, credentials, queries or fragments. Record the approved HTTPS and WSS origins separately in `registration.wechat` and `registration.douyin` using the `https` and `wss` arrays. Each host needs its own approval and a device check for binary frames and subprotocol selection.

Import `roomManifest` from `@project/rooms` and yield `makeRoomDirectory(roomManifest, region)` with the current Platform. Call `discover()` for capacity, `login(credentials)` for a session and `open(request, active)` inside the player's Scope. Keep the same request ID for retries. On resume, pass the last accepted ticket as the active fence. The client uses Effect's host codec and exact encoded paths on hosts without URL globals. The Web development host supplies its bound loopback origin.

The platform dialer requires `takten.v1` and offers the ticket in the protocol list. Supply `allowedRoomOrigins` for the split dialer. The room adapter rejects pre-open gameplay and emits a single connect after negotiation. Wrap the entire attempt, including activation, in `roomRecovery`. Effect owns the attempt scopes and retry schedule. A generic reconnecting socket would replay queued application data and cannot validate room seats, ticket generations or baseline activation.

Construct `roomRecovery(attempt, deadlineMs)` once per intent. The attempt opens a candidate, sends Hello and waits for an installed baseline and scheduled start. The returned Effect shares concurrent attempts and applies one retry schedule until the absolute deadline. Close the owning Scope on leave or region change. Use `result(matchId)` to retrieve the authenticated player's outcome after closure.

## Choose an admin contract

Use the same contract in the host, the browser entry and the OpenAPI export. Each built-in group already has the `/api/admin` prefix and requires `AdminAuth`. The host supplies that middleware and verifies the operator, target, permissions and session context.

| Group          | Operations                                     | Access                                                                                                                                       |
| -------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `SessionGroup` | `session.get`                                  | Verified operator                                                                                                                            |
| `PlayersGroup` | `players.get`                                  | `players.read`                                                                                                                               |
| `WalletGroup`  | `wallet.get`, `wallet.entries`                 | `wallet.read`                                                                                                                                |
| `CreditsGroup` | `credits.issue`, `credits.get`, `credits.list` | Issue requires `credits.issue` and player, wallet and receipt read access. Lookup requires `credits.read` and history requires `audit.read`. |
| `RolesGroup`   | `roles.list`, `roles.create`, `roles.update`   | Built-in `admin` with `roles.manage`                                                                                                         |

Use `ReadOnlyAdminApi` for session discovery and player lookup. The built-in `AdminApi` adds wallets and credits. The starter also selects `RolesGroup`, equivalent to `AdminApi.add(RolesGroup)`. A game can add a group with its own schemas, `.middleware(AdminAuth)`, `.prefix("/api/admin")` and matching server policy. Keep the selected contract in `admin/api/src/contract.ts`.

```ts
import { ReadOnlyAdminApi } from "@takten/api-client/admin";

export const AdminApi = ReadOnlyAdminApi;
```

Bind execution once in the browser tool entry at `admin/api/src/index.ts`.

```ts
import { makeAdminClient, type AdminError as ProjectError } from "@takten/api-client/web";
import { Effect } from "effect";
import { AdminApi } from "./contract.js";

export const { connectAdmin, isAdminError } = makeAdminClient(AdminApi, Effect.runPromiseExit);
export type AdminError = ProjectError<typeof AdminApi>;
```

Call the public package from the console or any browser application. `connectAdmin({ signal })` discovers the same-origin session. The returned `session` contains `operatorId`, `target`, `permissions` and the opaque `context` (a non-empty printable ASCII token without whitespace matching `^[!-~]+$`). Keep this client in memory. Each subsequent call carries its own session's `X-Admin-Context` header.

```ts
import { connectAdmin, isAdminError } from "@project/admin-api";

export async function lookup(playerId: string, signal: AbortSignal) {
  const admin = await connectAdmin({ signal });
  try {
    return await admin.players.get({ params: { playerId } }, { signal });
  } catch (error) {
    if (isAdminError(error) && error._tag === "PlayerNotFound") return undefined;
    throw error;
  }
}
```

IDs, balances, wallet versions and amounts are strings, including values such as `"9007199254740993"`. Use `query: {}` for the first entries or audit page, then `query: { cursor: page.nextCursor }` when a cursor exists. Each call accepts `timeoutMs` in the request (default 15,000) and a separate optional `{ signal }`.

For credits, decode the draft with `CreditInput` before review. The ticket starts with an ASCII letter or digit and accepts letters, digits, dots, underscores and hyphens up to 128 characters. Use a positive decimal amount without leading zeros, at most `9223372036854775807`. The host sets the currency and business limit. The schema trims the reason and requires 1–512 UTF-16 code units. Pass the reviewed fields as `payload` to `credits.issue({ params: { playerId }, payload })`.

## Manage roles

With `RolesGroup` enabled on both sides, the built-in administrator can manage roles for the session target. Sessions resolved by the role service include the optional `roleId` and `roleName` fields. The host controls assignments.

```ts
const { roles, permissions } = await admin.roles.list();
const role = await admin.roles.create({
  payload: { name: "Player lookup", permissions: ["players.read"] },
});
const updated = await admin.roles.update({
  params: { roleId: role.id },
  payload: {
    name: "Wallet lookup",
    permissions: ["players.read", "wallet.read"],
    version: role.version,
  },
});
```

Each catalog entry provides an `id`, `label`, `assignable` flag and `requires` list. Submit the full set of grant IDs, including prerequisites. Use the exported `RoleInput` schema to validate a draft name. Both writes return an `AdminRole` with a stable `id`, `name`, `builtIn`, `permissions` and numeric `version`. Edit only custom roles. After a version conflict or an uncertain write, reload the list before deciding what to submit.

## Handle Promise rejections

Narrow a caught value with the project's `isAdminError` before reading its `_tag`. The guard recognizes the original SDK rejection. Project-defined errors retain their declared tag and any public `code`, `field` and `path` fields. For `HttpApiSchema.WithHeaders` errors the SDK reads these fields from the body and discards the response headers. Keep diagnostic fields free of private inputs.

| Tag                                         | Meaning                                                                                                                                                          |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Unauthorized`, `Forbidden`, `StaleContext` | Retire the client and protected data, then verify the session again.                                                                                             |
| `PlayerNotFound`, `ReceiptNotFound`         | The requested player or committed receipt is unavailable to this operator.                                                                                       |
| `InvalidRequest`, `InvalidCredit`           | Check the optional request `path` or credit `code` and optional `field`.                                                                                         |
| `TicketConflict`                            | A different intent already used this ticket.                                                                                                                     |
| `RoleConflict` (409)                        | `code` is `name` for a duplicate or `version` for a concurrent edit.                                                                                             |
| `InvalidRole` (422)                         | `code` identifies an invalid or reserved `name`, invalid `permissions`, missing prerequisites (`requires`), an immutable `builtIn` role or an invalid `version`. |
| `RoleNotFound` (404)                        | The requested custom role is absent from this target.                                                                                                            |
| `ServiceUnavailable`                        | The host could not complete the operation reliably.                                                                                                              |
| `Cancelled`, `Timeout`, `NetworkError`      | The caller aborted, the deadline elapsed or the transport failed.                                                                                                |
| `HttpError`                                 | An unexpected HTTP failure exposes only `status`.                                                                                                                |
| `DecodeError`                               | Request encoding or response decoding failed. Inspect `phase` and the optional field `path`.                                                                     |
| `InternalError`                             | The client encountered an internal failure.                                                                                                                      |

The SDK sends each write once and rejects redirects. After a lost or unreadable reply, check `credits.get({ params: { ticket } })` before deciding whether to repeat the original intent. A missing receipt can mean the first write is still in progress.
