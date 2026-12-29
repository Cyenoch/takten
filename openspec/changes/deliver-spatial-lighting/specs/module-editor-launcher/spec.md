## ADDED Requirements

### Requirement: Spatial lighting inspection

Authors SHALL be able to inspect captured lighting for each view, including light admission, cluster overlap, shadow coverage and invalidations, indirect sampling and resource cost. Inspection SHALL distinguish unavailable measurements from measured zero. A disabled inspector SHALL require no dedicated debug pass or readback. The CLI SHALL expose the same captured observations for reproducible rendering checks.

#### Scenario: Investigating a dark doorway

- **WHEN** an author opens the lighting details for a captured view and selects a region or lamp
- **THEN** the tool reports relevant admitted and excluded lights, their visibility and shadow status, cache state and available probe evidence with their source view, including after pausing

#### Scenario: Comparing actual renders

- **WHEN** an automated capture changes the state of a door, a lamp or a probe volume at fixed exposure
- **THEN** the resulting image and observations can be compared with an uncached reference, with graphics timing, submission counts and upload volume kept distinct
