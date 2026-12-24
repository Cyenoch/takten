# Proposal

## Why

A moving character needs to aim, reload and react while the legs continue their stride. Splitting a character into separate playback owners complicates poses, attachments and rollback.

## What Changes

- Compose independently transitioning machines on one actor using ordered masks, weights, synchronization and override or additive motion.
- Expose per-layer controls, status and crossing identity. Keep root displacement with the base machine.
- Validate authored layer references and capacity before publication. Present one combined sample to cameras, sockets, shadows and picking.

## Capabilities

### Modified Capabilities

- `system-tween-motion` — Define layered controller state, blending, event order and rollback.
- `system-3d-rendering` — Share the actor's evaluated pose across consumers and charge actual work.
- `module-content-assets` — Resolve machine dependencies, masks, reference poses and bindings at the selected revision.

## Impact

Depends on #02 `compile-scene-presentation-bindings`. Animation, model delivery, graphics and the editor use the same resolved actor. Migrate the Frostline operator and motion fixtures with their versioned animation state.

P0 #08 · C1 · REQ-015, PERF-007. This slice covers controller composition and one evaluated pose per actor sample.

## Non-Goals

Shared rig libraries, retargeting, compression, secondary dynamics and new socket controls are separate changes. Combat decisions stay in the game.
