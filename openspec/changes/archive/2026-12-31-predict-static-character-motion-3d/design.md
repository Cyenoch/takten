# Design

## Context

The fixed-step motor in `packages/features/physics3d/src/motor.ts` already uses `approachVelocity` and `advanceJump` from `@takten/math`. `packages/backends/physics3d-rapier/src/character.ts` plans against the preceding scene, then resolves support at the solved pose. The deterministic 0.21.0 binding (`rapier_wasm3d.d.ts`, `RawKinematicCharacterController.computeColliderMovement`) needs a collider handle and both query phases. A position alone cannot be passed to the native controller.

## Goals / Non-Goals

Predict a single upright kinematic capsule moving by planar motor intent and fixed gravity against immutable solids. Preserve server motion, offline replay and existing query semantics. The first profile excludes moving support, impulses, destructible blockers, jump windows, buffered displacements and root motion. These require additional state and continue through the authoritative simulation.

## Decisions

### Bind to a committed profile

`@takten/physics3d` owns the types, capability check, immutable settings and shared transition. Extend `Physics3DApi` on `app.get(Physics3D)` with the following operation. `@takten/physics3d-rapier` implements the device and native memory. `@takten/net` consumes the game's prediction model without a runtime dependency on any physics provider.

```ts
import type { EntityId } from "@takten/ecs";
import type { Vec3 } from "@takten/math";

export interface MotorState3D {
  readonly center: Readonly<Vec3>;
  readonly velocity: Readonly<Vec3>;
  readonly phase: "placement" | "supported" | "rising" | "falling";
  readonly grounded: boolean;
}

export interface StaticMotor3D {
  readonly geometryRevision: number;
  advance(
    state: MotorState3D,
    desiredX: number,
    desiredZ: number,
    acceleration: number,
    dt: number,
  ): MotorState3D;
}

export interface StaticMotionQueries3D {
  staticMotor(entity: EntityId): StaticMotor3D;
}
```

Use one placed local capsule as the profile for the prediction binding. Resolve full body and collider IDs, motor and controller settings, fixed-step duration, gravity, filter bits and the collision selection from the committed scene. Assert one solid upright capsule, supported settings and fixed-only interactions. Ignore sensors and mutually excluded bodies. Reject a collidable moving dependency with the body, field and reason. Check finite and representable inputs at the public boundary. Keep immutable checkpoints independent of native scratch. A returned state can be retained throughout the prediction window.

A geometry revision identifies the prepared static scene within the device. Use the collision catalog fingerprint, transforms, solver build and motion settings for cross-host compatibility. A same-tick restore or entity replacement also invalidates bindings by device generation. Reject stale use before touching scratch, invalidate pending commands and rebind from a matching checkpoint. This is distinct from replay image compatibility and the actor's network ID.

### Share movement and isolate the query

Use `physics3dPlugin` with motors selected and existing backend capability registration. Allocate opt-in device resources inside `buildApp`'s Effect 4.2.0 Scope. Configuration and offline capability checks are device-free. Reuse the device's query preparation and native cleanup patterns in `device.ts`. Keep separate ownership for live, edit-preview and prediction work. Publish a prepared static view only after a successful physical commit. `add-nonallocating-spatial-queries` provides reusable filtered queries and retains the first-commit rule. Initial scene publication and named layers are independent work.

1. Commit placement in the normal world. With no previous capsule the controller stages placement, preserves pending input under its ordinary rules and resolves ground. Preserve the motor's initial gravity and teleport velocity policy. A checkpoint tagged `placement` describes a **completed** placement and may already be grounded. Its successor is eligible for movement. Reject pre-placement queries.
2. Extract the motor's pure integration and finalization into the feature. Share acceleration, braking, gravity, supported transitions and ceiling and landing velocity corrections. Carry the motor's velocity in the checkpoint. Achieved travel can differ after a wall slide. Keep acceleration local to the command, including an immediate dash and the return to the actor's own acceleration. Use the same deterministic math and storage precision at each write as the live path.
3. In the provider reuse `planCharacter` and `finishCharacter` logic for the eligible subset. Build an isolated fixed collider index and one resettable scratch capsule from the selected scene. Before each advance restore its transform, preceding support facts and query index from the supplied state. Preserve filter order, self exclusion, skin, step width and height, slope, slide, ground probe, snap and final pose rounding. Refit the scratch pose before the final support check. Disable pushes and event delivery. Neither live structures nor the edit preview serve as mutable scratch.
4. Reuse temporary storage, release native wrappers on all exits and bound retained storage to the prepared view and character. Invalidate on scene, geometry, character or placement lifetime change, restore and disposal. The full host continues its ordinary integration, image capture and contacts. This path never advances a second game World or restores a full Arena per command.

### Share fixed geometry and reuse exact sweeps

A device may share the immutable fixed collision index for the same interaction groups. Each predictor owns its unindexed capsule and step scratch. Detaching one capsule releases its own handles. The last binding releases the index. A different App, group mask or committed fixed revision has an independent lifetime.

A predicted sweep is transferable once, with the same movement writer generation, collider definition, origin, rotation, movement settings, previous support, height, velocities, displacement, jump input and time step. Divergent inputs take the regular solver path. Restore, teleport and a new physical boundary discard candidate sweeps. The authoritative step still applies the move and resolves live contacts, floor support and the saved state.

### Qualify the public path

Use an independent committed character as the reference. The initial prediction test uses radius 0.44 m, half-height 0.38 m, skin 0.016 m, snap 0.12 m, gravity −18 m/s² and 60 Hz. Take the values from the authored profile at runtime. Compare 10,000 steps with seeded 1–16 step suffixes, alternating distant origins and reversing at cover. Require matching discrete decisions, no sustained directional drift, p99 position error at most 1 cm and a warmed 12-step cost of p95 ≤1 ms and p99 ≤2 ms on the documented mid-tier target. Record per-host setup, native bytes, peak temporary use, timings and live counts. These are qualification targets.

## Risks / Trade-offs

- A stale broad phase can appear correct on straight paths → alternate positions, slopes and wall sides against fresh references. If the isolated controller fails parity, block qualification and move both eligible authority and prediction onto one shared static sweep solve before repeating the tests. Preserve the tolerances.
- Memory limits vary by device → use the selected deterministic binary and existing package loader on Web, WeChat, Douyin and headless. The binary WSS session carries the compatible checkpoint and command only. Keep native handles, geometry and solver images local. Use synchronous Effect-free math throughout motion and replay.

## Migration Plan

**Subtraction ledger.** Factor shared motor integration, support probing and controller policy out of their current callers. Remove game-owned approximate wall solvers, shared mutable acceleration and any full-App correction in the predicted route. Keep full physical snapshots and low-level motion APIs for their existing callers. Rebuild derived query state on rollback before any subsequent prediction. Reject a checkpoint for a mismatched solver or geometry revision before replacing its current binding.

**Revert boundary.** Drain opted-in sessions. Revert the service contract, provider, shared motor, prediction bindings and matched solver and content fingerprints together. Replay the offline fixture and reject incompatible checkpoints before resuming.
