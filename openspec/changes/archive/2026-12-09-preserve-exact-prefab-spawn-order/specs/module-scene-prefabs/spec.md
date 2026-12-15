## ADDED Requirements

### Requirement: Explicit prefab scene membership

`spawnPrefab` SHALL allow callers to suppress the implicit `SceneMember` tag for every part of an instance. It SHALL otherwise use the existing scene membership policy and the compiled order of stable part IDs for allocation and blueprint commands.

#### Scenario: Replace a game-owned spawn in a step system

- **GIVEN** a simulation with scene switching enabled, a prefab with data and tag components, and an equivalent sequence of queued ECS commands in a second identical simulation
- **WHEN** both systems construct the entities and the prefab system opts out of implicit scene membership
- **THEN** the worlds have the same allocated entity IDs, iteration order and state hash after the step.
