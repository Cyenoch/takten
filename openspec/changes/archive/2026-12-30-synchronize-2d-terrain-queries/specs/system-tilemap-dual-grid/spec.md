# Spec Delta

## ADDED Requirements

### Requirement: Finite terrain edits across extent changes

At the documented terrain commit boundary, visible cells, solid fixtures, light occluders and walkable cells SHALL agree with a fresh build of the same authored bounds, occupied layers and edits. Restore SHALL reproduce that agreement before the next query.

#### Scenario: Grow and remove a chunk

- **WHEN** a floor crosses a negative chunk boundary, a second layer supplies a wall and one layer is removed before clearing the last occupied chunk
- **THEN** each committed view matches a clean build, including surviving wall tests, shadow coverage, empty cells and any explicitly reserved bounds

#### Scenario: Restore across a resize

- **WHEN** the same final cells are reached by reversed edit order or replay after a checkpoint preceding expansion
- **THEN** render samples, collision probes, path costs and simulation hashes match the corresponding clean run

#### Scenario: Remove a contributor during update

- **WHEN** a deferred update command destroys a wall layer or removes its navigation component without painting a cell
- **THEN** the route opens in the same step and in the snapshot taken after it, and the physical wall remains only when the command removed just navigation
