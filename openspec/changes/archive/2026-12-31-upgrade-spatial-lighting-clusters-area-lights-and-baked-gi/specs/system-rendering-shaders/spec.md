## ADDED Requirements

### Requirement: Finite rectangular light integration

WebGL2 and WebGPU SHALL evaluate rectangular diffuse, specular and clearcoat lighting using Linearly Transformed Cosines. The lookup SHALL use the true view angle. At normal incidence the integration basis SHALL remain finite. Each device SHALL account for its selected pair of linearly sampled LTC textures and restore that pair after device replacement.

#### Scenario: Front-facing orthographic receiver

- **WHEN** the surface normal is parallel to the view direction and a rectangular emitter faces the receiver
- **THEN** the highlight retains finite positive intensity and follows the emitter dimensions, including on a clearcoat layer

#### Scenario: Recreate an active lighting device

- **WHEN** a device with active panels is replaced
- **THEN** the first restored view matches the original lighting and resource accounting retains only the current device's pair of textures

#### Scenario: WebGPU devices with different filtering capabilities

- **WHEN** two devices in one page render the same panel and only one enables `float32-filterable`
- **THEN** each device uploads exactly two LTC textures using its own filtering capability and preserves the panel's contribution in either creation order

### Requirement: High-precision cluster lookup at projection boundaries

A clustered fragment shader SHALL use high precision for the viewport and positive view-space depth lookup. Clamp each index to the grid. Orthographic projections SHALL use linear depth bands and perspective projections SHALL use logarithmic bands. Every admitted point or spot that can illuminate a receiver SHALL survive candidate selection.

#### Scenario: Standard and reversed depth

- **WHEN** a perspective view with 256 distributed local lights renders with standard and reversed depth
- **THEN** both depth conventions light the same pools and agree with the direct reference

#### Scenario: View boundary

- **WHEN** a receiver projects to a viewport corner at either clip plane
- **THEN** the selected tile and depth band are finite and in bounds, including the last bit of the last light word

### Requirement: Directional diffuse irradiance at partitions

A lit surface sampling a `LightProbeVolume3D` SHALL evaluate nine signed RGB coefficients with visibility-weighted trilinear interpolation at high precision. Geometric visibility SHALL reject contributions across separating surfaces. Clamp negative irradiance after evaluation and preserve the existing indirect lighting when every sample is blocked. WebGL2 and WebGPU surfaces with an active `lightMap` SHALL exclude the probe contribution.

#### Scenario: Move a skinned receiver between rooms

- **WHEN** a skinned actor crosses an open partition between two parts of one probe volume
- **THEN** its diffuse bounce varies continuously with world position
- **AND** closing the partition blocks contributions from the far side even on a normal-mapped receiver

#### Scenario: Signed L2 lobes

- **WHEN** an L2 term contributes opposite signs in two color channels
- **THEN** the positive channel retains its bounce and negative ringing cannot reduce existing ambient light
