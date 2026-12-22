# Spec Delta

## ADDED Requirements

### Requirement: Shared replay evidence and object lifetimes

The Editor and replay tools SHALL expose a common ordered history of recorded inputs, scene transitions, edits, service observations, faults and mismatches when available. A selected object's history SHALL distinguish lifetimes, report changes within a requested field and step range, and link to an authored source where known. Missing evidence SHALL be distinguishable from a verified absence of changes.

#### Scenario: Follow an entity across a reused slot

- **WHEN** an entity is destroyed and a different entity later occupies its numeric slot
- **THEN** the first history ends at destruction, the second has a separate identity, and a query by ambiguous slot requests a lifetime or step.

#### Scenario: Navigate a recorded incident

- **WHEN** a scene transition, an override and a fault occur at nearby boundaries and an author chooses an event in the Editor
- **THEN** the timeline lands at the available observed or last restored boundary, the event names the requested step and the tool query returns matching ordered events and source links.

### Requirement: Evidence-based divergence localization

A comparison SHALL locate the earliest proven difference in the inspected interval, including expected and actual values where both states are available. Sparse checks SHALL report the last known matching and first known differing boundaries until a denser replay proves an exact step. An investigation SHALL preserve simulation hashes with observation enabled.

#### Scenario: States diverge and later agree

- **WHEN** two instrumented replays first differ at 12 and agree again at 14
- **THEN** inspecting the full range reports 12 and the selected differing field even when the endpoints match.

#### Scenario: Only sparse reference hashes exist

- **WHEN** the reference has a matching hash at 10 and a mismatch at 20 with no intermediate reference states
- **THEN** the result bounds the first observable difference to steps 11 through 20 and marks field attribution unavailable.
