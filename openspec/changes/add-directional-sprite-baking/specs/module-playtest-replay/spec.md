# Spec Delta

## ADDED Requirements

### Requirement: Inspect displayed directional sprites

During replay, an author SHALL be able to compare the intended source sample, delivered texture and actual displayed placement for a selected actor. Evidence SHALL identify the recorded step, presentation time, camera, direction, held frame, anchor and actual motion relative to its support. Inspection SHALL preserve the recorded inputs, simulation hashes and collision path.

#### Scenario: Locate an error introduced by packing

- **WHEN** a texture is delivered with its trimmed origin shifted by one pixel
- **THEN** the comparison identifies the affected frame and offset at the delivery stage while retaining the original contact measurement

#### Scenario: Measure motion between texture changes

- **WHEN** the display updates twice per sprite interval and the actor moves during the held frame
- **THEN** the report separates the peak at texture changes from the peak across all displayed frames and identifies the worst display time

#### Scenario: Stop against a wall on a moving platform

- **WHEN** the actor's movement is clipped by collision and the replay is paused, restored and resumed
- **THEN** comparison uses applied support-relative movement and accounts for root translation once
- **AND** missing support or screen evidence is marked unavailable for the affected range
