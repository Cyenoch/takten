# Spec Delta

## ADDED Requirements

### Requirement: Predictable capsule posture and supporting plane

A static character motor SHALL provide the selected support normal and achieved velocity and accept a bounded change to capsule height about a fixed foot position. Authority and prediction SHALL check clearance before expansion, preserve valid support and reject blocked expansion without losing movement or consuming an extra step. The selected dimensions and support facts SHALL survive restore.

#### Scenario: Traverse low clearance on a slope

- **WHEN** a capsule shortens on a ramp, passes below a beam and requests its original height under and then beyond the beam
- **THEN** the foot remains on the ramp, the first expansion is blocked, the second succeeds and live and checkpointed runs agree on height, support normal, achieved displacement and contact order

#### Scenario: Restore beneath a ceiling

- **WHEN** a motion checkpoint with reduced height and a pending expansion is replayed after a wall collision
- **THEN** no pose penetrates a solid or gains a duplicate launch, and the same eligible step restores full height in both runs

### Requirement: Predicted velocity control and motor handoff

A static capsule predictor SHALL accept a selected world-space velocity in three axes, constrain it against the same committed fixed geometry as live controller motion, and report achieved displacement, support, normals and first contact. A switch to motor intent SHALL retain the solved pose and consume exactly one motion command per step.

#### Scenario: Approach a high surface

- **WHEN** a capsule descends at varying velocities toward a platform above lower ground and a second run crosses the platform edge before contact
- **THEN** read-only downward queries and predicted motion agree with live motion on first valid support, travel and contact step, and neither run crosses a blocking surface

#### Scenario: Change owner on support

- **WHEN** a controller yields to motor input after supported contact and the same suffix repeats from a pre-contact checkpoint
- **THEN** the next grounded command advances once from the solved pose, old vertical intent is spent, and replay has identical ownership and contact transitions

### Requirement: Checkpointed jump input against static geometry

An opted-in static character prediction SHALL accept jump input and reproduce the authoritative motor's press, release, buffer, support grace, takeoff, contact and landing decisions from a committed checkpoint. It SHALL preserve configured planar carry and launch policy, count eligible simulation steps only and leave live bodies, queries and events untouched.

#### Scenario: Compare the last legal takeoff

- **WHEN** a moving capsule leaves a ledge with two grace steps and replays an input suffix from the ledge with a jump on the second or third eligible step
- **THEN** authority and prediction launch only in the second-step run, carry the configured horizontal velocity and agree on phase, contact and jump consumption for every step

#### Scenario: Resume a held or released request

- **WHEN** a checkpoint contains a press buffered just before landing and the user holds it across a pause and then releases under a low ceiling
- **THEN** replay launches once on the same eligible step, applies the release limit once, cancels upward speed at contact and lands on the same step as the authoritative motor
- **AND** repeated prediction from that checkpoint produces identical outputs without changing the live scene

#### Scenario: Replace the motion source

- **WHEN** a teleport, geometry replacement or restore invalidates a predictor with a pending jump
- **THEN** a stale advance fails before publication, and a newly bound predictor follows the replacement checkpoint's placement and jump state exclusively

#### Scenario: Retain bounded prediction cost

- **WHEN** a warmed static profile replays repeated twelve-command sequences containing jumps on its declared qualification device
- **THEN** p95 cost stays at or below 1 ms and p99 at or below 2 ms, p99 position error stays within one centimetre of the corresponding live motion and all discrete decisions agree
