# system-physics3d Specification

## Purpose

Give Takten games repeatable 3D movement, contact and collision queries in the simulation World, including games that run without a display.

## Requirements

### Requirement: Scoped 3D simulation

A game SHALL opt into a 3D physics service independently of rendering and 2D physics. Configuration and inspection SHALL be device-free. Each running App SHALL own its simulation and advance it once per enabled fixed step, including any internal subdivisions. Startup failure, cancellation and disposal SHALL release acquired resources.

#### Scenario: Interleaved Apps

- **WHEN** two builders reuse one backend selection with different entity limits, then build concurrently, step in different orders, rewind one App and close it
- **THEN** each App matches its isolated baseline, the survivor can continue to query and step, and equal entity numbers in other Worlds have no effect

#### Scenario: A paused or cancelled game

- **WHEN** a game repaints while paused, executes one single step and repaints again
- **THEN** physics advances exactly once and disabling display for the same simulation layout, data and inputs preserves step hashes and ordered events
- **AND** cancellation during startup leaves no running simulation or late publication into the closed App

### Requirement: Rigid body motion

Fixed, dynamic and position-driven kinematic bodies SHALL support independent translation and quaternion rotation in metres, seconds and radians. Dynamic bodies SHALL respond to gravity, density, damping, locked axes, forces, torques and impulses, report velocities and sleep state, and support continuous collision detection for fast motion.

#### Scenario: Wake and apply a force

- **WHEN** one off-centre impulse is applied to a sleeping dynamic box and a separate force is requested for one step
- **THEN** the box wakes, changes linear and angular velocity along unlocked axes, consumes each request once and does not retain that force on the next step

#### Scenario: Continuous collision with a moving body

- **WHEN** a fast sphere with continuous detection enabled would cross a thin dynamic target in one step
- **THEN** it stops or deflects on the incident side and the impact is observable through contact data

#### Scenario: Platform target

- **WHEN** a kinematic platform is given a new position and orientation with a dynamic box resting on it
- **THEN** the platform reaches the target over the step and transfers motion through contact while the fixed floor stays in place

### Requirement: Physical shapes and filtering

The system SHALL support boxes, spheres, Y-axis capsules and cylinders, convex hulls, fixed heightfields and fixed indexed triangle surfaces. A body can own several individually identifiable colliders with local poses, friction, restitution, density and sensor status. Both sides' 16-bit memberships and masks SHALL admit a pair before it can interact. Sensors SHALL contribute neither mass nor response.

#### Scenario: A trigger on a compound body

- **WHEN** a crate has an offset sensor and two solid children, and a second body enters the sensor before touching one solid
- **THEN** only the sensor reports entry at first, the crate's mass is independent of that sensor, and the later contact identifies the exact solid and both owning bodies

#### Scenario: Mutual filtering

- **WHEN** only one side of an overlapping pair admits the other's highest membership bit and the other side subsequently admits it
- **THEN** the first commit reports no interaction and the next reports the newly admitted pair once

#### Scenario: Collision geometry has its own identity

- **WHEN** a convex body rolls onto an indexed fixed ramp while its visual model is hidden, replaced or absent
- **THEN** the same ramp faces support the body and the same physical poses, collision results and event transitions are produced
- **AND** changing only presentation data preserves the complete simulation hash

#### Scenario: Asymmetric terrain

- **WHEN** an author defines an eight-by-four cell heightfield with different slopes along X and Z, then queries two distinct vertices before and after restoring
- **THEN** the hits have the authored heights along the correct axes on both sides of the restore

### Requirement: Constrained bodies

Games SHALL connect two distinct bodies with fixed, spherical, revolute or prismatic joints using local anchors and the relevant frames or axes. Revolute and prismatic joints SHALL support travel limits and driven motion. Removing an endpoint SHALL retire its constraint before the next solve.

#### Scenario: Door and slider

- **WHEN** a motor drives a door and a sliding latch past their configured limits, while a fixed attachment and a ball joint follow the door
- **THEN** both drives stop within the documented solver tolerance, each anchor stays connected and the ball joint permits free rotation

#### Scenario: Recycled endpoint

- **WHEN** an endpoint is destroyed and another body reuses its slot
- **THEN** the new body receives no force from the retired joint and the other endpoint continues independently

### Requirement: Character placement and input

A new or teleported kinematic capsule SHALL commit placement before moving. Accepted one-shot displacements SHALL accumulate until one eligible motion commit. The last continuous velocity target for each step SHALL apply only to that step. Results SHALL identify both contributions.

#### Scenario: Spawn beside a wall

- **WHEN** a character spawns next to a wall, receives a one-shot move through it before its first commit and receives zero velocity on the next step
- **THEN** the placement step reports pending movement and the first eligible motion uses the committed wall, stops at the configured skin and consumes the request once

#### Scenario: Opposing input after teleport

- **WHEN** a teleport places a character in open space with +0.6 m pending, and the next step requests −0.1 m once and a velocity contributing −0.2 m
- **THEN** the first eligible motion combines the inputs into +0.3 m within solver precision, with zero residual request on the following idle step
- **AND** restoring the placement checkpoint reproduces the same contributions and result

### Requirement: Character movement

A kinematic capsule SHALL resolve desired displacement against the preceding committed collision scene, slide along walls, respect climb and slide angles, step over eligible obstacles and optionally snap to ground. Results SHALL separate requested and realized support motion, achieved movement, grounded state, supporting collider and blocking normals. A character SHALL be able to push a dynamic body once per step.

#### Scenario: Walk, climb and jump

- **WHEN** the character moves diagonally into a wall, climbs a low step, reaches a steep slope and then jumps beneath a ceiling
- **THEN** tangential motion survives, the step succeeds within its height and width limits, the steep slope blocks ascent, and the ceiling limits upward motion without reporting ground

#### Scenario: Moving support

- **WHEN** a platform translates, stops, reverses, rotates and descends beneath a grounded character, then carries it towards a wall
- **THEN** each unobstructed step applies the current support point's displacement exactly once, a stop adds zero motion and the wall clips actual travel at the skin
- **AND** switching support, jumping, removing the platform and rewinding each respect the current supporting lifetime

#### Scenario: Push a dynamic crate

- **WHEN** a character with a configured mass walks into a compound dynamic crate during a subdivided step
- **THEN** the controller stops at its skin, the crate receives one push at the blocking point for that character and step, and restoring the previous step reproduces the motion

### Requirement: Queries at a committed step

Ray, overlap, shape sweep and active-pair queries SHALL be read-only and identify the latest completed physics step. Before the first commit they SHALL report an uninitialized scene. Queries SHALL support layer, sensor and self exclusions, use full body and collider identities, and order equal-distance hits by collider identity. Sweeps and rays SHALL report travel in world units and surface normals where defined.

#### Scenario: Before and after a commit

- **WHEN** an update queues creation, teleport and removal and queries before and after physics
- **THEN** the earlier query describes the previous step with its original identities and the later one describes all three changes together
- **AND** an old collider id never resolves to a replacement occupying the same slot

#### Scenario: Equidistant shapes

- **WHEN** a ray and sphere sweep encounter two colliders at the same distance with a sensor in front and self excluded
- **THEN** sensor inclusion controls the first hit, the tie resolves in full collider id order, and overlap results use the same filtering and identity order

#### Scenario: Start inside a solid

- **WHEN** a solid ray starts inside a shape or a sweep starts in penetration
- **THEN** travel is zero, the result distinguishes initial overlap from an entry hit, and any undefined normal is explicitly absent

### Requirement: Ordered collision transitions

The simulation SHALL expose current solid contacts and sensor pairs and emit begin, end, enter and exit transitions exactly once per pair state change at each solved subdivision. Events SHALL be ordered by subdivision, exit before entry, pair identity and kind. Contact information SHALL include an oriented normal and measured impulse when available. Closing a pair SHALL preserve the original lifetimes.

#### Scenario: Cross a sensor within a step

- **WHEN** a body enters a sensor on one subdivision and exits on a later subdivision of the same step
- **THEN** gameplay receives one entry and one exit in that order and the committed active set excludes the pair

#### Scenario: Remove, replace and filter

- **WHEN** one touching child is removed, another is filtered out and a replacement enters contact in the same step
- **THEN** the old pairs each end once before the replacement begins, other contacts persist and rewinding reproduces the ordered stream

### Requirement: Complete and bounded physics state

A committed state SHALL preserve all data needed for identical future motion, identities, pending input, queries and ordered events. An invalid input, solver failure or exhausted capacity SHALL identify the failed operation and prevent publication of a partial physics result. Inspection SHALL expose current state bytes, configured capacity and live body, collider and joint counts.

#### Scenario: A constraint under load

- **WHEN** a snapshot with a driven hinge, sleeping bodies, a sensor pair, active contacts and pending movement is restored into a fresh App or over a different history
- **THEN** immediate queries agree and every subsequent step reproduces the uninterrupted poses, hashes, constraint response and event order

#### Scenario: State exceeds capacity

- **WHEN** the next result would exceed the configured physics image capacity
- **THEN** the failure reports the step, required and available bytes, publishes no partial poses, events or query result, and a valid earlier checkpoint can be restored

#### Scenario: Repeated restore and disposal

- **WHEN** identical checkpoints are restored thousands of times interleaved with queries and App disposal
- **THEN** live solver resources return to the baseline for the surviving Apps and memory use stabilizes after warm-up

### Requirement: Live motion and collision policy

The simulation SHALL discard locked components of dynamic velocity at creation and when locks take effect, publish zero motion for fixed bodies with velocity data, and wake sleeping dynamic bodies affected by a change in world gravity. Joint collision policy SHALL apply to existing solid contacts in the same step as the edit.

#### Scenario: Lock existing motion

- **WHEN** a moving box locks translation along X and rotation about Y, then unlocks both
- **THEN** the locked components stop before integration, free motion continues and unlocking restores no discarded momentum

#### Scenario: Reactivate a fixed body

- **WHEN** a moving body spends a step fixed and returns to dynamic with or without a simultaneous sleep policy edit
- **THEN** the fixed step reports zero velocity and the previous dynamic velocity stays discarded

#### Scenario: Change gravity after sleep

- **WHEN** a stationary dynamic body sleeps in zero gravity and the game enables gravity
- **THEN** an affected body falls immediately and restoring the checkpoint before the change reproduces the motion

#### Scenario: Disable contact under load

- **WHEN** a sliding joint disables contact between touching bodies and later permits it again while they overlap
- **THEN** the pair stops opposing motion and emits one end, then resumes contact with one begin, preserving unrelated pairs and the event sequence across restore

### Requirement: One locomotion owner per capsule

A character motor SHALL accept one selected world-space planar velocity intent per step, bounded acceleration and braking, fixed-step gravity, a jump request and additive one-shot displacements. It SHALL resolve these once before physics. Conflicting controllers or competing direct motion writes SHALL identify the body and writers before solving. Controller-only characters SHALL retain their existing low-level input rules.

#### Scenario: Independent contributions

- **WHEN** a motor requests 3 m/s along X at 60 Hz with unrestricted acceleration and receives two 0.1 m displacements in an unobstructed step with four subdivisions
- **THEN** the relative X displacement is 0.25 m within solver tolerance, the next step with immediate braking and no input adds zero X and each hit body receives at most one push

#### Scenario: Two locomotion sources

- **WHEN** manual control takes ownership from navigation as a pending route completes
- **THEN** only the selected intent reaches the capsule, the previous owner cannot stop the new one, and an additional direct velocity write reports a conflict before publishing motion

### Requirement: Step-based takeoff and landing

The motor SHALL expose placement, supported, rising and falling states. It SHALL retain jump intent and allow takeoff after support loss for explicitly configured numbers of eligible steps, consume each accepted jump once, stop upward velocity on a blocking ceiling and clear downward velocity on landing. Placement, teleport and paused repaints SHALL respect these lifetimes.

#### Scenario: Last eligible jump

- **WHEN** the character leaves a ledge with two steps of grace and requests a jump on the second eligible step or on the third in a separate run
- **THEN** only the first run takes off, the supporting point stops contributing on takeoff and replay across the edge produces the same result

#### Scenario: Buffered landing and a low ceiling

- **WHEN** a jump is queued just before landing, the game holds for many frames, advances one eligible step and the character then hits a ceiling
- **THEN** the request survives the hold, fires once on the first eligible grounded step, and the next vertical integration starts at zero upward speed

#### Scenario: Respawn in midair

- **WHEN** a falling actor teleports with a buffered jump, a former support and an already accepted displacement
- **THEN** placement discards old support and jump windows, applies the chosen velocity policy and retains the displacement once for the next eligible move

### Requirement: Support-relative character results

After each commit the motor SHALL report requested and achieved motion, requested and realized carry, support identity, contact constraints, relative velocity and takeoff or landing transitions. Relative travel SHALL equal achieved travel less realized carry. Results and all pending decisions SHALL survive restore and late join.

#### Scenario: Idle on a turning lift

- **WHEN** a stationary rider is carried around a pivot, clipped by a wall, transferred to another deck and restored mid-ride
- **THEN** the free and clipped ride contribute zero walking speed, the support change carries only from the next step, and the restored results and transitions agree with uninterrupted motion

#### Scenario: Support disappears

- **WHEN** a descending platform is deleted, its slot is reused and the character lands on the floor
- **THEN** the old support contributes no further carry, one landing identifies the floor and the replacement cannot inherit the prior anchor

### Requirement: Compound collider synchronization across edits

The backend SHALL resolve each child shape from its current full identity, owning body, collider configuration and spatial ancestry on the next physics step. It MAY reuse an equivalent previously validated frame. Reuse SHALL preserve the first-step behavior after restoration and the validation of the body's current type, child scale and character collider count.

#### Scenario: Local pose changed after a commit

- **WHEN** a game writes a child transform column directly and saves a checkpoint before stepping
- **THEN** queries still see the committed pose before the step and see the edit on the next step, including after restoring that checkpoint

#### Scenario: A character's second shape becomes solid

- **WHEN** a character with a solid capsule and a child sensor changes the sensor to a solid
- **THEN** the next step rejects the ambiguous character and restoring the earlier valid checkpoint permits movement again
