# Design

## Context

The [2D physics scenarios](../../../specs/system-physics2d/spec.md#requirement-body-and-collider-integration) call for both a character and a dynamic body to ride a driven platform. `packages/features/physics2d/README.md:52` documents that transform-driven platforms carry characters only. The difference reproduces on the installed backends. This change supplies an explicit way to drive the platform and specifies discontinuities for that route.

A local Bun 1.5.0 probe used the existing `Scene` fixture (`packages/features/physics2d/src/testing/scene.ts:52`). A level kinematic deck with half-extents 180×10 at (0,10) and a dynamic box with half-extents 10×10 at (0,−12) both had friction 1. After 120 steps settling under default gravity, the deck moved 60 units in 60 steps. Each run used a fresh scene.

| Installed solver            | Crate travel when setting X each step | Crate travel with velocity 60 units/s |
| --------------------------- | ------------------------------------: | ------------------------------------: |
| Box2D 3.2                   |                             −0.000079 |                               59.2050 |
| Deterministic Rapier 0.21.0 |                       approximately 0 |                               58.7942 |

These are observed displacements on one host. Each solver's own velocity-driven run supplies the acceptance reference. Friction allows real slip.

## Goals / Non-Goals

- Drive a shuttle with a path or a simulation root track and carry a crate plus a controller through normal contacts. Preserve the distinction between travel and placement.
- Exclude a new body type, automatic inference of velocity from arbitrary transform writes, parenting dynamic cargo, rewrites of the path clock and new built-in backend features.

## Decisions

### Bind a separate driver to a kinematic body

Use a proposed opt-in `KinematicDrive2D` binding with a full simulation driver ID, declared source kind and explicit placement action. The driver has a path sample or a clip with extracted planar root motion. Keep the body under physics control with one `Velocity2D` writer. The first route uses a root-level deck. Resolve a driver's parent transform once in world space with the existing frame helpers. Validate an invertible, rigid physical frame. Reject cycles through body ancestry, a dynamic target body, a character as the driven body, multiple writers and presentation references before consuming a sample.

| Owner                       | Handoff                                                                                                  | Verified capability                                                                                                                                         |
| --------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@takten/path`              | Supply current pose and continuous versus open-loop wrap information                                     | `packages/features/path/src/follow.ts:101` and `:161` already advance and place once in update. `motion.ts:115` owns direction, marker crossings and waits. |
| `@takten/animation`         | Convert extracted simulation translation and turn to one step target relative to the last committed deck | `packages/features/animation/src/rootMotion.ts:39` and `animator.ts:311`. Use the existing root extraction before late visual sampling.                     |
| `@takten/physics2d`         | Resolve target, own velocity and support reset, publish requested and achieved pose                      | `packages/features/physics2d/src/ground.ts:45` and `:71` already predict support correction and point motion. `plugin.ts:74` owns the solver step.          |
| Production physics backends | Integrate ordinary velocity, friction, wake and contact response                                         | `packages/backends/physics2d-box2d/src/bodySync.ts:231` and `packages/backends/physics2d-rapier/src/simulated.ts:247` and `:490`.                           |

Keep source-specific integrations optional and dependent on the physics feature. The physics feature consumes a plain pose request, with no imports from animation or path. Avoid a new clock, watcher, velocity estimator or generic motion service. Reuse Effect 4.2.0 layers at composition time. Simulation code stays synchronous under TypeScript 7.1.2.

### Resolve before any rider moves

1. During update the original driver advances once. Path uses its ordinary sampled pose, including waits and reversals. An open wrap is an explicit discontinuity from path progression. A continuous closed seam stays continuous. For a clip use extracted axes and rotation on the existing simulation clock. Its reference pose establishes initial placement. Sample late visual channels on a separate visual child. Validate any track also attempting to write the deck or alter the physical sample in post-update.
2. Register an ordered drive phase after update, followed by a rider phase before physics (`packages/core/src/app.ts:631`). A low-level game riding driven platforms registers its `moveAndSlide` call in the rider phase. The optional planar motor consumes the same phase order. Validate the schedule at setup. A caller attempting to resolve a driven ride before the sample is ready gets an actionable diagnostic.
3. In continuous motion derive world linear velocity from the requested pose minus the current physics pose divided by fixed dt, and angular velocity from `angleDelta` divided by dt. Use `@takten/math` and a documented half-turn tie. Validate per-step displacement and angular travel against the selected backend limits. Hold supplies zero. Use velocity as the sole integration input. Compare the realized pose to the request after physics, surface clamping and use the committed pose on the next step.
4. Let the solver move cargo naturally and the controller consume `Ground.advance` once. A wall can clip the rider. A conveyor still contributes its own relative surface velocity. Preserve one-way filters, sleeping cargo wake and platform-leave policy. Retain support identity and shape tag for compound decks.

The [Box2D simulation guide](https://box2d.org/documentation/md_simulation.html#autotoc_md30) explains velocity-driven kinematics and teleport semantics. [Rapier's rigid-body guide](https://rapier.rs/docs/user_guides/javascript/rigid_bodies/#rigid-body-type) distinguishes position and velocity control. The current bindings already expose a common velocity route. A backend-specific target method would split both predictive carry and rollback behavior. A second physics dependency would still need the same authoritative input.

### Preserve discontinuities

Represent drive state as placing, following, holding or released in the Arena. Record the driver generation, last committed pose, request kind and sampling step. An explicit teleport, first bind or open wrap places the deck once, resets interpolation and invalidates old support anchors before any controller correction. Detach old supports without launch velocity and let normal contacts reacquire at the destination. A removed binding, destroyed driver or lost path clears just the owned velocity. Explicit reassignment starts with placement. A paused repaint advances neither clock. Restore uses stored identity, phase, target and marker progress, including at a wait or the tick of a wrap.

## Risks / Trade-offs

- A command fed twice can carry a rider twice → use one writer and one sample per eligible step and compare character position against a velocity-driven reference.
- High angular velocity or changing parent transforms can exceed solver tolerance → report requested and achieved movement with the body and step. Multi-body corners, sleep and device-level equivalence are **UNVERIFIED**.

## Migration Plan

Move `PathFollow` or simulation clip motion to a driver entity and bind the platform in one scene edit. Keep unbound direct pose changes available for placement. Ship the binding independently of the character motor. To undo, restore the prior scene and matching replay identity. Use the marker tests (`packages/features/path/src/markers.test.ts:108` and `:172`) as controls. Run the [verification checklist](tasks.md) headlessly, on Web, both mini-game hosts and desktop.
