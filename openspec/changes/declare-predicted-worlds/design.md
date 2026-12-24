# Design

## Context

`packages/net/src/replicationPlugin.ts` already registers `Networked`, assigns ordered component and message slots, and gives each App its own session. `replicate` currently encodes an entire component. `schemaCodec.ts` handles fixed scalars and arrays, and rejects local entity references. A predicted player needs a smaller public projection and a private restart point for the next command.

## Goals / Non-Goals

Share one typed declaration between a headless Bun room and Web, WeChat and Douyin clients. The declaration describes gameplay intent, public data, private state and outcomes. Packet processing belongs to `replicate-authoritative-player-inputs`. The model factory supplies the client transition used by `reconcile-local-input-and-presentation`. The game selects rules and collision content.

## Decisions

### One declaration and one plugin

`@takten/net` owns the following public contract. `App` and `Plugin` come from `@takten/core`, `EntityId` from `@takten/ecs`, `Vec3` from `@takten/math`. Use the existing net types for sessions, messages and replicated components. The declaration returns the plugin produced by the prediction branch of `replicationPlugin`.

```ts
import type { App, Plugin } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import type { NetMessage, ReplicatedComponent, WorldClient, WorldHost } from "@takten/net";

export type DecodeResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "malformed"; readonly field: string; readonly offset: number };

export interface FixedLayout<T> {
  readonly signature: string;
  readonly byteLength: number;
  readonly encode: (value: T, target: Uint8Array) => void;
  readonly decode: (source: Uint8Array) => DecodeResult<T>;
}

export interface InputFrame<C> {
  readonly controlGen: number;
  readonly inputSeq: number;
  readonly viewTick: number;
  readonly viewFraction: number;
  readonly command: C;
}

export interface SelfFrame<S> {
  readonly tick: number;
  readonly controlGen: number;
  readonly actorId: number;
  readonly ackInputSeq: number;
  readonly skippedMask: number;
  readonly queuedTicks: number;
  readonly eventWatermark: number;
  readonly correction: "normal" | "jump" | "baseline" | "death";
  readonly state: S;
}

export type SeatInput<C> =
  | { readonly kind: "command"; readonly frame: InputFrame<C> }
  | { readonly kind: "substitute"; readonly inputSeq: number; readonly held: C }
  | { readonly kind: "inactive" };

export interface HostProjection<C, S> {
  consume(seat: number, tick: number, input: SeatInput<C>): void;
  readSelf(seat: number): { readonly actorId: number; readonly state: S };
  priority(id: EntityId, seat: number, known: boolean): "hidden" | "urgent" | "near" | "far";
}

export interface PredictionModel<C, S, Cue> {
  advance(state: S, frame: InputFrame<C>, dt: number, emit: (cue: Cue) => void): S;
}

export type MotionField = readonly [component: ReplicatedComponent, field: string];
export type MotionVector = readonly [x: MotionField, y: MotionField, z: MotionField];
export type MotionBits = readonly [...MotionField, mask: number];

export interface RemoteMotion3D {
  readonly center: MotionVector;
  readonly velocity: MotionVector;
  readonly yaw: MotionField;
  readonly phase: MotionBits;
  readonly grounded: MotionBits;
}

export interface PredictionSpec<C, S, Cue> {
  readonly version: string;
  readonly stepRate: number;
  readonly snapshotRate: number;
  readonly command: FixedLayout<C>;
  readonly self: FixedLayout<S>;
  readonly components: readonly ReplicatedComponent[];
  readonly remoteMotion?: RemoteMotion3D;
  readonly events: readonly NetMessage[];
  readonly model: (app: App) => PredictionModel<C, S, Cue>;
}

export interface MotionSample3D {
  readonly center: Readonly<Vec3>;
  readonly velocity: Readonly<Vec3>;
  readonly phase: "placement" | "supported" | "rising" | "falling";
  readonly grounded: boolean;
  readonly yaw: number;
  readonly tick: number;
  readonly actorId: number;
  readonly jump: number;
}

export interface PredictionStats {
  readonly rttMs: number | undefined;
  readonly jitterMs: number;
  readonly stateAgeMs: number;
  readonly inputDepth: number;
  readonly lateFraction: number;
  readonly replayedSteps: number;
  readonly correctionMetres: number;
  readonly bufferedBytes: number | undefined;
}

export interface ClientPrediction<C, S, Cue> {
  submit(command: C, displayedTick: number): InputFrame<C>;
  state(): S | undefined;
  sampleRemote(id: number, displayedTick: number): MotionSample3D | undefined;
  onCue(consume: (cue: Cue, frame: InputFrame<C>) => void): () => void;
  stats(): PredictionStats;
}

export interface PredictedWorld<C, S, Cue> {
  readonly plugin: Plugin;
  readonly fingerprint: string;
  bindHost(host: WorldHost, projection: HostProjection<C, S>): () => void;
  bindClient(client: WorldClient): ClientPrediction<C, S, Cue>;
}

export declare function definePredictedWorld<C, S, Cue>(
  spec: PredictionSpec<C, S, Cue>,
): PredictedWorld<C, S, Cue>;
```

`submit` stamps the last successfully presented sample as a whole tick plus the floor of its fractional part times 256. Prediction and sending use the same quantized command. Only a controlling player with a committed baseline and start mapping can submit. Until then `state()` is absent or the last committed view during recovery. `sampleRemote` borrows one displayed sample for this frame. A spatial declaration supplies position, velocity, facing, phase and ground contact through explicit public fields. An actor without that projection returns no motion sample. A callback retaining a sample copies it.

### Compile the selected fields

Extend `schemaCodec` with a public `fixedLayout` constructor. Use one ordered tuple of named descriptors for scalar kind, fixed length, range, enum order, flags and quantization. Infer the decoded type from that tuple. An explicit group or packed bit field can project a nested value. The command descriptor identifies a neutral value per field and marks only movement and facing for short holds. This gives the host a typed `held` command without guessing which fields trigger actions. Treat layout objects as compiler products. Freeze the plan before either role binds. Derive both directions, offsets, debug names, defaults, hold policy, signature and byte length in that traversal. Never generate code dynamically on a client.

Extend `replicate` with a typed projection of selected ECS columns onto a declared wire layout. Resolve the field paths, scales and interpolation choices at registration. Bind column readers per World. Read a committed projection once per changed actor and share those bytes across recipients. Permit only explicitly selected public values. Exclude local `eid` fields even in arrays, private state and presentation-only columns. Use `Networked.id` for cross-machine identity. Reuse `defineNetMessage` for ordered, reliable host outcomes. Net supplies envelope fields. Game code defines payloads and audience policy.

Specify signed rounding to nearest with ties away from zero, finite ranges and exact array lengths. Quantize a decoded command once before prediction. Preserve its canonical bytes for overlap. An invalid encode reports the field and leaves the target intact. Decode requires an exact-size view, respects its byte offset and reports the first offending field and relative byte. Use the existing DataView codecs. A second schema generator would still need column selection, privacy, prediction and delivery metadata.

### Bind remote motion to public fields

Resolve each `remoteMotion` component reference against `components` and each field name against that component's public projection at registration. Compile the ordered XYZ readers for center and velocity and the yaw reader using their declared numeric decoding and units. Read phase and contact from unsigned fields with contiguous masks of two bits and one bit respectively. Shift the selected bits down to bit zero. Phase codes 0–3 mean placement, supported, rising and falling. Contact is true for one. Reject missing or private fields, incompatible types, out-of-range masks and overlapping selections on the same field at the precise declaration path.

`sampleRemote` uses the current actor's committed public values at the requested display tick, including values retained across deltas. Take discrete values from the earlier sample and identity and jump from the replica record. A missing descriptor, absent required component or discontinuity without a complete new sample yields `undefined`. Never synthesize motion from a previous lifetime.

### Compute a shared compatibility identity

`version` binds the game rules revision and the resolved simulation inputs shared by both roles, including the selected collision catalog, placement and solver revision. `@takten/build` supplies these from the captured project inputs. Use an unambiguous length-delimited encoding of mode, wire revision, version, both rates, ordered command and Self layouts, component slots and interpolation, and event order, direction and reliability. Include range, flag, enumeration, hold and quantization semantics even if widths match. Derive the bounded `world/` fingerprint through the existing registration path. Validate every Hello text before its 255 UTF-16 unit limit. Equality is a compatibility check. Identity and admission come from authenticated tickets.

Include the presence of `remoteMotion` and its resolved slot, public field index and mask for each semantic in fixed order, including XYZ axis order and phase code order. Serialize these values independently of object identity. A changed binding invalidates compatibility even when all packet widths match.

Keep target build IDs, recording layouts, presentation plans and the complete host simulation fingerprint separate. `audit-target-specific-game-budgets` supplies the pinned target graph. `compile-scene-presentation-bindings` supplies resolved simulation inputs. A visual edit can change the delivered files independently of the wire identity.

### Bind before traffic

Use `appBuilder.use(world.plugin)` once, then `hostWorld` or `joinWorld` and the corresponding bind. In predicted mode defer the transport subscription until binding installs the handlers. A transport can signal connect synchronously when subscribed. Bind within `bindRoom` before the manager publishes a room. An App can have one live binding of the matching role and declaration. Each App owns its history, counters and callbacks. Only client binding constructs `model(app)`. Host unbind, client close and scope disposal retire their own listeners and pending work once. A binding failure closes the candidate before any Hello can be sent.

`consume` supplies Arena input before the fixed step. `readSelf` reads the committed boundary. `priority` is the sole player visibility and ordering decision. Derive the existing visibility filter from it. The profile rejects a second player filter, player ownership transfers, claim channels and conflicting session rate overrides. Spectator visibility remains separately authorized. Ordinary replication retains its existing options.

### Validate before running

`@takten/core` owns `AppBuilder.checkCapabilities`. Online roles explicitly select `rollback: false` and `deterministic: false` with the declared fixed step. Preserve the deterministic offline assembly. `@takten/build` checks both role declarations through the ordinary configuration audit and staged import graphs. `@takten/cli` forwards located `Problem` entries through `checkProject` for CLI and MCP. Include revision, target, role, file, field, actual value and expected bound. A missing role fails inspection. Configuration opens no devices, sockets, service credentials or model.

Check positive integral rates up to 60 Hz with snapshot rate at most the step rate, at most 14 component slots and 255 message definitions, unique ordered names and finite representable ranges. Check the largest fixed input batch, event and single record against the packet budgets in the wire change. Check the complete baseline against actual visibility at runtime. The dedicated host reserves seat zero, so 32 remote participants use 33 host slots and the limit is 63 remote players. Input synchronization retains its 16-seat limit.

### Runtime boundary

Effect 4.2.0 owns per-App service initialization under `buildApp`, tool I/O and scope cleanup. Composition and audit stay device-free. Codecs, column reads, packet math, prediction and frame sampling are synchronous TypeScript. Simulation uses seeded inputs, fixed steps, `@takten/math` and Arena data or exact restore hooks. A network baseline never restores the full World. Web and both mini games use one binary WSS connection via the platform with portable ES2022 imports.

## Risks / Trade-offs

- A same-width enum reorder could silently reinterpret a command. Include semantic metadata in the fingerprint and compare a changed-order fixture.
- A single exported declaration can leak mutable state between rooms. Close one of two bound rooms during traffic and compare the other's commands and events with an isolated run.

## Migration Plan

### Developer workflow and boilerplate removed

Replace per-role field tables, serializers, interval constants, manual fingerprints and visibility callbacks with the single shared declaration. The starter refers to the declaration and generated diagnostics. Frostline imports equipment definitions from its gameplay module and supplies transition logic. Keep one example with a different layout to demonstrate that packet sizes derive from the declaration.

### Revert boundary

Freeze the contract with `replicate-authoritative-player-inputs` before implementing either side. Publish matching host, clients, build checks and fixtures together. Drain affected rooms before restoring the prior matched set. Reject incompatible Hello and recorded inputs before binding.
