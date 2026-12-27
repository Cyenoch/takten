# Design

## Context

`packages/input/src/plugin.ts` samples before the step and updates input history in `first`. `LiveInput.justPressed` is frame-based and omits trigger and stick bindings. `PlayerInput.sample` in `player.ts` consumes gesture, edge and delta state. `packages/net/src/replication.ts` interpolates replicas before steps and collects ordinary messages for 15 ms. `smoothing.ts` handles 2D rollback. The predicted profile needs a local checkpoint, a displayed instant and stable action identity across all these boundaries.

## Goals / Non-Goals

Give a 60 Hz client immediate feedback at 30, 60 and 120 Hz display rates, including frames with no step. Reconcile one actor. Keep gameplay eligibility and cue mapping in the game. `declare-predicted-worlds` owns the single declaration. `replicate-authoritative-player-inputs` owns command encoding, the host input queue, substitutions, Self and reliable events. `prioritize-and-interpolate-remote-actors` owns later remote scheduling and interpolation refinements.

## Decisions

### Read pending input once

`@takten/input` extends `LiveInput` with a borrowed preview, using the existing binding and per-seat layout plan. `@takten/net` owns the model, session-local predictor, clock and display correction. The following strict TypeScript contracts show the consumer side of the shared frame types and internal operations. Define each shared type once alongside the predicted-world declaration.

```ts
import type { ActionDefs, Actions, InputReader } from "@takten/input";
import type { Vec3 } from "@takten/math";

export interface PendingActions {
  preview<D extends ActionDefs, C extends string>(
    actions: Actions<D, C>,
    player: number,
  ): Omit<InputReader<D, C>, "consume" | "buffered" | "combo">;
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

export interface PredictionModel<C, S, Cue> {
  advance(state: S, frame: InputFrame<C>, dt: number, emit: (cue: Cue) => void): S;
}

export type Correction<S> =
  | { readonly kind: "applied"; readonly state: S; readonly replayed: number }
  | { readonly kind: "catchingUp"; readonly remaining: number }
  | { readonly kind: "reset"; readonly cause: "gap" | "overrun" | "generation" };

export interface Predictor<C, S> {
  predict(input: InputFrame<C>): S;
  reconcile(snapshot: SelfFrame<S>): Correction<S>;
  continueReplay(): Correction<S>;
  reset(snapshot: SelfFrame<S>): void;
}

export interface SmoothCorrection3D {
  correct(
    before: Readonly<Vec3>,
    after: Readonly<Vec3>,
    reason: SelfFrame<unknown>["correction"],
  ): void;
  sample(predicted: Readonly<Vec3>, realDt: number, out: Vec3): void;
  reset(): void;
}

export interface ClockSample {
  readonly serverTick: number;
  readonly clientSentMs: number;
  readonly serverReceivedMs: number;
  readonly serverSentMs: number;
  readonly clientReceivedMs: number;
  readonly queuedTicks: number;
}

export interface ClockDiscipline {
  observe(sample: ClockSample): void;
  sample(nowMs: number): {
    readonly serverTick: number;
    readonly displayTick: number;
    readonly inputSpeed: number;
    readonly bufferMs: number;
  };
  reset(): void;
}
```

The game binds once through `definePredictedWorld(...).bindClient(client)`. Use its `submit(command, displayedTick)`, `state()`, `sampleRemote`, `onCue` and `stats`. All mutable storage belongs to this App and control stream. The dedicated server keeps `HOST` ownership. The authenticated binding selects the local actor independently of local device index zero or game slot.

After UI capture, separate evaluating mapped values from consuming pending transitions in the sampler and recognizers. Preview the current seat from scratch storage, including counts, trigger strength, vector dead zones, release vectors and gesture state. Repeated reads must preserve last-step tracking, pending deltas, button counts, recognizers and history. Discard cancelled gestures, UI-owned presses and input from prior scene, device or timeline generations. Rearm after release or recentering. Send neutral commands while a local menu suppresses gameplay. On host suspension discard elapsed background time and resume through connection validation.

Keep `input.sample` and `input.history` as the single normal fixed-step path. Apply already owed older steps using previously available intent, clearing spent edges, and expose fresh edges only to the first eligible sample. Latch the eligible boundary before catch-up. Read `readInput` in the input phase, normalize once, quantize before prediction and use identical bytes for transport and retransmission. An exclusive `samplePlayer` caller must suspend the normal hook and restore it on exit. Never poll during replay. Preserve the v4 and optional v5 pointer blocks from `record-spatial-pointer-and-camera-samples`. Convert a routed spatial sample to legal world intent at the game boundary. Keep layout data separate from wire protocol 5.

Tag a pending activation by local seat, action and occurrence before its first preview. Capture the last successfully presented remote time from `RenderApi.onPresented` for that seat and view. Carry that instant through binding, even across a failed draw or a newer frame. Encode the whole tick and the floor of its fractional part times 256. Use the session's uncalibrated fallback before a valid sample. Keep pending activation identity and associated view time local until a canonical command exists. A zero-step frame may preview at most one collision-constrained movement from the current bare prediction, with no new sequence, cumulative advancement or simulation write. Flush committed edges in the same frame, allowing ordinary adjacent steps to share a batch.

### Reconcile a bounded suffix

Stage validated messages in order. Before local sampling at a safe frame boundary apply all public deltas and event sequences, then reconcile once with the newest Self for the current room, actor and generation. A newer tick with the same ACK can change health or end control. Ignore obsolete generations. Seed a new one only from its validated baseline. Packet receipt, consumed input and event consumption have separate watermarks.

Retain 64 canonical commands, predicted checkpoints and action identities per local stream. Compare prediction error at the acknowledged sequence. An ACK covers executed and explicitly substituted slots including bit `i` of `skippedMask` for `ackInputSeq - i`. Replace the complete model state, including motor phase and ground, cooldowns, buffers, locked directions and in-progress releases. Replay from `ackInputSeq + 1` at fixed dt using `predict-static-character-motion-3d` and the same pure game transition. Use a silent emitter. Replaying must never apply world damage, re-poll devices, send packets, run the App or restore a physics image.

Target at most 12 replay steps. Up to 16 can complete synchronously. For 17–32, stage at most eight old steps per frame, include newly submitted commands in order and publish only at the current frontier. Rebase staged work on a fresher validated checkpoint without resetting the no-progress count. Keep the last complete local display during catch-up. A gap, more than 32 unconfirmed commands or three consecutive frames without closing the gap cancels outstanding predictions and requests a fresh control baseline through `bound-room-transport-and-recovery`. Never overwrite live pending input.

### Discipline clocks outside simulation

Use `Link` and the existing timing header. Pair low-32-bit millisecond echoes by connection, unfold signed modular differences, reconstruct `s1 = s2 - echoAge` and ignore unmatched, ambiguous, stale or saturated samples. Given client send/receive `c0,c3` and server receive/send `s1,s2`, use `RTT = (c3-c0) - (s2-s1)` and `offset = ((s1-c0) + (s2-c3))/2`. Seed from the median offset in the lowest RTT quartile of the last 32 valid samples. Filter subsequent changes by at most 0.5 ms per frame. Anchor at the actual committed server tick and monotonic time. Reset on initial lock, suspension, overload, timeline or connection change. Separate calibration from the last published display time.

At start prefill neutral input to target `ceil(uplinkMs / stepMs) + 1` to `+ 2` steps of lead. Use the host's scheduled first sequence. Smooth contiguous post-consumption `queuedTicks` over 250 ms. Every 100 ms use zero error in [1, 2], otherwise `e = 1.5 - q`. Approach `1 + clamp(0.012 * e, -limit, limit)` with a 0.01 limit, 0.03 after three consecutive out-of-band observations, returning gradually to one. Freeze adjustment on stale feedback and account for the two-step phase at 30 Hz. Scale only the client's existing `setStepper` accumulator. Keep dt, render time, sensitivity and authority cadence fixed.

For the first linear remote sampler, estimate display time from current server tick minus downlink and interpolation buffer in ticks. Start downlink at RTT/2 and refine using tick age. When extrapolating from arrival time, deduct only the buffer. Base the buffer on 1.5–2 actual snapshot intervals plus p95 positive arrival jitter over two seconds, capping added jitter at 35 ms and the total at 120 ms. Slew continuously within 0.95–1.05 without reversing time. Publish only successfully drawn times to the input owner. Failures and cutover follow the recovery state machine.

At the first start on a connection, use the time from Welcome to Ready as
an upper bound on the measured round trip. A retransmission of the initial
view can otherwise put the first consumption tick beyond the eight-command
window. Limit neutral prefill by the matched start echo as well as the
smoothed round trip. Keep normal timing and pressure estimates independent
of these one-time bounds.

### Resolve cues and sample one displayed pose

Use `(roomIncarnation, actorNetId, controlGen, inputSeq, actionKind)` as the action key. Bind the preview token at sampling. Each actual automatic shot gets its triggering sequence. Pellet IDs identify traces, with one sound, recoil and haptic per shot. Buffered actions and delayed releases retain the initiating sequence. Bind accepted projectiles to their provisional visual. Preserve already launched objects across control loss. On rejection, cancellation or expiry remove reversible previews. An accepted action with no earlier cue plays once while fresh. Suppress flashes older than 150 ms. Keep at most 256 unresolved visual keys per seat for at most three seconds. Expire evicted previews explicitly and retain the contiguous consumed event watermark independently to suppress duplicates. Only a complete baseline may absorb prior events. Keep pooled ECS event objects inside their callback and retain only owned values.

For each corrected root, at the same display instant set `E = oldShown - newBare`, equivalently `E += oldBare - newBare`. Ignore new residuals below 1 cm or 0.25 degrees on their respective axes. Decay once per frame by `detExp(-0.69314718 * realDt / halfLife)` using 40 ms normally and 25 ms from 0.25 through 1.5 m. The session stores corrected facing separately from the positional `SmoothCorrection3D` output. Decay its shortest-arc angular residual with the same time sample, preserving device aim. Project offsets along walls and clip against static cover and camera protection. Above 1.5 m or on discontinuity, death, teleport, rebind, restore or baseline, clear residuals and dependent camera histories.

`@takten/transform` composes the single spatial basis from `compile-scene-presentation-bindings` in `app.frame`. Apply the local visual correction once to that basis before camera, model, sockets, listener, effects and HUD consumers sample it. Attachments inherit it once. Keep input, collision and authoritative aim independent of visual displacement. Disable the ordinary replica interpolator for these locally predicted poses. Keep the legacy 2D correction for its own callers.

## Risks / Trade-offs

- Incomplete Self can diverge silently → compare the original and replayed transitions for every buffered action. Version every new state dependency in the declaration.
- A preview can double-fire → merge predicted and confirmed cues at one presentation boundary and validate frame, input and event counts across 30/120 Hz peers.
- Cross-host lifecycle differs → use Effect 4.2.0 for scoped bindings, listeners, WSS acquisition and teardown. Keep sampling, timing math, replay and frame code synchronous and Effect-free on Web, WeChat and Douyin. Use ES2022, seeded game streams and `@takten/math`. Online replication disables full-world rollback and deterministic comparison. Compare offline authoritative projections with the recorded decisions.

## Migration Plan

**Subtraction ledger.** Migrate Frostline's input, trigger and grenade preview, camera, actor attachments, audio and HUD to the bound actor. Retire duplicate device sampling, repeated projection math, first-slot shortcuts, double interpolation and simultaneous online ECS and network cue playback. Keep offline events entering the same presentation dispatcher.

**Revert boundary.** Drain the affected profile, close its subscriptions and restore the matching command and Self layouts, model, game bindings and presentation sampling together. Discard old predictions, clock samples, cues and view history. Reconnect with a fresh baseline.
