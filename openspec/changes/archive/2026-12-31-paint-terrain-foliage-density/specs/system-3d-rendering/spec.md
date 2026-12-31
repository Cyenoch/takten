# Spec Delta

## ADDED Requirements

### Requirement: Sample painted terrain density for display scatter

An authored terrain MAY carry a single normalized density value per terrain vertex. Its density sampler SHALL interpolate on the same full-resolution triangles as height, with zero density outside the terrain or where the optional mask is absent. Using the mask for presentation SHALL preserve height queries, tint, simulation inputs and replay compatibility.

#### Scenario: Thin one side of a path

- **WHEN** a project uses the mask to scatter the same seed and spacing before and after lowering density in part of a slope
- **THEN** surviving candidates keep their positions, rotations and scales, and candidates outside triangles touched by changed samples keep their previous acceptance
- **AND** switching display detail or generating adjacent tiles separately produces the same set of poses as a single full-resolution query

#### Scenario: Load and inspect a mask

- **WHEN** an existing terrain has no mask and a project already supplies its own scatter rule
- **THEN** painting is available from an empty mask and the existing rule still controls placement until the project chooses the mask
- **AND** a malformed mask reports the terrain file and invalid count or sample at import
