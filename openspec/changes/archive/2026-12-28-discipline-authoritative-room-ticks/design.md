# Design

## Context

`packages/server/src/roomManager.ts` sleeps a relative interval before every `clock.advance(stepMs)`. Work time accumulates and the manual clock stalls in waiting rooms. `bootRoomHost` in `roomRuntime.ts` already installs `startLoop`. The default accumulator in `packages/core/src/app.ts` drops excess local steps. `packages/net/src/session.ts` already installs the rollback stepper.

## Goals / Non-Goals

Make the manager's managed replication path account for every eligible step and measure drift over a minute. Use 60 Hz gameplay and 30 Hz snapshots for the first profile. Keep other configured rates, the local accumulator, rollback input waits, Worker scheduling and the existing wall-time contracts for tickets, leases, grace and drain deadlines.

## Decisions

### Count due work at the host boundary

`@takten/server` owns the epoch, schedule, capacity signal and room failure boundary. Keep these internal TypeScript contracts per room. `@takten/core` supplies `App.setStepper`, `App.step`, `App.frame` and `startLoop`. `@takten/platform` supplies the manual frame trigger. `@takten/net` owns link deadlines, controls, ordered results and snapshot cadence.

```ts
import type { App } from "@takten/core";

export type RoomSchedule =
  | { readonly kind: "waiting" }
  | { readonly kind: "running"; readonly epochNs: bigint; readonly executed: bigint }
  | { readonly kind: "stopped" };

export interface WakePlan {
  readonly due: bigint;
  readonly quota: 0 | 1 | 2 | 3;
  readonly nextDeadlineNs: bigint;
}

export declare function planWake(
  schedule: Extract<RoomSchedule, { kind: "running" }>,
  nowNs: bigint,
  stepRate: number,
): WakePlan;

export type RoomStepper = NonNullable<Parameters<App["setStepper"]>[0]>;
```

Read `Clock.monotonicTimeNanos` in the Effect 4.2.0 host fiber. The pinned `effect/src/Clock.ts` exposes nanoseconds as bigint. `effect/src/Schedule.ts` documents skipped missed intervals for `Schedule.fixed`. Use an interruptible wake timed to the remaining absolute deadline. Derive quota from the actual sample on wake. With positive integral rate `R`, `B = 1_000_000_000n` and completed count `k` relative to this epoch, compute

- `due = max(0, floor((nowNs - epochNs) * R / B) - k)`.
- `quota = min(3, due)`. Convert only this bounded count to a number.
- The deadline of step `k + 1` is `epochNs + ceil((k + 1) * B / R)`. Recompute after work using the actual completed count and a fresh sample. When still late, yield to the event loop before processing more debt.

Set the epoch at the eligible transition. Exclude initial waiting and explicitly suspended time. Rebase on resumption while preserving already earned unpaid work and fractional progress. A running-to-draining transition continues the epoch. A terminal transition retires the schedule. Do not stagger rooms by changing their simulation time.

### One frame, one quota

Install one closure matching `RoomStepper` only for manager-driven replication. Transfer a fresh quota to it once per wake. The existing `platform.clock.advance → startLoop → app.frame` path consumes the quota exactly once. Take and clear the pending value before executing. Recheck phase, stop requests, expired seats and terminal conditions between steps. Call `app.step()` with its existing fixed duration for each eligible step. Return actual `steps` and `alpha: 0` for this headless frame. Never infer the count from frame seconds, the 250 ms display clamp, local time scaling or floating-point remainder.

Read committed data through `app.onAfterStep`. Stage per-step events while they are available, then publish ordered results and history only at successful boundaries. A failed step stops the batch, prevents a snapshot of tentative state and requests one `simulation_error` settlement outside the stepper. A terminal game signal stops further work synchronously even if settlement runs later. At close, retire the quota, remove the owned stepper and stop the loop in its Scope. The shared Worker boot path and `hostGame` keep their respective drivers. Reject competing ownership before overwriting a stepper.

### Advance networking while gameplay waits

Pass a continuously advancing monotonic host clock in milliseconds to `WorldHost` across socket callbacks and scheduled wakes. Keep it independent of the simulated tick and the manual frame clock. Pass elapsed wake time to the manual clock to service one frame even with quota zero. Reuse the existing replication frame path in `packages/net/src/replication.ts`. In the predicted profile, process waiting handshakes, controls, silence and acknowledgement deadlines using actual elapsed time, including long stalls. Suppress gameplay scans and snapshots before placement. Retain the ordinary replication protocol for existing peers.

`discipline-authoritative-room-ticks` owns the wake. `replicate-authoritative-player-inputs` supplies the control codec. A quiet predicted link sends one timing probe after one second idle and answers promptly. Active messages replace probes. Expire missing Hello and silent peers at five seconds, independently of simulation pauses. This also services `commit-authenticated-room-seats`. Web, WeChat and Douyin use the same binary WSS channel. A local background interval never becomes server simulation debt.

At rate `S`, a committed tick `n` crosses a snapshot boundary when `floor(n*S/R)` increases. During catch-up publish at most one replaceable snapshot from the latest committed state when any boundary was crossed. Keep every required result in chronological order ahead of that state. Count observed intervals and skipped replaceable sends separately. Force a baseline through the recovery contract when required.

## Risks / Trade-offs

- A slow room can monopolize one process → yield after three steps, measure actual wake error against each due deadline, track total outstanding steps and reject new rooms whenever any room owes six or more. Clear the temporary block only after recovery. A continuous second at that level initiates the manager's idempotent drain outside the room fiber. Report overload distinctly from a normal shutdown.
- Host delays can affect arrival order → record the applied command order, substitutions and timing decisions in the restricted match record for deterministic offline projection replay. Keep Effect, wall time and transport reads out of fixed-step systems. Expose planned and actual cadence, debt and step cost through structured host measurements.

## Migration Plan

**Subtraction ledger.** Replace the relative sleep and per-step manual advance for managed replication. Remove elapsed-time snapshot gating and capped silence accumulation from the predicted path. Reuse one App loop, lifecycle reducer and existing transport. Keep the synchronized session's own stepper and local dropped-step reporting.

**Revert boundary.** Drain scheduled rooms before restoring the previous manager, clock injection and replication pacing together. Start a new room epoch and renegotiate affected profiles. Never switch a live room between timing policies.
