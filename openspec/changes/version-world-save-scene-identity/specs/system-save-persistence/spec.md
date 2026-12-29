# Spec Delta

## ADDED Requirements

### Requirement: Versioned scene compatibility for World saves

A World save SHALL carry its simulation scene identities in a versioned image. Before installing the image, restoration SHALL reject unavailable or incompatible referenced scenes with `WORLD_LAYOUT` and identify the conflicting target. A failed check SHALL preserve the live World, pending work, restore count, scene lifetimes and saved record. A missing legacy identity SHALL require verified provenance for migration.

#### Scenario: Insert a part before a saved part

- **WHEN** the saved layout contained `locker` and `wall`, the wall was destroyed, and the destination inserts `alley` before `locker` in the same file
- **THEN** restoration reports the file and incompatible simulation revision before any observer runs and the current game can continue

#### Scenario: Missing deferred content

- **WHEN** a referenced layout from a deferred package is unavailable at restore time
- **THEN** restoration identifies the missing layout and the same save can be retried after the matching package is provided

#### Scenario: Replay through a compatible visual update

- **WHEN** a saved World is opened with the same simulation, different presentation content and a different preload order
- **THEN** saved parts resolve to their original identities and at least 120 subsequent fixed steps, including a scene switch, produce matching state hashes

#### Scenario: Preserve the format boundary

- **WHEN** a v2 scene image has no independently verified source revision or a previous release encounters a newer save kind
- **THEN** the new reader refuses to guess the old layout, the older reader reports the newer kind and each retains the original record

#### Scenario: Read an existing scene-free save

- **WHEN** a World without scene support receives a scene-free v2 image with a matching layout
- **THEN** the game can still restore that image without supplying scene identities
