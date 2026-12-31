## ADDED Requirements

### Requirement: Conservative AABB Hi-Z Projection and Depth Comparison

Hi-Z occlusion culling compute shaders MUST project all 8 corners of each world-space AABB into clip space, pass any AABB intersecting the near plane conservatively, select the mip level where the screen footprint spans at most `2x2` texels, and compare the AABB's nearest depth against the conservative Hi-Z depth with precision margin.

#### Scenario: Object straddling the camera near plane is never falsely culled

- **WHEN** a large mesh's AABB intersects or encloses the camera near clipping plane
- **THEN** the culling kernel marks the object visible immediately without dividing by non-positive clip `w`

#### Scenario: Conservative mip selection handles both standard-Z and reversed-Z

- **WHEN** an AABB projects to a `12 x 10` pixel screen rectangle
- **THEN** the kernel samples the `4`-texel footprint at mip level `ceil(log2(max(12, 10))) - 1` using `max` comparison under standard-Z (`min` under reversed-Z) with conservative epsilon bias so partially visible objects are never falsely dropped
