## ADDED Requirements

### Requirement: Articulated voxel hand recipe

The voxel tools SHALL generate editable parts for either hand from an integer wrist, side and palette choices. Each hand SHALL expose stable part IDs, parent relationships and grid joint pivots for a palm, three independent segments per finger and two segments for the thumb.

#### Scenario: Mirror a resting hand

- **WHEN** the author generates hands facing along opposite X directions with palms down
- **THEN** both thumbs extend toward negative Z, the longest finger reaches nineteen cells from the wrist and the four fingers touch along faces with staggered knuckles, tapered tips and distinct owners

#### Scenario: Pose a single finger

- **WHEN** an author moves the proximal part of one finger after reopening the model
- **THEN** its intermediate and distal parts follow while the palm and neighboring fingers keep their placement and colors

### Requirement: Elongated voxel grids

The voxel document and editing tools SHALL support one to 256 cells per dimension with at most 2²¹ cells in total.

#### Scenario: Author a full arm span

- **WHEN** an author edits a 192 × 100 × 84 grid and draws a line from the first to the last column
- **THEN** the line covers all 192 columns and a round trip preserves both endpoints

#### Scenario: Bound memory before replay

- **WHEN** the grid dimensions exceed the axis or total cell budget
- **THEN** the document reports a size error before replay
