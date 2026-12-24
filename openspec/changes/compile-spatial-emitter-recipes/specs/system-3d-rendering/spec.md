# Spec Delta — E1 · REQ-020, REQ-003, PERF-004

## MODIFIED Requirements

### Requirement: Spatial effect resources and limits

Spatial playback SHALL bound live instances, compatible batches and geometry independently under the selected quality policy. It SHALL share immutable sources, retire per-play state on cancellation or expiry and recover the current sample after device replacement. A recipe's outputs SHALL share particle rows across views while preserving view-local ordering, depth and picking.

#### Scenario: Limit copies and restore the display

- **WHEN** a quality limit reduces decorative geometry, one of two plays ends and the device is restored during the survivor's unfolding motion
- **THEN** the cost report names the affected layer and limit, the surviving effect resumes at its current age with valid textures and closing the last play releases its owned resources

#### Scenario: Orbit and replace the device

- **WHEN** opposite views observe a mesh, billboard, plane, beam and ribbon from the same emitter before and after device loss
- **THEN** the particle clock advances once per tick, each view agrees with its own transparent reference and displayed pick, and the recovered frame resumes the current sample with valid resources

#### Scenario: Play two bursts through the example

- **WHEN** a player triggers two compatible 25-copy effects together in the standalone 3D example at low quality with other budgets available
- **THEN** all 50 copies appear, the report records fewer batches than instances, and resetting during a tail releases it before a repeat
