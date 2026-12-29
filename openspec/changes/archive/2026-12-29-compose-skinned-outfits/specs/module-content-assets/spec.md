## ADDED Requirements

### Requirement: Author skinned parts on one model

A skinned model SHALL support named triangle ranges that require equipment flags and can be covered by other flags. Import SHALL batch compatible parts for a common skin and material before playback while preserving joint indices, weights, inverse binds, clip targets, named part membership and material boundaries.

#### Scenario: Fit the same pack over two shirts

- **WHEN** a model supplies a base shirt, a coat, a pack, straps for each upper body, hair and a helmet
- **THEN** all eight selections use one copy of each supplied piece and the same rig and clips
- **AND** the coat covers the shirt, the helmet covers the hair and the pack uses exactly the straps fitted to the selected upper body

#### Scenario: Preserve standalone inspection

- **WHEN** an author opens the default character in a model viewer and then imports the same file with optional parts
- **THEN** the default actor is clothed, its hierarchy and animation targets match the imported actor, and optional parts are available from the same asset

#### Scenario: Invalid part data

- **WHEN** a range overlaps another, splits a triangle, exceeds its primitive, names conflicting flag conditions or targets an incompatible skin
- **THEN** the failure identifies the model and affected field or binding before publishing the candidate
- **AND** the previous usable generation remains available
