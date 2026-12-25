## ADDED Requirements

### Requirement: Clustered Forward+ Local Light Culling

On `medium` and `high` quality tiers, the 3D renderer MUST support Clustered Forward+ local light culling over a logarithmic-depth 3D frustum grid so scenes can evaluate up to 64 (`medium`) or 256 (`high`) active in-frustum `PointLight` and `SpotLight` entities while shading each fragment only against lights intersecting its cluster.

#### Scenario: Dense local light scene exceeds 16 lights without dropping visible fixtures

- **WHEN** a `high`-tier view contains 96 in-frustum point and spot lights distributed across a town or corridor
- **THEN** Clustered Forward+ assigns each light to intersecting 3D frustum clusters and illuminates all 96 local pools accurately without triggering `omittedLights`

#### Scenario: Empty or distant clusters skip unrelated lights during fragment shading

- **WHEN** a fragment resides in a 3D frustum cluster intersected by only 2 of 96 active view lights
- **THEN** the fragment shader iterates over only those 2 light indices rather than looping over all 96 lights

#### Scenario: Low tier or constrained hosts degrade cleanly to prioritized top-N lights

- **WHEN** a view runs on `low` quality or lacks required float/integer texture or compute support for Clustered Forward+
- **THEN** the renderer falls back cleanly to frustum-culled priority selection capped at the tier limit and reports any omitted lights in selection diagnostics

### Requirement: Physically Based Rectangular Area Lights

`Light3D` MUST support `kind: "rectArea"` with positive `width` and `height` fields, rendering physically based rectangular area lighting via Linearly Transformed Cosines (LTC) for diffuse and GGX specular response across WebGL2 and WebGPU.

#### Scenario: Rectangular area light illuminates glossy and matte surfaces accurately

- **WHEN** a scene places a `Light3D` with `kind: "rectArea"`, `width`, and `height` facing a rough floor and a glossy wall
- **THEN** the renderer emits elongated specular highlights scaled by surface roughness and soft cosine-weighted diffuse falloff matching local `-Z` orientation on both WebGL2 and WebGPU

#### Scenario: Invalid rectangular light dimensions fail explicitly

- **WHEN** a `Light3D` of `kind: "rectArea"` specifies non-positive or non-finite `width` or `height`
- **THEN** light synchronization fails explicitly with the entity identifier and invalid field

### Requirement: 3D Light Probe Irradiance Volumes for Dynamic GI

`@takten/graphics3d` MUST provide a `LightProbeVolume3D` component representing an oriented 3D grid of L2 Spherical Harmonics irradiance probes that supplies smooth localized diffuse bounce lighting to dynamic entities across rooms and lighting zones.

#### Scenario: Dynamic character inherits local room bounce lighting without lightmaps

- **WHEN** a skinned character moves from a sunlit exterior into a warm-lit interior covered by a `LightProbeVolume3D`
- **THEN** its diffuse indirect irradiance interpolates smoothly from the local L2 spherical-harmonics probe grid according to world position and surface normal

#### Scenario: Thin walls do not leak exterior brightness across adjacent rooms

- **WHEN** a receiver sits near an interior wall backed by a bright exterior probe cell
- **THEN** normal-biased trilinear sampling attenuates back-facing probe contributions so exterior light does not visibly bleed through the wall
