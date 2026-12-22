# Spec Delta

## ADDED Requirements

### Requirement: Deterministic spatial hierarchy

The simulation SHALL propagate local translation, unit quaternion rotation and scale through same-World 3D parents in dependency order, preserving the full affine result. Local and previous poses needed for replay SHALL be snapshot-safe or reconstructible on restore. Spatial math and ordering SHALL be deterministic across supported simulation hosts.

#### Scenario: Rotated descendants of a scaled parent

- **WHEN** identical inputs rotate a child beneath a non-uniformly scaled parent on two hosts and both replay from an intermediate snapshot
- **THEN** the transformed basis points match the composed parent and child matrices, including shear, and every corresponding step hash is identical

#### Scenario: Spatial changes between steps

- **WHEN** only one of two equal simulations has presentation-only spatial entities updated before and after presentation callbacks
- **THEN** the next drawn pose reflects the last presentation writes and both simulations have identical entity allocation, snapshot bytes and hashes

### Requirement: Spatial pose interpolation and discontinuities

Displayed transforms SHALL interpolate each local translation and scale linearly and rotations along the shortest unit-quaternion arc before hierarchy composition. First display, teleport and hierarchy discontinuities SHALL reset affected interpolation histories. Restoring a game step SHALL draw that step immediately and seed subsequent interpolation from restored state.

#### Scenario: Opposite quaternion signs

- **WHEN** two successive rotations encode the same orientation with opposite signs
- **THEN** intermediate frames keep the orientation and finite unit length, including on descendants

#### Scenario: Parent teleports and the player rewinds

- **WHEN** a parent teleports with a model and a camera beneath it, then playback returns to an earlier step
- **THEN** both descendants snap with the parent at each discontinuity, the next ordinary step interpolates from that pose and independent presentation entities keep their poses

### Requirement: Atomic spatial parenting

A spatial hierarchy SHALL reject cycles, mixed-dimensional transform chains, ambiguous dual transforms and cross-World parenting. Keeping world pose on reparent SHALL succeed only if the required local transform can be represented as translation, rotation and scale. Failure SHALL identify the affected entity and cause before publishing a mutation.

#### Scenario: Parent change requires shear

- **WHEN** preserving world pose requires an inverse of a singular parent or a sheared local matrix
- **THEN** the operation reports the reason and leaves the relation, pose, descendants and interpolation history intact

#### Scenario: Expressible parent change

- **WHEN** a rotated child moves between two uniformly scaled spatial parents with world preservation enabled
- **THEN** its world-space origin and basis vectors remain fixed through the next displayed frame
