# Design

## Context

`packages/api-client/src/split/u64.ts` defines the ticket response schema and exact positive 64-bit integers. `split/failover.ts` validates active fences and opens a platform transport. `packages/server/src/tickets.ts` signs and consumes tickets. The fullstack starter implements its own host, port, IPv4 and IPv6 parsing. The listener's `wsUrl` describes its local address, which can differ from the public room origin.

## Goals / Non-Goals

One selected region owns authentication, capacity, player reservations, tickets and results. The first game ships only the `cn` configuration. A region name in the type system does not provision a deployment. Split owner election, process boot, seat promotion and game rules stay with their existing owners.

## Decisions

### A portable directory over the shared HTTP contract

Add a portable `@takten/api-client/rooms` entry for these schemas and operations. The project's shared HttpApi mounts the room groups, its session endpoints and its own result type. Use the existing split structures at the boundary. The server implements handlers through `@takten/server/auth` and the manager-backed `MatchDirectory` in `serve-bundled-room-games`.

```ts
import type { Effect, Scope } from "effect";
import type { Platform } from "@takten/platform";
import type {
  SplitJoinTicketInfo,
  SplitJoinTicketWire,
  SplitNetTransport,
  SplitRoomFence,
} from "@takten/api-client/split";

export type Region = "cn" | "global";

export interface RegionConfig {
  readonly region: Region;
  readonly apiOrigin: string;
  readonly allowedRoomOrigins: readonly [string, ...string[]];
}

export type RegionStatus =
  | { readonly state: "ready"; readonly region: Region; readonly route: string }
  | { readonly state: "draining" | "full" | "offline"; readonly region: Region };

export type JoinRequest =
  | { readonly kind: "match"; readonly requestId: string; readonly build: string }
  | { readonly kind: "resume"; readonly roomId: string; readonly roomIncarnation: string };

export type JoinResponse = SplitJoinTicketWire & {
  readonly region: Region;
  readonly expiresAtMs: number;
  readonly acceptedProtocol: "takten.v1";
};

export type RegionalTicket = SplitJoinTicketInfo &
  Pick<JoinResponse, "region" | "expiresAtMs" | "acceptedProtocol">;

export interface AdmittedRoom {
  readonly ticket: RegionalTicket;
  readonly transport: SplitNetTransport;
}

export type RoomFailure =
  | { readonly _tag: "Unavailable"; readonly retryAfterMs: number }
  | { readonly _tag: "Denied"; readonly reason: "session" | "region" | "version" | "expired" }
  | { readonly _tag: "Closed"; readonly roomId: string }
  | { readonly _tag: "Connection"; readonly stage: "http" | "upgrade" | "hello" | "baseline" };

export interface RoomDirectory {
  readonly region: RegionConfig;
  discover(): Effect.Effect<RegionStatus, RoomFailure>;
  open(
    request: JoinRequest,
    active: SplitRoomFence | undefined,
  ): Effect.Effect<AdmittedRoom, RoomFailure, Platform | Scope.Scope>;
}
```

Capture the platform HTTP service at directory construction for `discover`. `open` acquires one candidate transport in the caller's scope. Provide the shared directory through the existing `makeApiClient` binding and `Platform.httpSend`. Use `Schema.TaggedError` for HTTP failures. The type `JoinResponse` describes the encoded JSON. Derive the decoded form from `SplitJoinTicketResponseSchema` with matching region, expiry and selected protocol fields. Decode each value once. A decoded `bigint` must never pass through a wire-string decoder again.

Use the same canonical decimal schema and encoder for `fenceEpoch` and `ownerGen` on both sides. Accept only strings in `1…18446744073709551615` with no leading zero, whitespace, sign, exponent or decimal point. Reuse this pure conversion in `packages/server/src/u64Codec.ts` through the existing API-client dependency. Retain server field errors and the separate signed PostgreSQL bound. Check `SplitNetTransport` and `SplitRoomFence` against net's transport and fence with type-only assignments in the consuming game. API client takes no net runtime dependency.

### Freeze the public address set

`@takten/tools-host` owns the optional `server.regions` list in `takten.json` and existing normalized API and WS prefixes. `@takten/build` compiles the selected nonempty region set for each participating target from one captured revision. Each entry has one canonical HTTPS API origin and a nonempty set of WSS origins. Use the host URL implementation once in tools and server config, checking raw components before normalization. Reject credentials, paths, trailing slash, query, fragment, malformed ports, controls, wildcards, duplicate regions and canonical duplicates. Reject any ambiguous mapping between regions. Store canonical origins, including explicit nondefault ports. Report the region, target, file and field via `takten check` and MCP `check`. Preserve the budget audit's revision, target and publication semantics.

The public runtime manifest carries only the selected region entries, normalized prefixes and public route identifiers. Server `REGION`, `API_ORIGIN` and `ROOM_ORIGIN` must agree with it. `CLIENT_ORIGIN` selects the allowed Web application. In production, compose a complete URL from a selected origin, configured WS prefix, one encoded region-prefixed room ID segment and `/ws`. Compare the returned URL byte for byte against those candidates for the expected room. Reject path aliases and cross-region fallback. A discovery route can only select an already trusted entry. Never follow a ticket or authenticated API redirect to another origin.

Web uses the manifest for regional play. WeChat and Douyin use exact manifest comparisons even without a global URL implementation and require separately registered HTTPS and WSS domains. Check configured registration evidence and mark actual approval and negotiated protocols unverified until exercised on each host. Preserve same-origin Web API use for the standalone starter and explicit headless test origins. Only a scoped loopback dev/test launch may substitute local HTTP and WS origins. Select the public dev proxy address from the bound tool listener.

### Reserve once and issue fresh tickets

| Endpoint under the configured API prefix    | Contract                                                                                                                                                              |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /regions`                              | Report readiness, drain or capacity for the selected region and a known route identifier.                                                                             |
| `POST /session` and `POST /session/refresh` | Use an explicitly enabled Web guest policy or configured platform code login. Rotate the regional session through existing auth services.                             |
| `POST /matches`                             | Use the authenticated principal, request ID and protocol build identity. Reserve one waiting place or create one room atomically under the manager's capacity policy. |
| `POST /rooms/{roomId}/resume`               | Recheck the subject, exact incarnation, original owner, roster, seat and remaining grace.                                                                             |
| `GET /matches/{matchId}/result`             | Authorize the player's own durable result, including after room closure. Bound a pending result by the settlement window.                                             |

Scope a match request by region, authenticated player and request ID. Concurrent identical calls select one reservation and issue fresh single-use tokens. Reject changed intent under that key. Share capacity with the pending admission path in `commit-authenticated-room-seats`. A reservation is converted exactly once or released on cancellation, setup failure, lock or expiry after 30 seconds. Retried requests cannot extend it or create a second room after commitment. Serialize concurrent admission with the existing manager state transitions. The game owns result content, keyed once by match and player through the existing SQL and migration path.

Use `issueJoinTicket` and `createTicketAuthority`. Limit the default 30-second ticket lifetime to the remaining reservation or resume window. Bind the authenticated subject and role, region-prefixed room ID, instance, incarnation, match, fence, owner and owner generation. Treat `connectionGen` at issuance as a preview. Only committed promotion assigns control. Reject unbound tickets in this profile. Validate an actual WS Upgrade, allowed origin, full route and the offered `ticket.<token>` and `takten.v1` subprotocols before consuming the ticket. Select only `takten.v1`. Disallow query tickets and ambiguous protocol lists. A failed upgrade releases pending capacity and requires a fresh token. The seat change owns promotion after Hello.

### One scoped retry budget

Use a single in-flight admission operation per player and intended room. The owner in `bound-room-transport-and-recovery` calls `open` for each attempt and carries one absolute deadline through HTTP, Upgrade, Hello and baseline installation. Its connection scope survives success. Close failed candidates and their listeners before retrying. Keep a live connection during `switchTransport` until Welcome succeeds. Use `reconnect` only from lost. A new Welcome permits loading. Only the matching baseline and start permit play. Never layer the split failover retry loop or input-session reconnect helper over this operation.

On a transient loss, try immediately, then after 250, 500, 1,000 and 2,000 ms, continuing at two seconds with bounded jitter inside remaining grace. Honor a longer server delay within that deadline. Refresh once on 401 through a shared session refresh. Reject 403 identity or region and 409 version or incarnation conflicts. Return closure on 410. Handle 429 or 503 as bounded unavailability. Keep transport, HTTP status and decoding diagnostics distinct with stage and field context. Allow retries only for these idempotent reservation and resume semantics. Leaving, cancelling or switching region interrupts the budget and invalidates late results.

### Process-only configuration and runtime boundary

Use Effect 4.2.0 Config and `Config.Redacted` for credentials, Schema at HTTP and configuration boundaries, Layer and Scope for service lifetimes and Schedule for bounded retries. Validate separate regional ticket and access-token secrets of at least 32 bytes, reject placeholders, predictable values and shared keys, require the active access key ID and validate enabled provider pairs. A partial pair fails. Disabled providers require no credentials. Preserve existing starter ticket validation and explicit empty-value failures. Keep operator and player authority separate.

Use exact Web Origin checks, allow only required GET, POST and OPTIONS requests and Authorization and Content-Type headers, set `Vary: Origin` and no-store, and enforce the existing request limits. Qualify the platform-specific Origin policy before enabling a mini-game host. Always require the ticket. Omit raw identifiers, tickets, cookies, authorization, subprotocol headers and credentials from logs and tool reports. Keep Bun, SQL and server code out of client imports. All HTTP, auth, timers and socket activity runs outside fixed steps and frame math. Only committed controls enter deterministic input history. Rollback or replay cannot reissue tickets or external writes.

## Risks / Trade-offs

- A second decoder could round a large fence or consume an already decoded value. Exercise maximum uint64 through real HTTP and transport admission.
- A client disconnect can race reservation expiry and room lock. Recheck manager state at both upgrade and Hello and retire each pending identity once.

## Migration Plan

### Developer workflow and boilerplate removed

Replace the starter's handwritten address parser and per-game ticket URLs, bigint conversions, token query strings and independent retry timers with the compiled manifest and `RoomDirectory`. Move reusable secret validation into server configuration. Keep the starter's standalone profile API and real split consumers working. Coordinate template edits with the runner change.

### Revert boundary

Withdraw new admissions, drain the active profile and restore the last matching client manifest, room service, region settings and accepted credential set together. Expire pending tickets. Keep committed results readable. Refuse an unavailable region explicitly.
