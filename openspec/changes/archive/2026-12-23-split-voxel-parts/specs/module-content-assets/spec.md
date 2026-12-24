## ADDED Requirements

### Requirement: Split touching voxel parts

The voxel edit command SHALL divide one part or a selected region of it at ordered whole-cell planes on X, Y or Z. Each band SHALL become an independently addressable child. The edit SHALL preserve occupancy, swatches, placement and existing joint assignments. An empty band, duplicate ID, invalid plane or protected edit SHALL fail atomically.

#### Scenario: Split a painted panel

- **WHEN** an author divides a region of a rotated panel at three planes
- **THEN** the four pieces touch, the frame keeps its previous owner and the new pieces can be moved independently after saving and reopening

#### Scenario: Split an animated object

- **WHEN** an author splits a bound part, splits a child again and saves the project
- **THEN** every resulting piece follows the original joint until reassigned, and undo restores the model and rig together

### Requirement: Contact shading for voxel cuts

Authors SHALL be able to mark cuts with fine contact shading. The editor and delivered texture SHALL shade matching cut surfaces only where they touch in the authored pose. The marked edges SHALL preserve swatch colors at cell centers, occupied volume, silhouette and the geometry of an unmarked split.

#### Scenario: Separate and rejoin

- **WHEN** an author slides one piece away, places an unrelated or copied piece against the old cut and then restores the original
- **THEN** the line disappears at separation, stays absent on incidental contact and returns along the reunited faces

#### Scenario: Subdivide a touching piece

- **WHEN** an author divides an adjacent piece again with shading off
- **THEN** the new cut has no line and the existing marked boundary continues across the new pieces

#### Scenario: Export a rectangular solid

- **WHEN** an artist exports a solid cuboid cut into four bands
- **THEN** the static result uses twelve triangles, while four separate joint assignments retain both side walls at each cut
