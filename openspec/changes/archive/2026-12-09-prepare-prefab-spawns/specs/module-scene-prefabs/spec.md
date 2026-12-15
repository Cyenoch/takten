## ADDED Requirements

### Requirement: Prepared prefab root spawning

The scene runtime SHALL provide a prepared spawner for a single transformless prefab entity with no authored references or relations. Preparation MUST validate the selected override layout. Each call SHALL reserve and return the root ID, capture the override values and queue the blueprint in normal deferred order. The spawner SHALL honor the scene membership option and reuse command payload storage in steady state.

#### Scenario: Reuse the same override values object across queued spawns

- **GIVEN** a prepared root spawner with a selected override field and an authored field that is left at its default
- **WHEN** game code changes the override between two spawns in the same step and flushes the World
- **THEN** each entity has the override value present when it was queued and retains the authored default
- **AND** add listeners see those final values in the same order as with incremental ECS adds.

#### Scenario: Reject a misspelled override during setup

- **GIVEN** a compiled prefab and an override record with an unknown component field
- **WHEN** game code prepares the spawner
- **THEN** the error identifies the prefab and field before any entity is reserved.

#### Scenario: Change the override layout after preparation

- **GIVEN** a prepared spawner in development
- **WHEN** game code replaces an override component object or selects another field before calling it
- **THEN** the call SHALL report the changed override layout before reserving any entity ID.
