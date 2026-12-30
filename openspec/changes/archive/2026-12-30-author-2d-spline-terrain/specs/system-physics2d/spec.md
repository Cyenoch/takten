# Spec Delta

## ADDED Requirements

### Requirement: Aligned collision for curved terrain

A baked 2D contour SHALL keep visible ground, static contacts and configured walkable boundaries within the declared approximation and agent clearance tolerances. Simulation SHALL consume the same accepted geometry across restore.

#### Scenario: Cross a tessellation seam

- **WHEN** a character walks uphill across segment and chunk joins and jumps onto the next curve
- **THEN** the contact follows the reviewed surface within the stated tolerance without a seam snag, and a route stays inside the corresponding clearance boundary

#### Scenario: Restore a curved landing

- **WHEN** a checkpoint before landing is restored after the camera zoom and quality change
- **THEN** the contact step, surface identity and resulting simulation hash match uninterrupted play
