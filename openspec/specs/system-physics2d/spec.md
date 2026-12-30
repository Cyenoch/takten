# Physics2D

## Purpose

`@takten/physics2d` owns bodies, colliders, joints, sensors, materials, events and queries. Box2D 3.2 is the default backend and Rapier is selectable. The legacy built-in backend is maintenance-only. Authoring tools and games use feature contracts rather than backend-specific objects.

## Requirements

### Requirement: Body and collider integration

The system SHALL support static, dynamic and kinematic bodies, shape and layer filtering, sensors, surface velocities, joints and area effects and define synchronization of ECS transforms and backend state, including path- and animation-driven moving platforms. The system SHALL report invalid shapes and unsupported capabilities with component context.

#### Scenario: Body and collider integration

- **WHEN** a test will carry a character and a dynamic body on a moving platform driven by path or animation
- **THEN** Sweep into a wall and floor and verify ordered normals and actual movement. Fire a fast body at thin geometry and verify continuous collision where enabled.

### Requirement: Queries and ordered contacts

The system SHALL provide stable ray, overlap, sweep and active-contact queries with documented ordering and step visibility and deliver begin and end contacts in deterministic order. The system SHALL expose collision information suitable for gameplay, including normals, actual movement and impact data where supported.

#### Scenario: Queries and ordered contacts case 1

- **WHEN** a test will run the shared contract fixtures for each backend and compare queries, ordered contacts and constraint behavior within declared tolerances
- **THEN** For rollback-capable configurations, restore while contacts and joints are active and compare suffix hashes.

#### Scenario: Queries and ordered contacts case 2

- **WHEN** a test will carry a character and a dynamic body on a moving platform driven by path or animation
- **THEN** Sweep into a wall and floor and verify ordered normals and actual movement. Fire a fast body at thin geometry and verify continuous collision where enabled.

### Requirement: Character locomotion

The system SHALL provide character movement for floor, slope, wall, ceiling, stair and moving-platform cases and keep requested movement, external velocity and collision response distinct. The system SHALL express jump buffering, coyote time, variable jump height and corner correction in step-based settings.

#### Scenario: Character locomotion

- **WHEN** a test will verify a buffered jump fires on landing, coyote jump works on the final configured step, releasing jump reduces its height, and offset corners behave within configured bounds
- **THEN** Restore mid-jump and compare replay hashes.

### Requirement: Backend conformance and rollback

The system SHALL use backend conformance fixtures, with rollback and portability qualified per backend and target and rehydrate broadphase, solver and contact state before stepping if required by the backend. The system SHALL expose optional collider, contact, joint and sleep-state overlays without altering gameplay.

#### Scenario: Backend conformance and rollback

- **WHEN** a test will run the shared contract fixtures for each backend and compare queries, ordered contacts and constraint behavior within declared tolerances
- **THEN** For rollback-capable configurations, restore while contacts and joints are active and compare suffix hashes.

### Requirement: Live 2D constraints

The system SHALL discard angular velocity on locking a dynamic body, require a first joint endpoint and distinct resolved bodies, and clear reaction loads when neither endpoint is dynamic.

#### Scenario: Lock and release

- **WHEN** a spinning body locks rotation for several steps then unlocks
- **THEN** the spin stops immediately and remains zero in the absence of new angular input

#### Scenario: Endpoint changes

- **WHEN** a loaded dynamic body attached to the world becomes static
- **THEN** the next step reports zero force and torque while a missing first endpoint or a self connection produces a diagnostic

### Requirement: Consistent 2D collision geometry

The system SHALL preserve valid thin polygon coverage, reject self-intersecting convex input and retain child shapes, filtering and rotated offsets when applying an elliptical footprint. Authoring tools SHALL respect the stored vertex limits and use scene vertex order, world-unit dimensions and segment radius for collision bounds.

#### Scenario: Thin terrain and a compound character

- **WHEN** a thin platform is decomposed and a character with an elliptical root and a blocking child moves against terrain
- **THEN** the platform retains its covered area and the child's collision filter and geometry still constrain motion

#### Scenario: Edit and query a collider

- **WHEN** an editor changes vertex keys or an entity changes visual scale
- **THEN** equivalent geometry at the same world pose has equivalent collision bounds, including segment thickness
- **AND** deleting a point from a four-vertex stored open chain is rejected

### Requirement: Planar motor input and jump windows

An optional planar motor SHALL resolve one movement owner per step and combine independent displacement with velocity through the existing controller. With a defined up direction it SHALL count jump buffering and ledge grace in eligible steps, shorten a rising jump on release and allow bounded, swept lateral correction at an overhead corner. A zero-up actor SHALL retain top-down movement.

#### Scenario: Takeoff boundaries

- **WHEN** a player presses jump two eligible steps before grounded movement with a two-step buffer, or on the second step after losing support with two steps of grace
- **THEN** each request succeeds once, a request one step outside either window fails and a pause or rollback leaves the same decisions

#### Scenario: Release and corner clearance

- **WHEN** a jump would hit a ceiling lip that needs one unit of lateral clearance with a two-unit limit
- **THEN** a clear sideways and upward sweep allows the jump, a side blocker prevents correction, and an early release gives a lower apex than holding under identical free space

#### Scenario: Top-down steering

- **WHEN** an actor with zero up, an elliptical footprint and a blocking child requests diagonal movement
- **THEN** the full planar input is accepted without gravity, child filtering still applies and an extra direct move conflicts before a second solve

### Requirement: Measured planar carry

For each motor step the system SHALL expose requested travel, achieved travel, realized platform and belt carry, collision correction and resulting locomotion relative to support. Gait SHALL exclude passive carry and depenetration. Support, jump and motion state SHALL restore together.

#### Scenario: Conveyor into a wall

- **WHEN** an idle character rides a belt into a wall and then walks away while the support moves
- **THEN** the clipped carry reports only actual travel, idle gait stays zero and walking uses the relative movement achieved

#### Scenario: Drop through and rewind

- **WHEN** a character drops through a one-way platform with a buffered jump then restores the previous step
- **THEN** the intentional drop cancels stale support and grace, and replay reproduces the same contacts, gait and subsequent jump decisions

### Requirement: Kinematic target contact motion

A bound 2D kinematic platform SHALL accept one world pose target per eligible step, expose requested and solved motion and transfer its linear and angular motion to contacting bodies. Riders SHALL use their own friction, contact filters and character support rules. The target and carry history SHALL survive rollback on qualified backends.

#### Scenario: Crate and character travel together

- **WHEN** a level deck at rest carries a grounded character and a settled high-friction crate over 60 units in one second at 60 steps per second
- **THEN** the character travels once with its support and the crate travels within the same solver tolerance as on a velocity-driven reference deck

#### Scenario: Turn, stop and reverse

- **WHEN** a platform rotates under an off-center rider, waits, then reverses
- **THEN** the contact velocity follows the supporting point, the wait contributes zero carry, and a detached rider acquires no further motion

#### Scenario: Slippery surface and matching shapes

- **WHEN** the same reference run uses a frictionless crate, a sensor and a rider clipped by a wall
- **THEN** contacts permit slip, the sensor transports nothing and the character stops at the wall

### Requirement: Platform drive lifetime

Initial placement, an explicit teleport and a discontinuous path wrap SHALL establish a fresh pose and clear prior carry without sweeping the gap. Stopping or losing the driver SHALL clear its contribution. Binding cycles, conflicting motion owners and invalid targets SHALL report the platform and cause before any affected body moves.

#### Scenario: Moving to a different station

- **WHEN** a deck with a rider jumps to a remote station across a crate and the next target is one unit farther
- **THEN** the crate receives no impulse from the gap, the old rider stays behind and only the one-unit target contributes velocity

#### Scenario: Target loss and conflict

- **WHEN** the driver is destroyed and its slot reused, then a direct velocity controller is bound while another target owns the deck
- **THEN** the platform rests after driver loss, ignores the replacement and reports the ownership conflict before integration

### Requirement: Aligned collision for curved terrain

A baked 2D contour SHALL keep visible ground, static contacts and configured walkable boundaries within the declared approximation and agent clearance tolerances. Simulation SHALL consume the same accepted geometry across restore.

#### Scenario: Cross a tessellation seam

- **WHEN** a character walks uphill across segment and chunk joins and jumps onto the next curve
- **THEN** the contact follows the reviewed surface within the stated tolerance without a seam snag, and a route stays inside the corresponding clearance boundary

#### Scenario: Restore a curved landing

- **WHEN** a checkpoint before landing is restored after the camera zoom and quality change
- **THEN** the contact step, surface identity and resulting simulation hash match uninterrupted play
