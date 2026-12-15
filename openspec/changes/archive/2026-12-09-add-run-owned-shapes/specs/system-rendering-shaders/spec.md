## ADDED Requirements

### Requirement: Run-owned shape geometry

The system SHALL support releasable runtime mesh and outline definitions and explicit removal of instance sets. After release, a runtime definition's handle SHALL no longer resolve. An instance name SHALL be available for reuse after removal.

#### Scenario: Release transient geometry

- **GIVEN** entities using transient geometry and instance sets
- **WHEN** their owner despawns them and releases the geometry and sets
- **THEN** the released handles no longer resolve and a subsequent run can register an instance set with the same name.
