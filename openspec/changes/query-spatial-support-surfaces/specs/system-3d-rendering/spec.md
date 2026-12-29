## ADDED Requirements

### Requirement: Ordered spatial supports

Given world-space X and Z, a support query SHALL return the highest eligible contact at or below the requested height ceiling. Given a finite clipped ray, it SHALL return the nearest eligible contact. Both queries SHALL report a world point, a unit geometric normal, a stable source ID, a surface kind, a material and a floor. An empty selection SHALL yield a miss. Equal contacts SHALL follow supplied surface order.

#### Scenario: A roof terrace above a room

- **WHEN** a lower room, a stair tread and an outdoor landing overlap in plan and the caller selects a level or a ceiling
- **THEN** the returned point belongs to the highest permitted support, respects openings and follows its current affine basis
- **AND** removal or restoration of that support changes the answer on the same simulation step

#### Scenario: A bridge above a river

- **WHEN** the caller includes water and aims through a gap between sloping banks and bridge planks
- **THEN** the nearest eligible surface wins within both ray limits, and a solid-only sample excludes the water

#### Scenario: A crest emerges through a deck

- **WHEN** the authored terrain and a level board overlap, and the terrain crosses the ray in front of the board
- **THEN** the first terrain triangle gives the point and normal, even if the next contact on the board lies in another placement cell

### Requirement: Support of a level rectangular base

The system SHALL measure the highest point of full-resolution terrain triangles inside a world-axis-aligned rectangular base, respecting its inverse world projection and the terrain perimeter.

#### Scenario: A slope along one edge

- **WHEN** the highest contact is the intersection of a diagonal mesh edge with the side of a base under a rotated, nonuniformly scaled parent
- **THEN** the resulting height clears the crest even when it lies above the sampled centre and all four corners

### Requirement: Support-relative display attachment

A model with a local support point SHALL follow the sampled height at the transformed foot. The system SHALL account for shared transformed ancestors exactly once, preserve all linear basis terms and keep the authored pose intact. A change to only nearby height samples SHALL limit resampling to affected feet.

#### Scenario: A branch carries both a surface and props

- **WHEN** an author lifts, rotates or scales a shared parent and changes a few samples on the surface
- **THEN** each attached branch receives its displacement relative to the shared ground plane once, its children retain their local poses and remote feet keep their previous results

#### Scenario: Replacement and restoration

- **WHEN** an immutable surface revision is replaced or restored, or a different scene reuses the same object identifiers
- **THEN** every result agrees with a fresh query from that occurrence and the simulation state retains its original transforms

#### Scenario: Props on a separately carried bridge

- **WHEN** a deck moves with a branch above an independent survey
- **THEN** the deck and the survey compete at each foot, and the branch’s rise contributes once even when the edited ground overtops the deck
