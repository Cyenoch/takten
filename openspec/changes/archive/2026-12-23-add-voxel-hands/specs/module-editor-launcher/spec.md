## ADDED Requirements

### Requirement: Voxel hand placement

The Parts panel SHALL preview either hand at an editable wrist using the current palette selections. Acceptance SHALL create one history entry with independently selectable parts. Invalid placements SHALL identify the conflict and preserve the accepted model and history.

#### Scenario: Place a hand and revisit its thumb

- **WHEN** the author previews a hand, accepts, undoes, redoes, saves and reopens it
- **THEN** undo removes the full hand and the reopened thumb segments and fingers can each be selected and edited

#### Scenario: Block an incomplete insertion

- **WHEN** a hand extends outside the grid, intersects an occupied cell or reuses an existing part ID
- **THEN** the editor reports the offending extent, occupied location or duplicate ID, keeps the form available for correction and applies none of the proposed parts
