# Design

## Context

`packages/server/src/roomManager.ts` reserves a name and a Scope before calling `bootRoomHost` with `headlessPlatform()`. In `roomRuntime.ts` that helper constructs a builder and calls `buildApp` itself. A project launch through `packages/tools/build/src/runtime/createGameApp.ts` already performs configuration, App construction, scene entry and required file loading and returns a `GameApp`. Building its builder again would duplicate the World, subscriptions and native resources.

## Goals / Non-Goals

Give the bundled replication host one prepared App per reservation. The first playable case uses Frostline's relay scene, a baked navigation surface, physical cover and 32 game slots. The existing builder serves code-only rooms and the Workers host. Process boot, region discovery, ticket policy and container assembly belong to their respective changes.

## Decisions

### One creation contract

`@takten/server` owns the option union, errors, capacity, transport and room lifetime. These TypeScript 7.1.2 signatures describe the new branch against the current exported options. Factor common options out of the builder branch when implementing the union. Use a tagged schema error with the fields shown for expected load failures.

```ts
import type { App } from "@takten/core";
import type { Platform } from "@takten/platform";
import type { HeadlessOptions } from "@takten/platform/headless";
import type { BuildRoomAppContext, ManagedRoomHandle, RoomManagerOptions } from "@takten/server";
import type { Effect, Redacted, Scope } from "effect";

export interface RoomLoadFailure {
  readonly _tag: "RoomLoadFailure";
  readonly roomId: string;
  readonly stage: "platform" | "build" | "scene" | "bind";
  readonly detail: string;
}

export type PreparedRoomOptions = Omit<
  Extract<RoomManagerOptions, { readonly mode: "replication" }>,
  "buildApp" | "tickets" | "ticketSecret"
> & {
  readonly buildApp?: never;
  readonly tickets?: never;
  readonly ticketSecret: Redacted.Redacted<string>;
  readonly headless: Pick<HeadlessOptions, "readFile" | "wasmModules">;
  readonly prepareApp: (
    context: BuildRoomAppContext,
  ) => Effect.Effect<App, RoomLoadFailure, Platform | Scope.Scope>;
  readonly bindRoom: (
    room: ManagedRoomHandle<"replication">,
  ) => Effect.Effect<void, RoomLoadFailure, Scope.Scope>;
};

export type RoomStartup =
  | PreparedRoomOptions
  | (RoomManagerOptions & {
      readonly prepareApp?: never;
      readonly bindRoom?: never;
      readonly headless?: never;
    });
```

Thread the union through `createRoomManager`, `roomManagerLayer`, bundled options and the inferred handle. Preserve the typed build, session and drain failures and add `RoomLoadFailure` to creation. Validate mutually exclusive options at the configuration boundary, including untyped callers. Use the same platform instance in the context and Effect environment. Keep the portable boot helper generic over its existing platform. The project server entry imports `@takten/build/runtime`, keeping build tools out of server library dependencies.

### Acquire once, publish last

1. Reserve against creating plus active rooms. Allocate a fresh incarnation and fence. Attach the transport finalizer immediately at acquisition, including failures before `startLoop`. Build one `@takten/platform/headless` Layer with the configured inputs in the room Scope.
2. Run exactly one path. A builder returns an `AppBuilder` for `@takten/core` to build. The prepared callback yields the `app` from `createGameApp(game, options)`. Forward the manager seed and rate, validate the effective configuration and require replication capabilities. The online profile uses `stepRate: 60`, `rollback: false` and `deterministic: false`. Keep fixed-step rules, deterministic math and recorded command order. Offline verification uses the matching simulation projection.
3. Acquire `@takten/net`'s `hostWorld`, assemble a private handle and bind the projection and post-step consumers in `bindRoom`. Register all unsubscribe functions in the room Scope. A single loop may be armed while private, with its manual clock stationary. No callbacks may start the match during binding. Only the manager advances the clock after publication.
4. Recheck the reservation identity, cancellation and drain after the final asynchronous boundary. In a single synchronous transition expose the waiting handle, enable admission and release the creation waiter. An unsuccessful candidate never becomes discoverable. A published room follows ordinary settlement and drain.

Effect 4.2.0 owns scoped preparation, I/O, interruption and reverse-order finalizers. Keep construction interruptible between acquisition and publication. Resolve the creator and drain waiters after cleanup, even on failure. Preserve interruption and report finalizer failure. A late loader must check ownership before installing results. Step hooks, projections and queries stay synchronous and Effect-free.

### Resolve the selected build

`@takten/build` already compiles server documents on import and stages the script and WASM through `runServer` in `packages/tools/build/src/build.ts`. Use the resulting `server.json` script and its actual emitted dependencies. Resolve `@project/documents`, `navigation3D`, names, launch intent and simulation tables from that same revision. Use the public launch pattern in `examples/physics3d/src/server/main.ts`. The server entry supplies a contained artifact-relative reader or a matching precompiled module. Warm and verify required immutable inputs before readiness. Share immutable bytes or compiled modules by revision only. Every room owns its mutable solver World, Arena, clock and caches.

The game supplies a simulation-only configuration. Honor `compile-scene-presentation-bindings` for headless validation and preserve the physical fingerprint. Document imports alone must not pull client files into the server build. Remove graphics, UI, audio, local device sampling and client subpackage requests from room startup. Use prepared descriptors for any explicitly required simulation data. Web, WeChat and Douyin keep their own loaders and one binary WSS room connection. They receive compatible content identities, never server paths, Bun imports or secrets.

## Risks / Trade-offs

- Shared options can capture a prior App → construct all mutable history and bindings per handle. Compare concurrent launches with isolated traces.
- A warm cache can hide a missing output → run both cold JavaScript and AOT artifacts from clean directories. Name the logical file, scene and stage in redacted diagnostics.

## Migration Plan

**Subtraction ledger.** Remove hard-coded empty platform options on the prepared branch and move late transport cleanup to acquisition. Replace game-owned second builds, manual scene activation, warm-up steps and post-publication binding with the scoped path. Reuse the current creation registry, `closed` signal and shared host setup.

**Revert boundary.** Stop admission and drain prepared rooms. Restore the prior server entry, manager options, runtime exports and matching frozen assets together. Restart with fresh room identities. Preserve independent builder and Worker fixtures throughout.
