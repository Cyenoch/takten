# Design

## Context

`packages/net/src/replication.ts` drives one `WorldSession` with `Link`, `Delivery` and `Replicas` per connection or World. State packets currently carry a zero timing step. A client owner submits components and the host can omit subsequent owner updates. `Delivery.readHeader` mutates acknowledgment state during parsing. `Replicas.readFromHost` can create or destroy an entity before the last record is read.

## Goals / Non-Goals

A player controls an authenticated seat. The host owns every replicated entity. P0 uses a single ordered binary connection, 60 fixed steps and 30 snapshots per second for the first game. Keep the ordinary replication mode for client owners, claims and spectator callers. `hostGame` and `joinGame` retain their independent message table and input timeline.

## Decisions

### Freeze the declaration and wire together

`@takten/net` owns `replication.ts`, `replicas.ts`, `protocol.ts`, `delivery.ts` and the binary codecs. Consume `PredictionSpec`, `InputFrame`, `SeatInput`, `SelfFrame` and `HostProjection` from `declare-predicted-worlds`. The following decoded values are internal to that same package. Numbers in the byte tables are unsigned little-endian integers unless signed or floating point is explicit.

```ts
import type { ComponentSchema, ComponentSnapshot } from "@takten/ecs";
import type { NetMessage } from "@takten/net";
import type { InputFrame, SelfFrame } from "./prediction";

export interface PacketHeader {
  readonly step: number;
  readonly sentAt: number;
  readonly echo: number;
  readonly echoAge: number;
  readonly rate: number;
  readonly packet: number;
  readonly newest: number;
  readonly before: number;
}

export type RoomControl =
  | { readonly op: "ping" | "pong"; readonly nonce: number }
  | { readonly op: "ready"; readonly versionCode: number }
  | { readonly op: "start"; readonly firstTick: number }
  | { readonly op: "resync"; readonly reason: number }
  | { readonly op: "baselineApplied"; readonly tick: number };

export type PredictionPacket<C, S, RecordValue> =
  | {
      readonly kind: "input";
      readonly header: PacketHeader;
      readonly suppressed: boolean;
      readonly frames: readonly [InputFrame<C>, ...InputFrame<C>[]];
    }
  | {
      readonly kind: "snapshot";
      readonly header: PacketHeader;
      readonly self: SelfFrame<S>;
      readonly part: "delta" | "only" | "first" | "middle" | "last";
      readonly records: readonly RecordValue[];
    }
  | {
      readonly kind: "control";
      readonly header: PacketHeader;
      readonly controlGen: number;
      readonly control: RoomControl;
    };

export interface EventIdentity {
  readonly eventSeq: number;
  readonly tick: number;
  readonly actorId: number;
  readonly controlGen: number;
  readonly inputSeq: number;
}

export interface HostOutcomeWriter {
  send<S extends ComponentSchema>(
    message: NetMessage<S>,
    values: ComponentSnapshot<S>,
    to: number,
    action: Pick<EventIdentity, "actorId" | "controlGen" | "inputSeq">,
  ): void;
}

export interface ClientOutcomeReader {
  onMessage<S extends ComponentSchema>(
    message: NetMessage<S>,
    handler: (values: ComponentSnapshot<S>, from: number, identity: EventIdentity) => void,
  ): () => void;
}
```

Here `./prediction` denotes the shared declaration module in net. The packet type describes player traffic after validation. The event decoder combines `EventIdentity` with the declared message payload. The room manager owns seat and connection generations. The control generation comes from the seat's current input binding and changes on takeover or reset. The room incarnation scopes all three. Keep network IDs monotonic for the match. Never reuse a destroyed ID or transmit an ECS handle.

The last two interfaces describe overloads on the existing `WorldHost.send` and `WorldClient.onMessage`. Require a recipient and authorized action metadata for predicted outcomes. The game projects each permitted payload at the committed step. Net assigns the tick and per-recipient number, and the callback receives the verified identity. Reject the ordinary broadcast form and client-originated outcome messages in this profile. Existing sessions retain their usual message signatures.

### Validate the complete envelope

Reuse the protocol 5 Hello and existing Welcome. Hello is type 1, magic `0x4e474745:u32`, protocol `u16`, fingerprint and client text, then spectator `u8`. Each text uses a `u8` count of UTF-16LE code units. Welcome is type 2, seat `u8`, fence epoch `u64` and incarnation text. The ticket establishes identity. Validate the fingerprint and room fence before promotion. Type 3 stays exclusive to ordinary replication. Type 4 carries declared outcomes. Only a matching predicted session accepts types 5, 6 and 7.

One WebSocket message carries exactly one application frame with no padding. Types 5–7 share this 28-byte prefix.

| Offset     | Width   | Meaning                                                                |
| ---------- | ------- | ---------------------------------------------------------------------- |
| 0          | 1       | InputBatch 5, Snapshot 6 or Control 7                                  |
| 1          | 4       | Last committed server tick, or last server tick consumed by the client |
| 5, 9, 13   | 4, 4, 2 | Sender monotonic milliseconds, echoed timestamp, echo age in ms        |
| 15         | 1       | Sender rate in Hz                                                      |
| 16, 20, 24 | 4 each  | Packet number, newest packet received and preceding receipt bitmap     |

Share one Delivery sequence per direction across these types. Bitmap bit `i` denotes `newest - 1 - i`. Retain 64 outgoing records. Ignore stale generations before interpreting their acknowledgments. Unwrap low 32-bit timestamps independently from sequence numbers. Start packet numbers at one, use zero for no prior receipt and reject acknowledgments for unsent packets. End or reset the relevant sequence domain before exhaustion. Only record a send accepted by the transport. A queued send counts once. A failed send cannot confirm a component version.

Separate reading from publishing in Delivery and Replicas. Validate the current peer, direction, phase, generation, size, counts, exact end, masks, IDs, field domains and capacity into bounded scratch space. Check the last record and reserve the full application work before changing the link, versions, queues, World or user callbacks. A structural failure isolates the offending connection and discards the candidate. Socket callbacks retain owned bytes and enqueue work. Install validated data at a safe boundary before simulation. Bound pending client data to 64 frames or 64 KiB, whichever fills first. Overflow requests a new baseline or ends the connection. Skipping an arbitrary delta could lose a removal.

### Establish control and consume input

Control appends `op:u8, controlGen:u32, value:u32` for 37 bytes. Both sides can ping (0) and pong (1) with a nonce. Players send ready (2) with the loaded version code from the shared fingerprint. The host sends start (3) with the scheduled tick for sequence one. Either side can request resynchronization (4) with a reason. The client sends baselineApplied (5) with the installed tick. Validate exact phase, role, tick and generation. Use generation zero before assignment. Waiting rooms can exchange liveness and readiness with zero simulation steps.

`commit-authenticated-room-seats` owns readiness, roster lock and rights. Route ready to the current committed binding and encode its version code using the same 32-bit registration signature checked in Hello. Apply `MatchSeats.onControlChange` at the next safe boundary. After placement, send the complete initial view, await its matching baselineApplied, then start with enough lead for neutral prefill. A returned player follows the same exchange for the new generation. Keep inactive seats neutral during loading. The start mapping advances once per scheduled step. A frozen room consumes nothing.

Use the continuous host clock supplied by `discipline-authoritative-room-ticks` for liveness. Send a probe after one second of quiet and expire a silent peer or pending Hello after five seconds. At committed tick n, a rise in `floor(n * snapshotRate / stepRate)` makes a snapshot due. A catch-up wake sends ordered outcomes for every successful step and at most one latest replaceable snapshot.

InputBatch appends `controlGen:u32, firstSeq:u32, count:u8, flags:u8`. Only bit zero is defined for suppressed input. Each consecutive record has `viewTick:u32, viewFraction:u8` in 1/256 ticks followed by the declared command. Size is `38 + count * (5 + command.byteLength)`. Send 1–6 records, normally the new command plus the preceding two original records. Coalesce up to four new commands when steps share a frame. Flush action edges this frame outside the 15 ms message collector. Suppression neutralizes newly sampled commands before encoding and never changes historical bytes.

Keep the last 64 canonical commands per seat, with at most eight future sequence positions from the next expected number. Admit overlaps atomically. Ignore exact duplicates, reject conflicting bytes for a retained command and disregard retired sequences. A late command for a substituted slot receives the prior disposition and cannot fire. A hole contributes nothing past the gap to `queuedTicks`. A sequence outside the future window requests resynchronization.

At the pre-step hook visit bound seats in ascending order. `consume` writes the command or its declared substitute to Arena input. Retain movement and facing for at most two missing steps, clearing every edge, held trigger and interaction immediately. Use neutral values thereafter. Three successive missing slots or depth at least six for three consecutive steps triggers a control reset with an explicit invalidated range. Clear old input, deliver a fresh baseline and require a new start. Existing actions continue according to the authoritative game rules.

Only publish the consumed sequence after a successful step. Bit `i` of `skippedMask` covers `ackInputSeq - i` for the last 32 decisions. Report contiguous depth after consumption. A physical packet receipt, an executed input and a handled event advance independent counters. Equal input ACKs on newer ticks can carry damage, elimination or settlement.

### Encode one private state and selected public components

Snapshot uses the following fields after the common header.

| Offset                 | Layout                                                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| 28, 32, 36             | `controlGen, ackInputSeq, skippedMask` as three u32 values                                     |
| 40, 41                 | `queuedTicks:u8` and flags for first part, last part, forced switch and eliminated in bits 0–3 |
| 42, 46                 | `eventWatermark:u32, selfNetId:u32`                                                            |
| 50                     | Exactly `self.byteLength` bytes of private state                                               |
| `50 + self.byteLength` | `recordCount:u8` and the public records                                                        |

Bind `selfNetId` through the same replica map. Omit that player's duplicate public motion. A death carries final private results and retires prediction. Map correction reason in order of death, baseline, forced jump and ordinary update. Preserve eliminated results through recovery. No predicted input is accepted from spectators. The initial player profile selects zero spectators. Existing spectator sessions retain their authorized visibility and acknowledgment path.

For each public record use `id:u32, flags:u8`. GONE (2) ends at five bytes. HEADER (1) adds `owner:u8=0, headerVersion:u8, kind:u16`. Ordinary update (0) requires a known identity. Append `changed:u16, present:u16, jumps:u8` and, in ascending slot order, the absolute bytes of each changed and present slot. Interpolated slots append `movingFor:u16` milliseconds. Check masks against the declaration. Changed and absent removes a component. Force a pose on a jump even when bytes match. Preserve actor identity across interest exit and re-entry with a complete fresh header. A late ACK cannot resurrect forgotten slots.

Use `priority` to filter and order committed projections. Bound ordinary snapshots to 2,048 bytes with a target of 1,232. Send required removals and urgent updates first. Within each priority, rotate whole records on accepted deltas as specified in `declare-predicted-worlds`. Retain deferred versions for later. Share quantized bytes across recipients. P0 samples continuous fields linearly by server tick, angles by shortest arc and discrete fields from the earlier sample. Keep discontinuities explicit and use one display sample. Further scheduling belongs to `prioritize-and-interpolate-remote-actors`.

### Replace a baseline atomically

Freeze one visible view at one committed tick and reset that recipient's pending version knowledge. Partition on whole record boundaries. Repeat the tick, private block, input metadata and watermark across parts. Use both boundary bits for one part. On ordered WSS, unflagged snapshots inside an open series are continuations. Forbid interleaved deltas, duplicate IDs, mismatched headers, a second first part or an unmatched tail. Buffer later events. Limit each part including headers to 4 KiB, the complete series to 32 KiB and eight parts, with a one-second assembly deadline. Report excessive counts, scene and actor context on the host.

Validate and preflight the complete candidate before publishing it, including mapping changes, absences and event coverage. Receipt of an individual part authorizes transport progress only. Keep the old view until a valid tail. On success replace the visible set, reset prediction and sample history, absorb outcomes through the baseline watermark and release later events in order. Send baselineApplied once. Queue changes committed since the frozen tick for a subsequent delta. On failure discard the series, keep control inactive and enter bounded recovery. The transport change owns reconnection policy.

### Deliver reliable outcomes per recipient

Type 4 begins with a single type byte followed by one or more entries. Each entry has `index:u8`, then five u32 fields in `EventIdentity` order and its fixed payload. Filter and redact first. Assign consecutive event numbers from one per recipient and match. World events can zero action identifiers. Validate the whole message before dispatch. Use the original input sequence for a delayed result. Provide exactly one terminal accepted, rejected, expired or cancelled disposition for each actionable edge or actual shot. Substitutions and generation resets explicitly settle missing ranges. Suppress duplicate presentations by action identity and event sequence. A result never applies damage twice.

Send committed events before associated snapshots without waiting for a snapshot interval. Aim for 1 KiB per message, cap at 2 KiB and bound each pending reliable queue to 128 entries or 16 KiB. End an overloaded connection and restore results from a baseline. A normal snapshot watermark states which outcomes are reflected in state. It cannot consume an undelivered event. Only a complete baseline absorbs older presentation. Keep durable results available after close.

### First profile and independent byte fixtures

Frostline supplies these acceptance values through the shared declaration. Other games derive their sizes from their own fields.

| Block            | Ordered contents                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command, 12 B    | `moveX,moveZ:i8` in -127…127, `aimYaw:u16` per turn, `buttons:u16` bits 0–10, `equip:u8` 0–6, `throwRange:u8` over 2.5–12 m, `lootId:u32` with zero absent |
| Self, 0–79       | Ten finite f64 values for center xyz, velocity xyz, heat, recoil and dash xz                                                                               |
| Self, 80–93      | Yaw u16 then range, health, armor, kills, weapon, last gun and six stock counts as u8                                                                      |
| Self, 94–102     | Busy, cooldown and dash wait as u16 then dash, trigger and motor phase as u8                                                                               |
| Self, 103–111    | Four u8 input buffers, active throw sequence u32 and one flag byte for grounded, alive, released and require-neutral                                       |
| Public slots 0–4 | Pose 14 B, Action 8 B, Round 24 B, FragMotion 16 B, Supply 8 B. Pose and FragMotion include the additional moving duration on transmission                 |
| Events 0–10      | ActionResult, Fired, Impact, Eliminated, Loot, Ring, Launched, Detonated, MatchEnd, SoundCue, Wounded                                                      |

Use 65,536 yaw units from +X toward +Z and signed centimetres for public coordinates and velocities. Reject reserved bits, -128 movement and coordinate overflow. Normalize decoded movement to the unit disk. Preserve a fast press independently from held fire. The client and authoritative rules consume these canonical values. Validate alive against health and keep placement independent of contact.

For the spatial profile, Pose holds XYZ, achieved velocity XYZ and yaw. Action holds slot, weapon, flags and action phase as four u8 values followed by start tick u32. Use bits 0–4 of flags for alive, dash, hurt, trigger and bot, bit 5 for grounded and bits 6–7 for motor phase in placement, supported, rising, falling order. This carries the complete `MotionSample3D` across the two slots without inferring contact from speed. The action phase still identifies idle, reload, throw or use. Include those encodings in the registration signature.

Frostline passes its existing public component declarations to `PredictionSpec.remoteMotion`. The game selects the fields and bit masks. Net compiles those references through the shared declaration, so other profiles can use different names, component order and packing.

```ts
import type { ReplicatedComponent } from "@takten/net";
import type { RemoteMotion3D } from "./prediction";

declare const Pose: ReplicatedComponent;
declare const Action: ReplicatedComponent;

export const remoteMotion = {
  center: [
    [Pose, "x"],
    [Pose, "y"],
    [Pose, "z"],
  ],
  velocity: [
    [Pose, "vx"],
    [Pose, "vy"],
    [Pose, "vz"],
  ],
  yaw: [Pose, "yaw"],
  phase: [Action, "flags", 0xc0],
  grounded: [Action, "flags", 0x20],
} as const satisfies RemoteMotion3D;
```

The examples below are independent hexadecimal expectations. `00*N` means N zero bytes. The input contains one record at view tick 8.5. The reply is a delta at tick 12 with actor 11, a supported healthy player with 30 rifle rounds. Known actor 12 has only Pose in slot 0, so both `changed` and `present` are `0x0001`. Its 26-byte public record updates the position, but `sampleRemote(12, 12)` returns `undefined` until Action is present too. The fixtures assume prior packet history and the start mapping are established.

```text
Client to host, 55 B
05 0a000000 e8030000 84030000 0500 3c 03000000 02000000 01000000
07000000 01000000 01 00
08000000 80 7f00 0000 0300 00 00 00000000

Host to client, 189 B
06 0c000000 f2030000 e8030000 0100 1e 03000000 03000000 03000000
07000000 01000000 00000000 00 00 00000000 0b000000
00*80 0000 00 64 00 00 01 01 1e 06 08 00 00 00
00*8 01 00*8 03
01 0c000000 00 0100 0100 00 8fff 0000 6400 0000 0000 0000 0000 0000
```

The fixed snapshot costs 163 bytes. An ordinary Pose costs 26 bytes. Three 17-byte records at 60 batches/s cost 5,340 bytes/s per client. Six records reach 140 bytes. These are application bytes, excluding transport overhead.

Use the gameplay `slots` order from `examples/frostline/src/state.ts` with one-based equipment codes. Button bits 0–10 encode fire held, fire pressed, dash, reload, swap, use, throw released, take, drop, inspect and touch fire. Range code q means `2.5 + q * 9.5 / 255` metres. Zero loot ID means no selected target. Public Round carries stage, ring, alive and route bytes, elapsed and phase-end ticks, four signed XZ coordinates and two unsigned centimetre radii. FragMotion carries signed XYZ position and velocity with an explosion tick. Supply carries signed XYZ position, kind and dropped bytes.

For the first profile use these event payloads after the 21-byte indexed envelope. Bare fields below occupy one byte. Each `xyz` is three signed 16-bit centimetre values. These are fixture expectations for the game declaration.

| Index | Event               | Extra fields in order                           | Audience                                          |
| ----- | ------------------- | ----------------------------------------------- | ------------------------------------------------- |
| 0     | ActionResult        | action, result, reason, object ID u32           | Player                                            |
| 1     | Fired               | weapon, xyz, yaw u16, spread seed u32, heat u16 | Shooter and visible observers                     |
| 2     | Impact              | victim ID u32, pellet, xyz, damage u16, flags   | Visibility-filtered recipients                    |
| 3     | Eliminated          | victim ID u32, cause, alive                     | Affected players and permitted feed               |
| 4     | Loot                | item ID u32, kind, outcome                      | Collector and authorized viewers                  |
| 5     | Ring                | stage, ring, end tick u32                       | All                                               |
| 6, 7  | Launched, Detonated | projectile ID u32, xyz                          | Thrower and local observers                       |
| 8     | MatchEnd            | winner slot, rank, kills, damage u32, reason    | Each participant's own result                     |
| 9     | SoundCue            | kind, bearing, distance band                    | Audio-only observers with zero action identifiers |
| 10    | Wounded             | direction, damage u16, flags                    | Victim                                            |

The game may withhold an event or zero an undisclosed identity. Hidden shots reach audio-only observers through SoundCue. Preserve the thrower's original action key through projectile release and detonation, including after a change of control.

### Determinism and runtime boundaries

`@takten/core` runs the fixed step once. `@takten/replay` records resolved Arena input before gameplay, including substitutions, control changes, seed and any selected historical sample used in adjudication. Compare an offline replay of those decisions to the committed authoritative projection. A partial client view has a different layout. Store rollback-relevant state in the Arena or exact restore hooks. Keep local display samples outside simulation. Stage outputs at `onAfterStep` and release them only after `app.step()` returns successfully, including late hooks. Discard staged work on failure. The room scheduler owns catch-up and freeze decisions.

Effect 4.2.0 owns lifecycle, connection I/O and cancellation. Packet codecs, sequence handling, projections, step input and presentation math use synchronous TypeScript, fixed dt and `@takten/math`. Web, WeChat and Douyin use platform binary WSS. Treat unavailable buffering metrics as unknown. Do not infer packet loss or reorder already sent bytes.

## Risks / Trade-offs

- A reliable stream can stall behind a large view. Bound parts and queued bytes, send outcomes first and retain the last complete view during recovery.
- A full World restore couples input correction to the whole simulation. Reconcile only the private checkpoint and unacknowledged commands in the client predictor.

## Migration Plan

### Developer workflow and boilerplate removed

Use `hostWorld` and `joinWorld` with the shared plugin. Remove predicted-mode client component uploads, empty state tails, duplicate interpolation, secondary game sockets, per-game ACK code and repeated pickup or damage messages. Exercise ordinary ownership, claims, authenticated switching and spectator sessions through the original public paths.

### Revert boundary

Release the declaration, fingerprint, packet mode, client and host together. Stop admission and drain affected rooms before switching back to a matching pair. Keep old and new protocol histories distinguishable. Never reinterpret a partial baseline under another declaration.
