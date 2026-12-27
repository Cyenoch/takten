# Design

## Context

P0 #08 · C1 · REQ-015, PERF-007. This slice covers controller composition and one evaluated pose per actor sample.

`packages/features/animation/src/clipDoc.ts` supports model masks and descendant selection. `animator.ts` already mixes poses and one-shots. A machine can group states through `subMachines.ts`, but those groups do not supply simultaneous state and clocks. Frostline currently drives legs and an upper model separately.

## Goals / Non-Goals

Keep a single controller, final pose and motion owner. Reuse masked one-shots for simple actions. Add parallel machines for independently interruptible behaviors. Reference only resolved takes in this change. #17 owns shared rig delivery and compression.

## Decisions

### Source and controls

`@takten/animation` owns machine documents, typed definitions, compilation, clocks, controls, event traversal and final pose composition. `@takten/media` resolves stable model targets and takes with the current motion generation. `@takten/graphics3d` exposes `ModelPoseSource3D`, `@takten/render-pixi` consumes its sample. `@takten/commands` and editor, CLI and MCP edits use the animation data kind. The same compiled closure feeds gameplay and preview.

Merge the document fields into `MachineDoc` and `ClipMotionDoc`. Extend `AnimationMarker` alongside its current entity and name. The layer state below is internal. Expose the methods on the existing Animator selected through `api.ts`, using `animationLayers(app)` or `animationLayers(presentationAnimation(app))`.

```ts
export type ClipRef3D =
  | string
  | {
      library: string;
      take: string;
      loop: "once" | "loop" | "hold";
      binding?: string;
    };
export interface BoneMaskDoc {
  include: readonly string[];
  descendants?: boolean;
  exclude?: readonly string[];
  weights?: Readonly<Record<string, number>>;
}
export type MachineLayerDoc = {
  id: string;
  machine: string;
  mask?: BoneMaskDoc;
  weight: number | string;
  speed: number;
  sync?: string;
  events: "active" | "none";
} & (
  { mode: "override" } | { mode: "additive"; reference: "rest" | { take: string; time: number } }
);
export interface MachineDocDelta {
  layers?: readonly MachineLayerDoc[];
}
export interface ClipMotionDocDelta {
  clip: ClipRef3D;
}
export const AnimationLayerState3D = defineComponent(
  "AnimationLayerState3D",
  {
    actor: eid(),
    layer: u16(),
    machine: u32(),
    weight: f64(1),
    speed: f64(1),
    generation: u32(),
    active: bool(true),
  },
  { storage: "sparse", capacity: 128 },
);
export interface LayerStatus3D {
  state: string;
  phase: number;
  weight: number;
  transition: number;
  generation: number;
}
export interface AnimationLayerApi {
  setLayerWeight(actor: EntityId, layer: string, weight: number): void;
  triggerLayer(actor: EntityId, layer: string, trigger: string): void;
  readLayer(actor: EntityId, layer: string, out: LayerStatus3D): boolean;
}
export interface AnimationMarkerDelta {
  actor: EntityId;
  layer: string;
  generation: number;
  crossing: number;
}
export declare function animationLayers(
  target: App | PresentationAnimationTarget,
): AnimationLayerApi;
```

A clip string follows the current clip lookup. Explicit take references resolve stable identities in the chosen model motion source. Resolve each ID in the actor's World. The base machine remains the actor's `AnimationStateMachine`. Additional entries are ordered, may reuse the same machine asset, and each has separate state. Reject duplicate IDs, recursion, nested parallel declarations, unknown or forward synchronization sources, bad references, nonfinite speeds, invalid masks and extra root extraction. Keep ordinary hierarchical states and transition validation, including `after: 0`. String weights read declared numeric parameters. Enforce [0,1] on all weights. A literal weight can be set directly. Drive a bound parameter through its declared owner so it has only one source.

Compile includes by stable target identity, expand descendants, exclude specified targets, then apply joint weights and the clip mask. Resolve additive references at rest or a validated take time in seconds. Check zero reference scale and compatibility before publication. Preserve clip masks through canonical serialization, parameter edits and compatible reimports. Reject simultaneous player, machine or direct `ModelAnimation3D` pose ownership with the actor and competing sources.

### Bind sparse state once

Use one internal same-World layer entity per binding with the existing machine state, parameter, clock and transition storage plus `AnimationLayerState3D`. Its output joins the actor's `ModelPlayback`. Create and release slots at bind and unbind, including replacement and scene exit. Validate the asset closure against the low profile of one base and two additional machines per actor, existing one-shot limits and the configured sparse capacity (default 128 additional slots). Fail with needed and available slots before partial binding. An actor without additional machines allocates none of these entries.

`readLayer` fills caller storage and returns false for a missing binding. Invalid writes identify the actor, layer and operation. Bind controls to their target World. Simulation writes run only on fixed steps. Presentation writes touch only the presentation World. Increment binding generation on replacement, invalidate old handles and route markers to the parent actor. Strip internal layer entities from authoring and rendering.

### Compose one sample

1. Advance base and then layers in array order. A synchronized layer follows its source's normalized phase across loops. Independent layers advance at their own signed speed even at zero weight. Resolve interrupts and transitions with existing priority rules.
2. Override tracked positions and scales by interpolation and rotations by shortest arc. A missing channel retains its underlying value. For additive motion use sample minus reference translation, scale ratio and `inverse(referenceQ) * sampleQ`. Interpolate this delta from identity and right-multiply the underlying rotation. Apply each mask weight once.
3. Apply existing one-shots. Extract only base root translation and yaw and pass them once through `characterMotion`. Apply reach and aim, existing secondary motion, socket evaluation and palette generation. All live cameras, shadows and picks reuse the same actor sample. Retain the held picture's previous pose for picks.
4. Filter direction and interruption with the existing active-layer rules. Muted layers emit nothing. Sort eligible crossings by traversal time, layer order, track and event index, preserving each loop crossing. Markers include binding generation and crossing ordinal. Default seeks are silent. A synchronous forward presentation seek with markers delivers them after posing and consumes them before the next frame.

### Consume the displayed pose in the same frame

Use the existing stable numeric ordering of `App.frame` callbacks. Equal orders follow registration order, so they cannot express a dependency between plugins. After step events are delivered, run the following `FRAME_ORDER` positions in sequence.

1. `input` polls live controls on playing frames. `bindings` reconciles the scene's presentation entities.
2. `poseInput` writes the current actor basis, animation controls and one-shots. `animation` flushes pending presentation entities, solves the pose and dresses it. `modelPlayback` then updates direct clip clocks, including changes made by animation tracks.
3. `sockets` reads the solved pose and starts effects. `effects` samples new plays at age zero and advances existing ones once. Before transform propagation, a presentation socket or attached item must compose current local transforms along its hierarchy. Simulation anchors still interpolate at the displayed alpha.
4. `transforms` propagates 2D and 3D presentation changes before `views`. Ordinary callbacks at order zero, including particles, still see the current views. Effect admission finishes after particles, and a second propagation picks up later writes before `draw`.

Pause and single-step use the existing presentation callbacks and clock rules. A paused display holds the sampled play. A single step delivers its events once. Resume advances from the held play without replaying the shot. No extra simulation step or frame pass is needed.

### Runtime and restore

Preserve integer animation ticks and the existing rounding points. Simulation uses `@takten/math` and fixed-step Arena state, including layer generations, phases, pending transitions and parameters. Rebuild derived bindings on restore in stable order. Keep irreversible presentation delivery out of resimulation and clear obsolete interpolation on seek, model swap and timeline change. A late mesh samples the current phase. Headless simulation resolves roots, sockets and events without a GPU.

Web, WeChat and Douyin use WebGL2. Browser WebGPU shares the opt-in presentation path. Any generated fragment starts with `precision highp float;` first or immediately after the version directive. Effect scopes own loading and release. Per-step and per-frame sampling use synchronous functions. Only displayed actors or other explicit pose consumers require display work.

## Risks / Trade-offs

Splitting a masked hierarchy can double parent transforms. Blend local channels before composing the hierarchy and check shoulder, hand and leg samples numerically. A repeated machine reference could alias parameters. Test independent interruptions on two layers and actors.

## Migration Plan

**Subtraction ledger.** Migrate the Frostline operator to one full-body rig and one base gait with masked actions. Retire upper-body stitching, duplicate playback and redundant action copies for that actor. Keep loadout choices, equipment and genuinely independent items. Update `operators.test.ts` to exercise observed gait, attachments and events. Retain direct clips on other actors and exercise Foxfire's existing machine and planar animation consumers, including applicable Eggsplode actions.

Version affected documents, authored sources and generated bindings together. Update model preview, headless inspection, net, server, replay and editor checkpoint fingerprints for changed simulation layouts. Reject an incompatible recording with its version and re-recording instructions. Revert the controller, rig, compiled content and matching pre-layer replay baseline together at the #02 binding boundary.
