## ADDED Requirements

### Requirement: Tagged spatial contacts

A finite segment against authored box and capsule volumes SHALL resolve the nearest contact in world metres. A surface entry SHALL include the struck part, material, world position and unit outward normal. The segment includes both ends. Equal distances SHALL preserve declaration order. A miss SHALL have no result. An initial overlap SHALL identify the solid at zero travel without inventing a surface witness.

#### Scenario: Trace across differently transformed parts

- **WHEN** a segment crosses the arm of a scaled actor before a rotated panel and a second segment passes through an opening
- **THEN** the first result identifies the arm and its material with the world point and transformed normal, while the second segment misses
- **AND** repeating those queries after restoration produces the same observations without advancing the world

#### Scenario: Endpoints and overlapping origins

- **WHEN** a segment ends on coincident faces, starts inside a capsule or ends just short of a face
- **THEN** the endpoint selects the first declared face, the overlap reports zero travel without a point or normal and the shorter segment misses

### Requirement: Committed contact ownership

Games SHALL be able to retain a surface contact from a committed cast using its complete collider identity and numeric surface. The retained vectors SHALL remain stable after reuse of the solver's output storage.

#### Scenario: Reuse a first-hit buffer

- **WHEN** a ray hits a tagged child collider and the caller keeps the contact before reusing the buffer for a miss and an initial overlap
- **THEN** the first contact preserves the child identity, material, point and normal and neither later result presents an entry witness
