## ADDED Requirements

### Requirement: Live 2D constraints

The system SHALL discard angular velocity on locking a dynamic body, require a first joint endpoint and distinct resolved bodies, and clear reaction loads when neither endpoint is dynamic.

#### Scenario: Lock and release

- **WHEN** a spinning body locks rotation for several steps then unlocks
- **THEN** the spin stops immediately and remains zero in the absence of new angular input

#### Scenario: Endpoint changes

- **WHEN** a loaded dynamic body attached to the world becomes static
- **THEN** the next step reports zero force and torque while a missing first endpoint or a self connection produces a diagnostic

### Requirement: Consistent 2D collision geometry

The system SHALL preserve valid thin polygon coverage, reject self-intersecting convex input and retain child shapes, filtering and rotated offsets when applying an elliptical footprint. Authoring tools SHALL respect the stored vertex limits and use scene vertex order, world-unit dimensions and segment radius for collision bounds.

#### Scenario: Thin terrain and a compound character

- **WHEN** a thin platform is decomposed and a character with an elliptical root and a blocking child moves against terrain
- **THEN** the platform retains its covered area and the child's collision filter and geometry still constrain motion

#### Scenario: Edit and query a collider

- **WHEN** an editor changes vertex keys or an entity changes visual scale
- **THEN** equivalent geometry at the same world pose has equivalent collision bounds, including segment thickness
- **AND** deleting a point from a four-vertex stored open chain is rejected
