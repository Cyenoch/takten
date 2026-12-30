# Spec Delta

## ADDED Requirements

### Requirement: Finite grid bounds after tile edits

A finite tile-derived grid SHALL retain its logical identity and world alignment while updating origin, covered cells, area, cost and clearance. A changed footprint SHALL invalidate affected cached and pending paths before delivery.

#### Scenario: Reach the third floor cell

- **WHEN** two adjacent 16-unit walkable cells gain a third equal-cost cell on the right and the edit commits
- **THEN** the grid spans three cells, the new cell has area 1 and the first-to-third route costs 32 just as on initial load

#### Scenario: Shrink under a queued search

- **WHEN** a queued destination disappears, the grid empties and a new floor starts to the left of its old origin
- **THEN** no route crosses removed cells, the empty state reports no route and fresh paths use the new world coordinates

#### Scenario: Change a door inside existing bounds

- **WHEN** one interior doorway closes while a disjoint region is loaded
- **THEN** affected agents honor the new clearance and diagnostics show no full grid rebuild or reload of untouched chunks

#### Scenario: Replace or retire an area definition

- **WHEN** the active tile set changes the cost of area 1 from 1 to 3 under the same map handle and its layer subsequently leaves navigation
- **THEN** the three-cell path costs 96 and then 32 with default settings, cached fields follow both changes, and each game-defined field takes precedence over terrain and configured defaults across restore

#### Scenario: Leave an endless grid without a focus

- **WHEN** an endless layer replaces finite ground without a focus or loses its last focus during update
- **THEN** the committed grid has one blocked cell and restores the focused window when replay returns to the focused checkpoint
