## ADDED Requirements

### Requirement: MSAA Preservation Across Destination-Reading Blends

The 3D renderer MUST preserve multisampling on `picture.linear` when `Multiply` or `Subtract` blend readers are visible, resolving the multisampled linear target into a single-sample destination snapshot at reader barriers instead of disabling MSAA globally.

#### Scenario: Opaque geometry edges stay antialiased when a Multiply mesh enters the view

- **WHEN** a camera has MSAA enabled (`samples > 0`) and a transparent mesh using `BlendMode.Multiply` or `BlendMode.Subtract` enters the frustum
- **THEN** `picture.linear` retains its configured MSAA sample count without reallocating to `samples = 0`
- **AND** the destination reader receives a resolved single-sample snapshot matching prior opaque and preceding transparent draws

#### Scenario: Destination snapshot updates cleanly across multiple barrier readers

- **WHEN** two overlapping `Multiply` or `Subtract` meshes draw in sorted order on a multisampled view
- **THEN** each reader observes the resolved result including the earlier reader without framebuffer feedback errors on WebGL2 or WebGPU

### Requirement: Roughness-Mipmapped Opaque Scene Pyramid for Transmission

When any visible `MeshPhysicalMaterial` with `transmission > 0` or refracting `@spatial` shader samples the opaque background, the renderer MUST generate a roughness-filtered mip pyramid from the single-pass opaque capture without re-rendering opaque geometry.

#### Scenario: Frosted transmissive glass blurs background proportionally to roughness

- **WHEN** a physical material defines `transmission > 0`, `ior`, `thickness`, `attenuationColor`, and non-zero `roughness`
- **THEN** the renderer samples the mip level of the opaque scene pyramid matching surface roughness and applies Beer-Lambert volume attenuation across WebGL2 and WebGPU

#### Scenario: Opaque pyramid avoids redundant scene draws and frees memory when unused

- **WHEN** no visible material or shader requests roughness-filtered transmission or blurred opaque background
- **THEN** the renderer skips mip-pyramid generation and releases pyramid targets once idle, recording exact target bytes in `PhysicalResourceLedger`

### Requirement: Opt-In Weighted Blended Order-Independent Transparency

The 3D renderer MUST support opt-in Weighted Blended Order-Independent Transparency (WBOIT) on views and standard normal-blended transparent materials so overlapping translucent surfaces composite without camera-orbit popping or interpenetration sorting seams.

#### Scenario: Overlapping translucent shells render without orbit popping under WBOIT

- **WHEN** a view enables WBOIT and renders intersecting or nested `NormalBlending` translucent meshes
- **THEN** qualifying transparent draws render into dual accumulation and revealage MRT targets and resolve smoothly over the opaque color buffer regardless of draw order

#### Scenario: Non-qualifying blend modes and transmissive materials bypass WBOIT cleanly

- **WHEN** a WBOIT-enabled view also contains transmissive materials or `Multiply`/`Subtract` destination readers
- **THEN** only qualifying `NormalBlending` transparent materials enter the WBOIT pass, while transmissive and destination-reading materials execute in their ordered barrier pass without corruption

#### Scenario: Low tier or hosts without float MRT fall back deterministically

- **WHEN** a host lacks `halfFloatTargets` or multiple render target support required by WBOIT
- **THEN** the renderer falls back cleanly to sorted transparent rendering and reports the fallback in view diagnostics
