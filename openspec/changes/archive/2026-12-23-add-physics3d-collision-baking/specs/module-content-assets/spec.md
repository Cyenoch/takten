## ADDED Requirements

### Requirement: Explicit collision sources

Authors SHALL be able to name a collision output and select a rigid GLB scene or node set, an independent proxy asset, or evaluated voxel solids. Conversion SHALL preserve metre units, pivot, full affine ancestry, per-instance transforms and outward winding in collider-local space. Selection SHALL resolve unambiguously within the chosen source revision.

#### Scenario: Mirrored instances and an unindexed primitive

- **WHEN** a non-indexed triangle under a translated, mirrored parent occurs twice with different instance translations
- **THEN** both triangles appear once at their transformed locations with the same outward side as the source and with the enclosing body's pose still unapplied

#### Scenario: Repaint a cut doorway

- **WHEN** a voxel arch with a noncentral pivot is painted, then a cell in the opening is filled
- **THEN** paint alone preserves the collision fingerprint and the filled cell changes the hit at its pivot-relative location, independently of the visual delivery budget

#### Scenario: Deformed or unresolved selection

- **WHEN** a selected mesh is skinned, morphed or under a moving node, or reimport leaves two candidates for a selected node
- **THEN** the bake identifies the source, selection and reason and offers a rigid proxy or explicit reselection before replacing the usable result

### Requirement: Bounded physical proxies

A bake SHALL support fixed indexed surfaces, convex hulls and explicit decomposition into individually named convex parts. It SHALL check source work, actual output sizes, finite coordinates and validity in the precision used by physics. Exceeding a limit SHALL report the offending output, measured or required value and limit before publication.

#### Scenario: Open passage and a movable prop

- **WHEN** a designer selects a fixed arch and a separate movable U-shaped prop assembled from three named convex pieces
- **THEN** a probe passes through each opening, hits each side and identifies the relevant part, and selecting a fixed surface for the moving body fails validation

#### Scenario: Approximation exceeds its limit

- **WHEN** the requested decomposition limit is four parts and the candidate contains seven
- **THEN** the preview reports seven against four, allows a simpler selection and publishes zero truncated or substituted pieces

#### Scenario: Precision collapse

- **WHEN** two distinct vertices become coincident at physical precision or all points of a requested hull are coplanar
- **THEN** the tool locates the invalid face or hull and preserves the previous generation

### Requirement: Bake a planar collision mask

An author SHALL be able to select an explicit 2D source frame or mask, alpha threshold, untrimmed pivot and world units per pixel. The bake SHALL preserve holes and disconnected regions in convex parts at collider precision. Atlas layout, visual scaling and frame playback SHALL be independent of the accepted body.

#### Scenario: Repack a trimmed ring

- **WHEN** a cropped frame containing a three-by-three ring with its center empty and a fourth-row pixel touching only at a corner is packed on a different page
- **THEN** both bakes cover exactly nine source cells, keep the center empty and the island separate, and have identical pivot-relative geometry and identity

#### Scenario: Empty or expensive mask

- **WHEN** every pixel is at or below threshold, or the mask exceeds the vertex or piece limit
- **THEN** the tool reports the frame, measured cost and reason and preserves the last accepted shapes
