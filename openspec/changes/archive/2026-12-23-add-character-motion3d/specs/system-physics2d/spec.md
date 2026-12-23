## ADDED Requirements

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
