# Design

## Context

The low-level controllers already solve the hard geometric cases. In Sunshift one courier runs at 60 Hz with two physics subdivisions, gravity −18 m/s², a 6.9 m/s launch and 4.6 m/s walking speed (`examples/physics3d/src/setup.ts:47` and `rules.ts:98`). The renderer measures total horizontal travel for gait (`renderer.ts:281`). Lampwright manually combines a push with planar velocity (`examples/lampwright/src/combat.ts:41`). The planar [locomotion contract](../../../specs/system-physics2d/spec.md#requirement-character-locomotion) already calls for jump grace, buffering, variable height and corner correction. The public `moveAndSlide` entry leaves gravity and takeoff to the caller.

Use TypeScript 7.1.2, the existing ECS, `@takten/math`, Effect 4.2.0 at configuration boundaries, deterministic Rapier 0.21.0 and Box2D 3.2. No additional solver is required.

## Goals / Non-Goals

- Let a human player, an AI action or a scripted sequence own intent while animation and impacts add precisely scoped motion. Provide the last solved movement to both sprite and model animation.
- Keep platform trajectories in their own owners. Exclude prediction protocols, full-body dynamic balancing, ability graphs, bespoke enemy behavior and any change to the built-in 2D backend.

## Decisions

### Separate intent from the controller result

| Owner                      | Interface and phase                                                                                         | Reuse and removal                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Game or navigation         | Select a writer, supply intent and action edges during update                                               | Keep seat mapping and game-specific rules. Remove per-game vertical integration and displacement queues after adoption.                                      |
| Physics features           | Opt-in motor settings, current owner, pending motion and committed readback beside each controller          | `packages/features/physics3d/src/contract.ts:66`, `queries.ts:58`, `packages/features/physics2d/src/character.ts:65`. Reuse each solver.                     |
| Optional animation binding | Transfer a simulation clip's selected channels after extraction, consume committed gait on the next advance | `packages/features/animation/src/plugin.ts:106`, `animator.ts:311`, `modelRoot.ts:14` and `rootMotion.ts:39`. Reuse extraction, mixing and marker ownership. |
| Presentation and editor    | Read step-tagged results for pose, traces and inspection                                                    | Retire total-distance gait and manual root conversion in migrated callers.                                                                                   |

Give the body one optional motor and an explicit selected owner with a generation. A request belongs to a step and that generation. Replacing an owner clears its continuous intent and unconsumed action edges. Late results for a revoked generation cannot stop the replacement. Reject two current writers, a second binding, a motor plus a direct movement command, or a second planar solve before integration. The physics features own validation at command intake and consumption. A controller-only entity keeps existing request semantics.

Keep cross-dimensional sharing to the rules for step windows and channel composition, with one pure scalar implementation in the existing math package if both owners use it. Controllers retain their own units and collision semantics. The [Rapier character guide](https://rapier.rs/docs/user_guides/javascript/character_controller/) covers correcting a requested displacement. The existing binding already adds support anchors, pushes and snapshots. [ecctrl 2.0.2](https://registry.npmjs.org/ecctrl/2.0.2) brings a React, Fiber and Three integration and a different movement owner. It would put headless simulation behind presentation dependencies.

### One fixed-step order

1. Read prior committed support and locomotion. Apply explicit placement, teleport or owner replacement before accepting movement. Restore pending displacement according to the controller's existing placement policy. A teleport clears obsolete grace, carry and root history. Its keep or clear velocity choice applies to motor velocity too.
2. Collect movement intent and clip extraction in update. Use the ordered pre-physics phases supported by `packages/core/src/app.ts:631`. Finish driver sampling, then root contribution, then motor resolution, then physics and committed readback before consumers. Place phases relative to explicit anchors so optional plugin order cannot cost an extra step. The platform change provides its own earlier driver phase when installed.
3. Approach the desired horizontal velocity with the configured acceleration or braking limit times fixed dt. Missing input requests rest. For 3D apply gravity along Y, keep one vertical speed and process takeoff before gravity for that launch step. For a planar platformer use the controller's up direction. A top-down actor uses both axes. Apply a selected root replacement to the designated velocity-derived channels only, then add independent one-shot displacements in stable order. Preserve the separate continuous and displacement fields through collision.
4. Submit one `move` and the additive displacement to the existing 3D solver. Its request layer rejects `target` on a controller (`packages/backends/physics3d-rapier/src/requests.ts:77`). Keep facing as a simulated heading and apply it to the actor child. The lift still uses its own target. For 2D use the existing slide integrator with a separate motion contribution so a lunge cannot become next step's velocity.
5. Publish the committed result with its step and support identities. A blocking ceiling cancels upward speed. Landing cancels downward speed, emits one transition and enables the next eligible takeoff. Placement and support-to-support transfers produce no artificial landings. On restore use stored results, avoiding a second solve, push or cue.

### Count eligible steps once

Use a single phase value for placement, supported, rising or falling. Count a press as age zero. A buffer of N accepts the press through age N. The first unsupported decision after walking off is grace step one. Consume the press and grace on takeoff. Explicit drop-through, jump, teleport and owner release cancel stale grace. Skip placement, local freeze and non-stepping holds. Zero buffer means the current eligible step only. Release during a rise caps the remaining upward speed once at the configured release speed. On 2D ceiling impact, test lateral offsets up to the configured bound in increasing distance, preferring travel direction and then a fixed sign. Sweep the whole footprint sideways and along the remaining rise at each candidate. Limit attempts by an authored increment and maximum count. Use ordinary ceiling response if none clears. Existing margins, one-way filtering and child geometry apply throughout.

`packages/input/src/reader.ts:115` already maintains buffered input and consumption. Bind one press edge to the motor when it owns the window and consume it at handoff. For a caller which has already buffered the action, use zero additional motor buffering. The first Sunshift conversion uses a single six-step window and preserves the game's vertical-only launch policy.

### Preserve physical meaning in the feedback

- In 3D use `achieved − carry`, where `carry` is the clipped contribution. `packages/backends/physics3d-rapier/src/character.ts:316` already computes both. Project onto the movement plane and divide by the fixed interval for gait. Preserve requested carry and support point for inspection.
- In 2D accumulate actual position differences around support correction, belt and platform sweeps in `character.ts:235` and `:298`. Separate overlap recovery and corner correction from walking. `platformVx × dt` is only a prediction. Track platform-leave velocity as external motion, preserving the existing leave choices. Report total, carry, correction and relative travel and the resulting tangential speed. Idle riders blocked by a wall therefore produce zero stride.
- Use the animation package's existing local-space delta and heading convention. For a 3D child apply its rigid local basis and positive uniform model scale once, then the body's pre-turn heading. Apply extracted yaw after that stride. Keep extracted channels at reference values. For a planar clip use `rootMotionOf`, which already turns and scales its delta, then apply only the remaining parent basis. Reject a cyclic, singular or ambiguous binding at authoring and spawn. Compose input replacement or additive root explicitly. A consumed blocked stride is spent. The existing controller retains accepted placement displacement until eligible (`assembly.ts:332`). Preserve the animation cursor and claimed step with the motor in restorable storage.
- Render and editor read the last result. Animation decisions that affect the next extraction use that result exactly once, avoiding a feedback cycle. Camera count and visibility have no effect on the simulation.

## Risks / Trade-offs

- The visible controller and collision solver can disagree after interruption → compare effective displacement, socket pose, cues and support on each step of the scaled-child case in `packages/features/animation/src/model.test.ts:254`.
- Shape corners and rotating platforms are sensitive to backend precision → use shared physical tolerances for Box2D and Rapier and exact suffix hashes within each qualified backend. New combinations and mobile performance are **UNVERIFIED**.

## Migration Plan

Adopt Sunshift first and check delivery outcome and event steps against its existing route. New components change layout, so version stored replay identities and regenerate fixtures only after explaining hash changes. Exercise Lampwright with zero up, push and movement on both planar backends. Keep game-specific locomotion choices in the games. Reverting a migrated scene restores the prior controller-only writer and its matching replay schema. Run [the tasks](tasks.md) on headless, Web, mini-game hosts and desktop.
