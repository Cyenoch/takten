## ADDED Requirements

### Requirement: Editable named terrain surfaces

A game SHALL be able to replace an application's named heightfield using a complete immutable value. A terrain tile SHALL reflect the current height and optional sRGB vertex tints in both spatial renderers. The shared height query SHALL interpolate the triangles of the full-resolution source and distinguish positions outside the field.

#### Scenario: A saddle beneath a prop

- **WHEN** a game samples either side of a non-planar cell, its shared diagonal and the outermost source edge
- **THEN** the sampled height agrees with the corresponding full-resolution triangle at each point
- **AND** a sample beyond the rectangle reports no surface

#### Scenario: Looking up an optional survey

- **WHEN** a named heightfield has yet to be registered or has been removed
- **THEN** an optional lookup returns undefined and a required tile lookup still reports the missing source

#### Scenario: Replacing one source under multiple views

- **WHEN** a preview replaces one named source with a painted rise, then restores its previous value
- **THEN** color, depth and displayed geometry reflect each value in order
- **AND** obsolete buffers are retired without changing other named fields or another application

#### Scenario: Existing unpainted sources

- **WHEN** a game registers a heightfield with no tint array
- **THEN** existing material appearance, tile seams, stride and level selection are preserved

### Requirement: World-space terrain sampling

Given the inverse world transform of a heightfield, a game SHALL be able to query the highest world Y on its full-resolution triangles at a specified world X and Z. This query SHALL be independent of rendering, physics backends, level of detail and the sign of world Y.

#### Scenario: A tilted or sheared survey under a vertical line

- **WHEN** the inverse transform maps a world vertical line across cells or through both triangles of one cell
- **THEN** the query returns the highest intersection with the same 01–10 triangles as local height sampling
- **AND** it includes an intersection on the perimeter and reports no surface if the line misses the field

#### Scenario: An upright survey under a transformed parent

- **WHEN** the local X and Z of a vertical line are independent of world Y
- **THEN** one local height sample determines its world Y, including parent translation and nonuniform scale

### Requirement: Clipped terrain rays in simulation

A fixed step SHALL be able to find the nearest eligible front-facing intersection of a world ray with the full-resolution terrain triangles using the inverse world transform and the original ray parameter. Both ends of the clip interval SHALL be inclusive. The query SHALL run without a graphics or physics backend.

#### Scenario: A narrow ridge hides a second surface

- **WHEN** a clipped ray enters the sheet on a steep triangle and hits another front-facing triangle farther away
- **THEN** the first hit is returned even when the ray starts above a different cell
- **AND** clipping away or excluding the first hit returns the next eligible front face

#### Scenario: Transform a sheet and clip the ray

- **WHEN** a ray meets an edge or face of a tilted or nonuniformly scaled sheet at either clip endpoint
- **THEN** the query preserves that contact and its original world parameter
- **AND** a ray with no direction, a coplanar ray on a flat sheet or a ray missing the sheet reports no hit
