# Design

## Context

`packages/api-client/src/split/failover.ts` queues arbitrary pre-open sends and maps an unknown backlog to zero. `packages/server/src/wsTransport.ts` discards the result of `sendBinary`. `packages/net/src/replication.ts` records `Delivery.sent` before calling the transport. In `packages/server/src/cloudflare/roomDurableObject.ts` the current adapter returns −1 on a rejected outbound write. Bun 1.5.0 assigns that value to accepted backpressure (`bun-types/serve.d.ts`, `ServerWebSocketSendStatus`). The two paths need an explicit common outcome.

## Goals / Non-Goals

P0 bounds connection setup, traffic, send accounting and cancellation and proves a two-player rejoin through the ordinary starting baseline. P1 completes recovery across fragmented views, live switches and control resets. P2 qualifies repeated loss, changing networks and slow peers. Use one binary WSS stream per active world with at most one temporary switch candidate. The RPC inbound high-water mark, HTTP authentication, directory routing and cross-owner promotion policy have separate owners.

## Decisions

### P0 — Verify one socket before Hello

`@takten/platform` owns host callbacks, open protocol, binary view lifetime and the terminal close event. `@takten/api-client` owns the common bundled and split socket adapter, fresh ticket acquisition and scoped recovery. `@takten/net` owns `Transport`, per-peer delivery and WorldClient activation. Keep the predicted session's playable state separate from the transport's existing Welcome status. `@takten/server` owns the upgrade route, rate limits, actual send result and drain callbacks. Evolve the existing transport and structurally matching split contract in one change. These are the changed members and recovery states.

```ts
import type { PeerId, RoomFence } from "@takten/net";
import type { PlatformSocket } from "@takten/platform";

export type SendResult = "accepted" | "queued" | "dropped" | "closed";

export interface RoomTraffic {
  send(peer: PeerId, bytes: Uint8Array, reliable: boolean): SendResult;
  waitingBytes(peer: PeerId): number | undefined;
}

export interface NegotiatedSocket extends PlatformSocket {
  readonly protocol: string | undefined;
}

export type RecoveryState =
  | { readonly kind: "playing"; readonly fence: RoomFence; readonly seat: number }
  | { readonly kind: "reconnecting"; readonly roomId: string; readonly attempt: number }
  | { readonly kind: "loading"; readonly fence: RoomFence }
  | { readonly kind: "ended"; readonly reason: string };
```

Use `RoomFence` only in the net-facing contract. Keep `SplitRoomFence` and `SplitNetTransport` assignable in both client and server type checks, with zero runtime net import in api-client. Keep existing loss simulation, relay and in-memory paths working under the new return types. An adapter holding a packet for simulated delivery owns it on return. Failure after acceptance ends the affected generation if the adapter cannot preserve its guarantee.

Route one validated endpoint and ticket through `Platform.connectSocket` with `["ticket." + token, "takten.v1"]`. `configure-room-regions-and-tickets` owns trusted origins, canonical u64 fields and ticket decoding. The production server checks route, actual upgrade, origin policy and offered subprotocol before consuming credentials. Reply with only `takten.v1`. Disable query tickets for this profile. Use scoped local WS only for controlled development. Redact auth, cookies, protocol headers, raw host errors and ticket-bearing URLs from errors and structured logs.

Preserve the selected protocol on the open socket for an already-open subscriber. Check the same value for deferred open. Deliver exactly one verified connect even if the host buffers the original open event. Before open retain only the intent to start the handshake. Send one Hello from that connect, rejecting other pre-open sends. Handle synchronous host failure, missing selection, text, close, failed send and scope interruption with one terminal result and no late events. Keep event byte views borrowed during their callbacks and copy only retained ranges. Web uses the selected protocol and actual `bufferedAmount`. For WeChat and Douyin inspect the host's returned open metadata case-insensitively, send exact ArrayBuffer windows and propagate asynchronous failure. Missing negotiation evidence blocks qualification for that target.

### P0 — Charge only accepted traffic

For nonempty Bun room messages translate a positive byte count to `accepted`, −1 to `queued` and zero to `dropped`. A missing peer, closed socket or exception produces a terminal outcome. Do not send empty protocol frames. Drain resumes pending work without resending accepted bytes. A Worker allowance rejection must signal failed or closed, never queued. Track the Worker's step allowance separately from a measured socket backlog. Pass unknown backlog through decorators, diagnostics and congestion checks. Watch acknowledgement progress and age on hosts without byte counters.

Stage packet number, affected component versions, actor introductions/removals, cursor and timing with the encoded frame. Commit sent state only after an accepted or queued result for the current generation. Account for reentrant transport callbacks before publishing mutations. Discard tentative state on rejection. If any speculative bookkeeping cannot be cancelled, terminate that generation immediately. A dropped replaceable frame remains dirty. A failed reliable or control write closes the affected stream and requires a new authorized view. A later asynchronous failure invalidates its generation. Packet admission never confirms simulation consumption or event presentation.

| Owner                          | Bound for the first predicted profile                                                                                   | Outcome                                                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Server socket                  | 8,192 B per inbound message, 65,536 B backpressure limit, close on limit, 60 s idle guard, 120 messages/s with burst 60 | Reject excess before dispatch. Keep compression disabled and verify compatibility before sharing limits with RPC. |
| Client receive staging         | 64 frames or 64 KiB, whichever comes first                                                                              | Reject further retention and resynchronize. Never skip a removal inside a delta chain.                            |
| Reliable results per recipient | 128 items or 16 KiB, first limit wins. Aim for 1 KiB per message, maximum 2 KiB.                                        | Close and rebuild on overflow. Protect final outcome through the authoritative state.                             |
| Replaceable snapshots          | Target 1,232 B, maximum 2,048 B                                                                                         | Coalesce only before socket submission. Preserve dirty fields, terminal stops and removals.                       |
| Recovery baseline              | 4 KiB per fragment, 8 fragments and 32 KiB total, 1 s assembly deadline                                                 | Reject oversize, mixed, invalid or incomplete candidates as a unit.                                               |

The wire owner enforces its smaller declared message limits after type dispatch. A first-profile input batch carries at most six records and 140 bytes. Prioritize control, action edges and results before replaceable changes. At ≥4 KiB buffered or oldest pending replaceable age >50 ms, skip distant work. Above 16 KiB or 150 ms pause ordinary deltas. Preserve the stall start while coalescing. On recovery to ≤2 KiB and a draining queue, send a fresh baseline before deltas. Close a peer still blocked after one second. A queued write waits for drain. For a host with unknown backlog, require renewed valid ACK progress and fresh state before releasing the blocked state. Never substitute a synthetic low-water reading. Bytes already submitted to the ordered stream cannot be recalled or overtaken. Keep separate queue and age measurements for each connection.

For predicted rooms, retain at most 64 unsent controls per connection for up to one second. Assign headers when submitted. A short queue defers the latest delta and schedules start from the actual write. Rebuild the active player's baseline after crossing a pause threshold. The frozen parts have a one-second send deadline. A separate one-second wait for `baselineApplied` starts at the accepted tail, even if transport receipts continue.

During live delivery without a byte counter, request a receipt through the existing ping after 50 ms without ACK progress. Keep one probe in flight per generation. Allow one measured round trip before applying the 50 and 150 ms thresholds to receipt delay, retaining the one-second deadline from the original stall. A newer acknowledged packet proves progress even when both callbacks share a timestamp. Observers have no command cadence to measure. Their distant updates follow actual pressure.

### P1 — Restore a playable view

Reuse `createSplitRoomFailoverController`'s single-flight lifecycle, `WorldClient.reconnect` only from lost, and `switchTransport` for live replacement. A connection token owns its callbacks and candidate Scope. A failed candidate cannot clear a healthy active peer. Validate exact requested room, ticket fence, role and expected seat before accepting Welcome, including stale same-epoch incarnations and old generations. Bundled resume targets the original match. Split promotion must meet its existing owner and epoch rules. Retire superseded callbacks before closing old transports. When the server has already retired the previous peer, keep the prior picture frozen while recovering.

Welcome advances connection identity. The predicted client stays in `loading` until the wire owner validates one complete, same-tick projection and atomically installs Self, visible entities, removals, active objects, results and event watermark. Buffer subsequent events within the same limits. Absorb events through the baseline watermark, release newer contiguous events once and apply later changes in order. Ordinary snapshots cannot absorb missing events. Missing fragments, timeout, a second cut or a stale completion abort the candidate without exposing a partial view. Reset old prediction, pending device gestures, interpolation, timing and delivery history. Send `baselineApplied`, await a matching new `start`, prefill neutral input and require rearming. An eliminated player can see results only. Leave resets the fence and invalidates every pending attempt.

### P2 — Bound interruption and retries

At two consecutive observation windows with state gaps over 100 ms or p95 extra jitter above 20 ms, reduce replaceable traffic and increase interpolation allowance. Recover gradually after three stable seconds. At 250 ms without valid state or stalled ACKs with increasing backlog, enter blocked feedback, cap extrapolation at 100 ms and bound unconfirmed prediction. Retain local aiming. Use observed timeout and stall rates. TCP message gaps alone cannot identify packet loss.

From a recoverable close, host network change, invalid foreground generation or 1.5 s of silence during play, enter the same recovery operation. Suppress the play watchdog in waiting rooms. Retry fresh tickets after 0, 250, 500, 1,000 and 2,000 ms, then at jittered two-second intervals within the original remaining grace. Respect typed retry delays. Bound each attempt by the remaining budget, cancel its Scope before replacement and stop on departure, cancellation, region change, permanent denial, version mismatch, settlement or expiry. Never reuse a consumed ticket or retry a non-idempotent match write. Use the directory's single authentication refresh policy. Signal `http`, `upgrade`, `hello` or `baseline` failure without disclosing credentials.

Effect 4.2.0 owns connection scopes, I/O, interruption, deadlines and bounded retry scheduling. Keep decoding, scheduling arithmetic, queues, prediction and frame work synchronous and Effect-free. Commit validated inputs only at safe fixed-step boundaries. Record consumption, substitutions and control changes in deterministic order for replay. Keep transport queues, retries and socket handles outside rollback. Preserve the synchronized session's rollback and repair behavior while migrating its send calls. Web and both mini games remain ES2022 with portable platform imports. Bun socket operations live in the bundled adapter. Worker builds retain portable transport code.

## Risks / Trade-offs

- Kernel backlog can hide delays → measure send results, ACK age, queue age and state gaps with a real slow reader and a healthy neighbour.
- A promotion can arrive after cancellation → gate every asynchronous completion by its operation and connection identity, release the old Scope and verify no surviving retry worker.

## Migration Plan

**Subtraction ledger.** Replace the unbounded pre-open array, fabricated zero statistics, optimistic sent bookkeeping, duplicate socket setup and game retry timers. Migrate `ServerWsTransport`, the Worker bridge, `SplitNetTransport`, relay, memory, testing and `badConnection` decorators, delivery and session callers together. Keep `autoReconnect` scoped to its existing synchronized ClientSession callers.

**Revert boundary.** Stop new joins and drain affected sessions. Restore matching platform, net, api-client, server adapters and client builds as a unit. Discard candidate baselines and delivery generations, then obtain fresh tickets under the compatible profile.
