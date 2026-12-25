## ADDED Requirements

### Requirement: High-Precision Logarithmic Cluster Lookup Across Backends

Clustered Forward+ fragment shaders MUST compute tile `(x, y)` and logarithmic depth slice `z` in `highp` floating point, clamp indices strictly within grid bounds, and evaluate matching attenuation and spot cone falloff across WebGL2 and WebGPU.

#### Scenario: Reversed-Z and standard-Z projections map to identical depth slices

- **WHEN** a camera evaluates clustered lighting under WebGL2 standard-Z or WebGPU/WebGL2 reversed-Z
- **THEN** view-space linear depth maps through the same logarithmic slice formula `floor(log(linearZ / near) * sliceScale)` so identical cluster light lists are shaded on both backends

#### Scenario: Cluster lookup stays free of out-of-bounds reads at frustum boundaries

- **WHEN** fragments fall on the exact viewport border, near plane, or far plane
- **THEN** cluster coordinates `(x, y, z)` and per-cluster light counts are clamped to valid table ranges without undefined buffer reads or `NaN` lighting

### Requirement: Normal-Biased Spherical Harmonics L2 Evaluation

Irradiance volume shaders MUST evaluate L2 Spherical Harmonics (`9` RGB coefficients) in `precision highp float;`, applying visibility-weighted trilinear interpolation biased along the geometric normal and clamping negative ringing lobes to zero.

#### Scenario: High-contrast probe transitions remain non-negative and finite

- **WHEN** a `LightProbeVolume3D` encodes bright directional sunlight opposite deep shadow
- **THEN** the evaluated L2 spherical-harmonics diffuse irradiance clamps any Gibbs ringing below `0.0` so dark sides never produce negative radiance
