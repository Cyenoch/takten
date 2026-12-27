# Proposal

## Why

A moving character needs to aim, reload and react while the legs continue their stride. Splitting a character into separate playback owners complicates poses, attachments and rollback.

Suncrest applies recoil before posing and emits a tracer from the solved muzzle. Animation and visual effects currently share a callback order, and socket readers run later. The tracer can appear a frame before its flash or shield impact.

## What Changes

- Compose independently transitioning machines on one actor using ordered masks, weights, synchronization and override or additive motion.
- Expose per-layer controls, status and crossing identity. Keep root displacement with the base machine.
- Validate authored layer references and capacity before publication. Present one combined sample to cameras, sockets, shadows and picking.
- Give presentation inputs, animation, socket consumers, effects and transform propagation explicit positions in the existing frame order so a shot and its effects share their first displayed sample.

## Capabilities

### Modified Capabilities

- `system-tween-motion` — Define layered controller state, blending, event order and rollback.
- `system-3d-rendering` — Share the actor's evaluated pose across consumers, sample socket-driven effects in the same frame and charge actual work.
- `module-content-assets` — Resolve machine dependencies, masks, reference poses and bindings at the selected revision.

## Impact

Depends on #02 `compile-scene-presentation-bindings`. Animation, model delivery, graphics and the editor use the same resolved actor. Migrate the Frostline operator and motion fixtures with their versioned animation state.

Core publishes the frame positions used by input, scene bindings, animation, direct model playback, visual effects and transforms. Suncrest's offline and network presentations and the encounter fixture use the same positions.

P0 #08 · C1 · REQ-015, PERF-007. This slice covers controller composition and one evaluated pose per actor sample.

## Non-Goals

Shared rig libraries, retargeting, compression, secondary dynamics and new socket controls are separate changes. Combat decisions stay in the game.
