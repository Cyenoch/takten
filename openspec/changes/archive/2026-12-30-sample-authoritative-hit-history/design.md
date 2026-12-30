# Design

## Context

A shot consumed in update of tick `t` has a committed physical scene through `H = t - 1`. The shooter has already advanced through earlier commands. Other actors may have moved since the last view presented to that player. A full World rewind would also restore unrelated actors, physics and events inside the live update.

## Goals / Non-Goals

Provide one reproducible target instant and read-only intersections for immediate rays. The first profile has 32 upright capsules, 60 Hz commits and static cover. The game validates actions and owns spread, ammunition, damage, elimination and visibility. Projectiles, explosions, pickups and zone effects continue at current authoritative time.

## Decisions

### Record successful boundaries

`@takten/net` owns one `LagCompensation` instance per authoritative room and the timing decision. `@takten/math` owns the independent ray and capsule calculation. `@takten/physics3d` supplies committed blocker queries. The game composes the three without a networking dependency on the solver.

```ts
import type { Vec3 } from "@takten/math";

export interface CapsulePose {
  readonly id: number;
  readonly life: number;
  readonly jump: number;
  readonly alive: boolean;
  readonly center: Readonly<Vec3>;
  readonly radius: number;
  readonly halfHeight: number;
}

export interface LagCompensation {
  record(tick: number, actors: readonly CapsulePose[]): void;
  sample(tick: number, fraction: number, visit: (pose: CapsulePose) => void): void;
  reset(): void;
}

export interface ViewTime {
  readonly tick: number;
  readonly fraction: number;
}

export interface HitDecision extends ViewTime {
  readonly reason: "requested" | "clipped" | "estimated" | "latest" | "server";
}

export declare function createHitHistory(maxActors: number): LagCompensation;

export type ViewEvidence =
  | { readonly kind: "server" | "unavailable" }
  | {
      readonly kind: "measured";
      readonly requested: ViewTime | undefined;
      readonly rttMs: number;
      readonly bufferMs: number;
      readonly waitMs: number;
      readonly jitterP95Ms: number;
    };

export declare function selectHitTime(
  latestTick: number,
  earliestTick: number,
  stepRate: number,
  evidence: ViewEvidence,
): HitDecision;

export declare function rayCapsuleDistance3D(
  origin: Readonly<Vec3>,
  direction: Readonly<Vec3>,
  metres: number,
  center: Readonly<Vec3>,
  radius: number,
  halfHeight: number,
): number | undefined;
```

Create the history at room binding and call `selectHitTime` only when a committed boundary exists. Use `unavailable` when the server lacks trustworthy timing and omit `requested` when only the client's display instant is untrusted. Capture placement and each completed step in `app.onAfterStep`, including catch-up steps without a sent snapshot. Stage the column until the step succeeds. Validate bounds and unique IDs before publication. Store owned numeric values ordered by a stable slot table, using full tick tags and presence, independent of peer visibility and network lifetime. Visit a borrowed pose only within the callback. An exact sample needs only its tagged column. Reject invalid fractions outside integer 0–255. Require the immediate successor for a positive fraction. Interpolate centre and dimensions linearly only for the same alive ID, life and jump generation, taking discrete fields from the left. A gap or discontinuity omits that actor. Never bridge a wrap by array index.

Provision 16 columns for the 12-step window plus interpolation and margin. A 32-byte row budget fits a u32 ID, u32 discontinuity, a bounded life and flags word and five float32 geometry values. At 32 actors this targets 16 KiB plus tags, metadata and scratch. Validate representability and never wrap life into an older identity. Check precision against the physical reference and account for any wider fields explicitly. Report capacity exhaustion before replacing a column. Retain the last 16 commits for the 60 Hz profile. For another step rate apply the tighter of twelve steps and 200 ms. The history is separate from `reduce-spatial-rollback-working-set` and delivery ACKs.

Bind the history to room incarnation, scene revision and timeline. A connection replacement alone preserves it. On simulation restore, including same-tick replacement, discard future and foreign columns before observations. Reconstruct the required prefix from the matching authority record or replay from an earlier compatible checkpoint with the full lookback. If the prefix required for deterministic verification is missing, report insufficient history. A new live scene starts with placement. Never treat old columns as current.

### Select one approved time

Capture arrival and execution timing at the host boundary. Put the validated decision and its evidence in the authoritative input record before gameplay consumes it. `reconcile-local-input-and-presentation` supplies the last actually displayed `viewTick + viewFraction / 256` via the existing input batch. An acknowledged packet alone provides no right to choose a target position.

1. Use `T = 1000 / stepRate` ms and the latest completed tick `H`. A server-controlled actor uses `H`. For a client use filtered server-observed round trip, a server-approved **additional** render buffer and the receive-to-consume wait clamped to zero through three steps. Compute `A = clamp(RTT + buffer + wait, 0, 200)` and `delta = clamp(T + jitterP95, 17, 40)` in milliseconds.
2. Convert a valid displayed instant to age once, `(H - viewTime) * T`. Intersect `[max(0, A - delta), min(200, A + delta)]` with the available committed interval, at most 12 steps and never before placement. Clamp the request into that interval. In integer units of 1/256 tick, round the lower bound up and upper bound down and select the nearest admissible instant with a fixed earlier tie. At 60 Hz the hard ceiling is 3,072 units. Preserve an exact admissible request.
3. For missing, future, uncalibrated or ambiguous time use the trusted expected age if available. If timing evidence is absent or the interval is empty, use the latest available committed boundary within the hard cap. With no eligible history return no historical candidate. Record clipping, fallback, gaps, selected tick and fraction, geometry revision and the evidence used. Never subtract another transit estimate from the request or rewind the shooter.

### Resolve nearest eligible contact

Use the current command's legal pre-motion muzzle, aim and range from the authoritative actor. Test the committed static mask once per ray through `rayFirst` from `add-nonallocating-spatial-queries`. Preserve the mutual mask contract, self exclusion, sensor exclusion, world units and initial-overlap semantics. Only static cover may bound the archived targets. A changed or moving blocker invalidates historical use for that ray. Record the switch to current-time adjudication with the actual blocker set.

Normalize a finite nonzero direction with deterministic math. Reject invalid dimensions or range at the boundary. Broad-test the upright capsule's enclosing box, then solve the finite cylinder and the two hemispheres along the Y axis with cap centres at `center.y ± halfHeight`. Return the nearest nonnegative distance through the inclusive range, zero for a contained origin and `undefined` for a miss. Handle axial rays, zero half-height, tangency and shared seams explicitly. Use the same unrounded distance for comparison, with a wall winning equality and network ID breaking target ties. A numerical comparison tolerance belongs to the reference test only.

Reuse the selected instant for each pellet of an action. Skip the shooter. Check the target's current life, identity and eligibility again in stable projectile order before applying game consequences. A first hit can eliminate a target for later rays. Do the search across all eligible actors. Apply recipient filtering only to the resulting feedback, so concealed identities stay private.

## Risks / Trade-offs

- Near-edge disagreement → compare analytic distances with identical stationary physical capsules, document solver tolerance and report the ±1 cm edge set separately. Count clipping and hits after cover independently.
- A variable network delay can change replay → retain accepted decisions, command order, substitutions, control changes and seeds. Use `@takten/math` and a deterministic per-action game stream. Keep simulation, intersection and history operations synchronous and Effect-free. Effect 4.2.0 owns room acquisition, teardown and record I/O outside the step. Web, WeChat and Douyin send normalized intent and display time over binary WSS. Only the authority keeps the target history.

## Migration Plan

**Subtraction ledger.** Replace current actor proxy hits in Frostline's online immediate rays with the history visitor and committed static query. Remove duplicate damage claims, full-scene rewind and per-peer target lists for adjudication. Retain the current-time projectile, zone and inventory paths and physical query service.

**Revert boundary.** Drain matches, discard room-local columns and restore the matching game adjudicator, command fingerprint and authority recording schema together. Require compatible historical evidence for old recordings before replay.
