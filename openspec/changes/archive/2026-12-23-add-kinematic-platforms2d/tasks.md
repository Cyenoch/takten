# Tasks

## 1. Drive contract

- [x] 1.1 Add an opt-in planar kinematic binding and explicit pose or placement request to the physics feature. Check full driver identity, body kind, conflicting writers, ancestry cycles, malformed frames and release on removal.
- [x] 1.2 Resolve target velocity before the rider phase through the actual physics step. Verify a controller-only game can use the phase independently of the optional motor and invalid ordering fails with context.
- [x] 1.3 Document direct placement, velocity and target ownership. Run the documented scene and compare its unbound velocity and transform behavior with the controls in the design.

## 2. Drivers

- [x] 2.1 Publish path motion and open-wrap discontinuities at the existing path advance. Verify three ordered markers in one step, eased stops, waits, reversals and continuous closed seams.
- [x] 2.2 Use simulation root extraction to drive the same binding, composing the declared parent basis once. Confirm an off-axis clip moves on the intended step and extra draws or a frozen clip add zero movement.
- [x] 2.3 Add the binding to scene authoring with a runnable path and clip example. Check that an invalid visual-only driver and a second transform track identify the platform and writer.

## 3. Contacts and restore

- [x] 3.1 Drive one deck with a settled crate and a character for 60 steps. Compare crate and character displacements against the velocity-driven reference on both Box2D and Rapier, including a sleeping crate.
- [x] 3.2 Exercise rotation, support changes, frictionless cargo, sensors, a conveyor and a wall. Verify point velocity, natural slip, no double carry and release after departure.
- [x] 3.3 Reset support and motion on first placement, teleport and open wrap. Test that a crate across the gap receives no impulse, a rider stays behind and driver slot reuse leaves the deck at rest.
- [x] 3.4 Store drive phase and target state in the Arena. Restore during a marker wait and across a wrap, then compare departure step, normalized contacts and suffix hashes within each rollback-qualified backend.

## 4. Integrated shuttle

- [x] 4.1 Run the game scene through normal authoring, simulation, replay and playtest inspection. Compare requested and solved motion between the path and clip routes on a matched trajectory.
- [x] 4.2 Check headless, Web, desktop and simulated WeChat and Douyin builds and existing low-level character games. Run `bun run check` and strict OpenSpec validation.
