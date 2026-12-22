# Spec Delta

## ADDED Requirements

### Requirement: Dimension-aware camera selection

The public view list SHALL distinguish 2D and 3D views, with the first canvas view primary. Both kinds SHALL participate in the same active, local camera, seat, layer, viewport, World and target selection rules. Canvas order SHALL use camera order then entity slot. The default view SHALL remain 2D when no canvas camera qualifies.

#### Scenario: Mixed Worlds and destinations

- **WHEN** a presentation 3D camera becomes active alongside a game 2D camera and each World also has a texture camera
- **THEN** only presentation cameras supply canvas views, both targets draw and removing the presentation canvas camera restores the game view

#### Scenario: Edges and overlap

- **WHEN** a pointer on a shared boundary or in an overlap reaches world input after UI routing
- **THEN** the last eligible canvas view for its seat containing the point wins, with left and top inclusive and right and bottom exclusive, and texture cameras receive no implicit canvas input

### Requirement: Spatial projection and unprojection

A 3D view SHALL support perspective with vertical field of view in radians and orthographic projection with full vertical world span. Projection and bounded screen rays SHALL use the displayed camera pose, viewport, aspect and clip planes in a right-handed Y-up space looking down local negative Z. Screen coordinates SHALL use logical pixels with Y increasing downward.

#### Scenario: Offset split and resolution change

- **WHEN** a visible point is projected through a split viewport and the result is converted back to a ray before and after a pixel ratio change
- **THEN** the point lies on each ray within the clip interval, changing only raster resolution preserves the logical location, and the camera axis projects to the viewport center

#### Scenario: Different camera models

- **WHEN** two distinct screen points are unprojected
- **THEN** perspective rays diverge from the eye and orthographic rays have distinct origins and parallel directions

#### Scenario: Clipped or invalid inputs

- **WHEN** a point lies outside the frustum, a pointer misses the viewport or an author supplies invalid projection parameters
- **THEN** projection distinguishes clipped points, out-of-view input yields no ray and invalid cameras fail with the entity, field and expected range

#### Scenario: Camera under a scaled parent

- **WHEN** a camera inherits a non-rigid world basis through its parent chain
- **THEN** view construction reports the camera and invalid basis before presenting inconsistent projection and input coordinates

### Requirement: Explicit dimensional conversions

Affine coordinate, parallax and world-rectangle operations SHALL take 2D views. An implicit affine conversion on a 3D primary view SHALL identify the dimension mismatch and direct the caller to screen rays or spatial projection. A caller SHALL be able to select a different explicit 2D view.

#### Scenario: A mixed application switches its main camera

- **WHEN** a 3D view becomes primary while a 2D inset remains visible
- **THEN** implicit screen-to-world fails with the camera identity, an explicit inset conversion still round-trips and type checking rejects an unrefined view passed to the affine helper
