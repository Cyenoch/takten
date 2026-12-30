# Design

## Context

`packages/server/src/bundled.ts` already accepts a prebuilt manager, combines HttpApi routes with upgrades and exposes `drain`. Its current drain completion is internal, and a logged failure can still wake a waiter as a success. `roomManager.ts` owns creation, deadlines and settlement. The fullstack starter installs a second process lifecycle around these services.

## Goals / Non-Goals

Give the normal Bun entry one awaitable lifetime and share the actual manager with every route. A starter with ordinary rollback rooms and a prepared replication game must both be runnable. Keep custom HTTP, static, RPC, Worker and split composition available at their existing entry points. Only private process control can request maintenance.

## Decisions

### Compose the server once

`@takten/server` owns the Bun entry, manager, directory service and readiness. In the contract below `./prepared` refers to `prepare-scoped-game-rooms`, including mutually exclusive `prepareApp` and synchronous `buildApp`. The portable HTTP contract comes from `configure-room-regions-and-tickets`. Use the decoded form of the ticket in the directory and HttpApi handler. The shared schema produces `JoinResponse` on the wire once.

```ts
import { Context, type Effect, type Layer, type Redacted, type Scope } from "effect";
import type {
  BundledApiLayer,
  BundledServerOptions,
  RoomManagerApi,
  RoomManagerOptions,
} from "@takten/server";
import type { AuthenticatedPrincipal } from "@takten/server/auth";
import type { PreparedRoomOptions, RoomLoadFailure } from "./prepared";
import type {
  JoinRequest,
  RegionalTicket,
  RegionConfig,
  RegionStatus,
  RoomFailure,
} from "@takten/api-client/rooms";

export interface MatchDirectoryApi {
  status(): RegionStatus;
  admit(
    player: AuthenticatedPrincipal,
    request: JoinRequest,
  ): Effect.Effect<RegionalTicket, RoomFailure>;
}

export class MatchDirectory extends Context.Service<MatchDirectory, MatchDirectoryApi>()(
  "@takten/server/MatchDirectory",
) {}

export type RoomServerFailure =
  | RoomLoadFailure
  | {
      readonly _tag: "RoomServerFailure";
      readonly stage:
        "config" | "migration" | "preflight" | "directory" | "listen" | "ipc" | "drain" | "settle";
      readonly detail: string;
    };

interface ProcessOptions {
  readonly listen: Pick<
    BundledServerOptions,
    | "hostname"
    | "port"
    | "wsLimits"
    | "wsPathPrefix"
    | "apiPathPrefixes"
    | "maxBodyBytes"
    | "dbPoolHealth"
  >;
  readonly startup?: () => Effect.Effect<void, RoomServerFailure, Scope.Scope>;
  readonly maintenance?: Effect.Effect<void>;
}

export interface RoomServerConfig extends ProcessOptions {
  readonly region: RegionConfig;
  readonly clientOrigin: string;
  readonly rooms: PreparedRoomOptions;
  readonly directory: (
    manager: RoomManagerApi<"replication">,
  ) => Layer.Layer<MatchDirectory, RoomLoadFailure>;
  readonly apiLayer: (directory: MatchDirectoryApi) => BundledApiLayer;
}

type StarterRooms = Extract<RoomManagerOptions, { readonly mode?: "rollback" }>;
export interface StarterServerConfig extends ProcessOptions {
  readonly directory?: never;
  readonly rooms: Omit<StarterRooms, "tickets" | "ticketSecret"> & {
    readonly ticketSecret: Redacted.Redacted<string>;
  };
  readonly apiLayer: BundledApiLayer;
}

export declare function runRoomServer(
  config: RoomServerConfig | StarterServerConfig,
): Effect.Effect<void, RoomServerFailure, Scope.Scope>;
```

`config.directory !== undefined` selects the prepared branch. The starter branch uses its existing `netPlugin`, builder, profile store and typed HTTP layer. Both use the same scoped startup and stop operation. The API factory lets a game mount its own authenticated session, result and gameplay groups alongside the shared directory. Build the directory layer once with the exact `RoomManagerApi<"replication">` passed to `createBundledServer({ ...config.listen, rooms: manager, apiLayer })`. Capture already acquired services in the routes. Keep their lifetime outside the HTTP handler's disposal and through final settlement. Never build a second manager in a route layer.

Use the project's normalized WS prefix for `wsPathPrefix` in both the upgrade matcher and public ticket path. Mount the HttpApi groups at the configured API prefix in `apiLayer`. Include those routes in `apiPathPrefixes` for static fallback exclusions. That option does not rewrite paths. Pass `maxBodyBytes` to the existing streaming body limit and `dbPoolHealth` to the existing readiness service for the same pool used by the game. Re-evaluate its health on each readiness check.

`@takten/cli` owns `templates/fullstack-rpc` and generated project documentation. `@takten/build` owns backend supervision, generated documents and the loopback proxy. The game's Bun entry supplies its rule assembly, database migrations, authentication policy and bindings. Keep game and server tsconfigs separate. `@takten/server/cloudflare` and the portable server core must remain independent of the process runner and Bun imports.

### Gate readiness on a usable game

Use Effect 4.2.0 Config and Schema for environment validation, `Layer.effect` and `Effect.acquireRelease` for dependencies and Scope for all listeners, tasks and resources. Only game or tool entry points execute the runtime. Resolve the regional settings, server-only redacted secrets, port, capacity and deadlines before listening. Validate `HOST` and `PORT` once, allow loopback port zero for dev and report the actual bound port. Preserve starter defaults. Use one structured `@takten/log` sink at the entry.

After configuration validation, invoke `startup` once when provided and await it in the process Scope before constructing the manager, directory or listener. The game entry supplies this hook for required Takten migrations and preflight checks against its configured storage, frozen content, WASM, collision and navigation inputs. Use the same scoped pool for migration, routes and settlement. Report migration errors as `RoomServerFailure` with stage `"migration"`, other prerequisite failures as `"preflight"` and preserve specific room load errors. Preserve interruption, release temporary probes on completion and keep process resources alive through settlement.

Each admitted room owns one separately prepared App. Bind its projection before publication. One boot scope unwinds acquired resources in reverse order on any error or interruption. Report a typed stage and safe field or room context, including failed binding and occupied port. A failed or obsolete startup emits no readiness message.

Use the existing minimal `/healthz` liveness route and `/readyz` readiness route. Require a healthy initial pool probe before publishing readiness. Readiness reports 503 during drain or dependency failure. Discovery independently describes spare match capacity. On a successful dev start send exactly one `{ type: "takten:server-ready", url }` to the parent via IPC with a validated HTTP loopback origin and the actual port. Preserve structured address reporting for a directly invoked starter. The development proxy owns public loopback routing. Only the qualified regional origin can appear in a production ticket.

Use `start: "ready"` for the prepared game. The directory supplies the configured minimum and the owner calls `startRoom` only for the current eligible players. Use `MatchSeats.roster()` to bind occupied and vacant seats after the manager freezes the roster. Placement, baseline acknowledgment and scheduled control start follow the seat and wire contracts.

### Keep one shutdown operation

Accept one process-owned pair of SIGTERM and SIGINT listeners for the runner. Use the lower-level server with its optional signal installation disabled. Observe the same completion on a private maintenance effect, explicit lower-level drain, parent cancellation or process signal. Register cleanup early enough for interruption during startup. Never await `Effect.never` after successful startup. Remove listeners on every exit. Preserve existing opt-in lower-level signal support for custom servers.

1. When stopping begins, synchronously mark readiness draining and close the admission gate. Make new match reservations, in-flight creation publication and unused newcomer tickets ineligible. Join repeated requests to the same bounded completion. A cancelled waiter cannot cancel cleanup.
2. Abort partial creations, close waiting rooms and drain active rooms using the manager's deadlines. Keep the port, authentication and existing room routes available to current players and eligible original-seat resumes. Recheck the roster during upgrade and promotion. Apply the manager's idle and all-left rules. Treat its room state as authoritative.
3. The manager's existing scheduler runs a room only while authorized. A terminal gameplay step freezes results, emits the final outcome and requests `closeRoom(roomId, "match_ended")` outside the step. Natural completion, timeout and a signal race to one settlement. Persist each result once under its match and player key. Run `onDrainSnapshot` only at settlement. An expired drain yields an explicit interruption. Report `settle_failed` or `settle_timeout` truthfully.
4. Propagate the actual completion result from manager through bundled drain to the runner. Stop accepting connections and release HTTP, transports, scopes and storage even after a failed settlement. End normally on a clean signal and report a nonzero process result on startup, persistence or shutdown failure. No detached cleanup may outlive the outer scope.

The Frostline pilot configures one room, a 30 s seat grace, 60 s idle, 210 s drain and 5 s settlement, with a 240 s container stop allowance. Those limits are game and deployment settings. Account for cleanup time in the allowance. Service health reports only minimal public state. Maintenance requests stay off public HTTP, RPC, static and game routes.

### Respect the simulation and device boundaries

`discipline-authoritative-room-ticks` owns the sole stepper. Running and draining advance at fixed dt. Waiting and settling maintain their prescribed network and lifecycle work. Room code never reads process time or runs Effect in a step, packet codec or frame. Keep rollback state in the Arena or restore hooks. A recorded or replayed terminal action cannot issue another write. Web and both mini games enter the regional binary WSS path through the platform. Scope Bun APIs, process signals, storage and dev IPC to the host.

## Risks / Trade-offs

- An early signal can race migrations or port acquisition. Bind cleanup to acquisition and suppress stale readiness publication.
- A completed deferred can hide a failed drain. Preserve the actual failure through finalization and verify process exit and persisted results together.

## Migration Plan

### Developer workflow and boilerplate removed

Replace the starter's manual `Runtime.makeRunMain` signal wiring, raw port conversion, startup IPC, duplicate secret parsing and indefinite wait with validated config and one `runRoomServer` call. Keep the small injectable startup used by HTTP tests on the same lower-level composition. Preserve ping, profile operations, direct invocation and default proxy paths. Use the prepared branch in Frostline's new `src/server/main.ts` and declare its entry and package dependencies with the project change.

### Revert boundary

Drain the new process before switching the entry, starter files, runner and dev supervisor contract back together. Restore matching deployment settings and client assets. Require readable prior migration state and preserve already committed results. Custom `createBundledServer` callers retain their public behavior.
