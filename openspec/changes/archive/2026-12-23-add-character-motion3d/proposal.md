# Proposal

## Why

The capsule controller already resolves steps, slopes, pushes and platform motion. Games still have to combine steering, jumps, gravity and extracted model motion, then determine how far the actor actually walked.

## What Changes

- Offer an opt-in motor for an existing kinematic capsule. Resolve one locomotion intent, fixed-step jump timing, vertical motion, facing and additive displacement in a defined order.
- Bring the same jump timing and support-relative measurements to 2D. Add early jump release and bounded ceiling-corner correction through the existing planar controller.
- Bind an animated actor to the motor. Convert translation and yaw once and expose achieved motion relative to the platform for gait and landing decisions.
- Make placement, teleport, blocked strides, support changes, interruption and replay observable through the same result.
- Replace duplicate integration in the playable harbor and show requested and solved movement together in playtest inspection.

## Capabilities

### Modified Capabilities

- `system-physics2d` defines the optional planar motor, jump controls and measured carry.
- `system-physics3d` defines optional locomotion ownership, timing and support-relative results.
- `system-tween-motion` defines how the motor consumes root displacement and feeds results back to animation.
- `module-editor-launcher` adds inspection of achieved movement at a selected step.

## Impact

`@takten/physics3d` and `@takten/physics2d` each own motion beside their existing controller. `add-kinematic-platforms2d` covers the separate problem of driving a deck carrying dynamic bodies. `@takten/animation` owns the optional root binding. The current Rapier backend runs both headlessly. Controller-only games retain their low-level requests and layout. Navigation can submit ordinary intent once this change lands.

The first route drives the harbor lift with the existing inputs and replays a modeled stride into a wall. See the [design](design.md) and [tasks](tasks.md).
