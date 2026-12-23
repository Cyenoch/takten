## ADDED Requirements

### Requirement: One collision catalog per project revision

The build SHALL prepare selected recipes and manual entries before resolving shape references. Authoring, preview, playtest and every physics target SHALL use the same ordered names and physical fingerprint for a given snapshot. Generation or compatibility failure SHALL preserve the previous complete publication.

#### Scenario: Clean checkout and offline replay

- **WHEN** a project with manual terrain and a baked ramp is built from empty generated storage and again from a warm cache for web, mini games and a headless verifier
- **THEN** the catalog fingerprints and probe hits agree, the verifier needs only physical data, and targets omitting physics acquire no collision data or baker

#### Scenario: Stale work and same-name edits

- **WHEN** a slow bake is overtaken by a changed vertex under the same name and the newer bake completes first
- **THEN** only the newer candidate can publish and a checkpoint with the older physical fingerprint is rejected before replacing live state

#### Scenario: Unrelated appearance change

- **WHEN** a visual-only texture or decorative mesh changes outside the selected proxy
- **THEN** physical geometry, its compatibility identity and the simulated contact sequence stay the same

### Requirement: Planar collision publication

Builds SHALL verify accepted planar shapes against the selected mask and recipe revision. Standalone 2D packages SHALL carry only ordinary authored physical data for the result. Rendering-only repacks SHALL leave its physical identity intact.

#### Scenario: Stale mask and clean build

- **WHEN** a blocking pixel changes after acceptance and a game is built from clean storage
- **THEN** the build identifies the stale placement and requires an updated acceptance, after which a headless hit agrees with preview and the planar bundle contains no 3D solver or mask decoder for collision
