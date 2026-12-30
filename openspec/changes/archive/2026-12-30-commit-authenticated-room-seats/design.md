# Design

## Context

`packages/server/src/roomRuntime.ts` currently publishes `player_joined` or `spectator_joined` on transport connect. `packages/net/src/replication.ts` separately promotes a pending peer after `readHello` and the fingerprint check. Both layers track grace. A provisional replacement can therefore change the manager's observed controller before the host accepts it.

## Goals / Non-Goals

Commit managed authenticated replication membership at one synchronous boundary. Make ready-gated matches explicit while preserving open replication rooms, spectator policy, unauthenticated local hosts and `hostGame`'s distinct seat rules. Authentication, matching policy and regional ticket issuance feed admission. Games own spawn assignment, elimination, bot decisions and scoring.

## Decisions

### Separate admission, readiness and control

`@takten/server` owns `RoomState`, `applyRoomTransition`, ticket and policy checks, reservation lifetime, readiness, frozen membership and grace. `@takten/net` owns Hello validation, peer roles and the binding between the current connection and control stream. Pass a synchronous promotion operation from the managed admission controller into `hostWorld`. Reuse its pending-peer table. Keep network-facing events independent of server imports.

```ts
import type { PeerId } from "@takten/net";

export type RoomStartPolicy =
  | {
      readonly start?: "open";
      readonly autoStartAtPlayers?: number;
      readonly minimumPlayers?: never;
    }
  | {
      readonly start: "ready";
      readonly minimumPlayers: number;
      readonly autoStartAtPlayers?: never;
    };

export interface BoundPlayer {
  readonly playerId: string;
  readonly seat: number;
  readonly peer: PeerId;
  readonly connectionGen: number;
  readonly controlGen: number;
}

export type SeatChange =
  | { readonly kind: "joined" | "replaced" | "resumed"; readonly player: BoundPlayer }
  | { readonly kind: "lost"; readonly player: BoundPlayer; readonly graceUntilMs: number }
  | { readonly kind: "released"; readonly seat: number; readonly controlGen: number };

export interface FrozenRoster {
  readonly players: readonly BoundPlayer[];
  readonly vacantSeats: readonly number[];
}

export interface MatchSeats {
  readonly roster: () => FrozenRoster | undefined;
  readonly onControlChange: (consume: (event: SeatChange) => void) => () => void;
}
```

Apply the policy to room creation. The open case includes existing `autoStartAtPlayers` callers. Reject values of `minimumPlayers` outside 1 through the room's player capacity. Only the authenticated replication profile can select ready gating. Expose `MatchSeats` to server bindings on the managed replication handle. Its roster describes the start instant. Emit current control changes only after commit. A replacement has its own event even when `WorldHost` suppresses another `join`. Keep principal IDs off gameplay frames and client-visible logs.

### Reserve, validate and promote

1. In the bundled upgrade route require an actual upgrade before consuming a ticket. `acceptWsUpgrade → consumeSync → admitTicketPayload` verifies the room, incarnation, epoch, owner ID and generation, match, principal, role, expiry and assigned seat. Require a bound ticket for this production profile. Use current policy and time at each boundary. Retain the ticket authority's single-use semantics even when the underlying upgrade fails.
2. A provisional claim reserves a unique candidate generation and seat or spectator capacity. Keep at most one pending candidate per principal. Count existing connections, grace and distinct reservations once. The directory's expiring match reservation and the upgrade draw from the same capacity. Transfer it to the pending handshake on upgrade. Supersession retires only the older candidate. The ticket's connection estimate does not confer control. Compare live admission and revocation floors before assigning a strictly newer generation.
3. Transport open attaches a peer to its exact claim. Tie each pending claim to a bounded identity and generation record. Recheck claim identity on each failure, kick, close, supersession and timeout, including a missing open callback. Use the five-second pending deadline driven by `discipline-authoritative-room-ticks` and honor earlier ticket, reservation and grace expiry. Remove the exact pending record and free its capacity. A pending disconnect never creates grace.
4. At `promotePending` validate complete Hello framing, protocol 5, fingerprint, role encoding and the ticket's authorized role. Only the ticket selects identity and role. A client-supplied name or spectator preference cannot override it. Revalidate fence, expiry, policy, phase, roster, seat and candidate generation against current state. Prepare both next states before any mutation. In one synchronous section install the manager transition and peer/slot mapping, advance the committed generation and invalidate the old role. Defer notifications, socket closes, Welcome and other reentrant work until both views agree. A failed Welcome send after commit is a disconnect of the new binding. A failed precondition leaves the old binding active.
5. Ignore superseded messages and closes by room incarnation, peer and committed generation. Replacing an existing role removes its previous player or spectator entry atomically. An open room may permit a role change. Frozen matches prevent role changes from reclaiming or freeing roster places.

### Freeze a match and resume one controller

Use the existing `creating → waiting → running → draining → settling → closed` phases with the direct running-to-settling path. In waiting, distinguish room preparation from each player's `ready` control. Validate content version, committed peer and role, invalidate readiness on loss or replacement and reject automatic starts in the ready branch. The owner calls `startRoom` with the configured minimum satisfied. Recheck authority and all current seats synchronously. Freeze the connected ready set, retire pending reservations and non-selected bindings and revoke outstanding entry grants at that same boundary. A newly issued resume grant must target the specific frozen principal and seat. Use the existing ticket identifier associated with the current grant to distinguish fresh issuance even within the same millisecond. Track eligibility by the current reservation or grant identity so a pre-start ticket cannot be repurposed after start.

For `N` remote players reserve `HOST = 0` and pass `N + 1` to `hostWorld`, with `N` in 1–63. Expose ascending seats and their complement. Frostline binds seats 1–32 to stable game slots, disables spectators and fills vacancies through game logic. A bot consumes no network seat. The two-player fixture requires two ready players. A one-player timeout policy is a game decision. Keep committed identity distinct from the local device, actor network ID and physics writer generation.

Run placement first. `replicate-authoritative-player-inputs` owns the control frames, generation-zero waiting controls, full baseline, `baselineApplied` and scheduled `start`. Assign a fresh nonzero control generation for active control, replacement, resumption or stream reset. Keep the actor neutral until the new sequence origin. Loss clears pending edges and held fire immediately. Game rules may continue movement for at most two steps before braking. Apply control transitions at the next safe step in stable seat order, recording them for replay. Never transfer replicated component ownership to the player in this profile. Store simulation-facing bindings in Arena data and replay ordered changes deterministically. Transport handles, reservations and clock deadlines stay outside rollback. Preserve the rollback session's separate placement of seat zero.

The manager alone computes and enforces `nowMs < graceUntilMs` with the configured grace (30 seconds by default). Read fresh host time on admission and promotion, even between periodic sweeps. On expiry, kick or zero grace invalidate pending generations and call `releaseSeat` once. Managed hosts keep suspended slots until this release. Standalone hosts retain their own expiry. Open rooms can reuse released seats. Frozen games decide whether a survivor gets a bot or an eliminated actor keeps a result-only view. During drain honor existing-seat recovery while the room remains live and the usual all-left, deadline and settlement rules.

## Risks / Trade-offs

- Disconnect callbacks can reenter admission → commit both views before callbacks and make removal conditional on the exact binding. Exercise delayed closes and role changes on both bundled and shared Worker paths.
- Wall time and input timing have different owners → use Effect 4.2.0 for scoped authentication, clocks and subscription cleanup. Keep the reducer, promotion and fixed-step input synchronous and Effect-free. Web, WeChat and Douyin share one binary WSS path and fresh tickets. Match recovery uses `bound-room-transport-and-recovery`.

## Migration Plan

**Subtraction ledger.** Remove transport-open membership and pre-Hello auto-start for managed replication, duplicate grace expiry and overlapping kick/release calls. Fold ticket checks and roster checks through the existing admission controller. Migrate affected manager, Worker, bundled and in-memory callers together.

**Revert boundary.** Drain frozen matches, expire reservations and revoke old grants. Revert the server transition, network promotion, ready protocol and game bindings together with a compatible fingerprint. Recreate matches with fresh incarnations.
