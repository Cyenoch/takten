# Spec Delta

## ADDED Requirements

### Requirement: Physically based spatial tone mapping options

`Environment3D.toneMapping` SHALL support `"linear"`, `"neutral"` (Khronos PBR Neutral), `"agx"` and `"aces"` across both WebGL2 and WebGPU. `"neutral"` SHALL preserve low-to-mid luminance hues without hard-clipping bright highlights, `"agx"` SHALL smoothly compress high-energy lights without hue inversion, and `"linear"` SHALL provide unmapped linear transfer for reference scenes.

#### Scenario: High-intensity emissive and sunlight across tone mappers

- **WHEN** a lit scene with saturated diffuse swatches and a bright emissive sphere (`radiance > 8.0`) renders under `"linear"`, `"neutral"`, `"agx"` and `"aces"` on WebGL2 and WebGPU
- **THEN** `"neutral"` matches authored sRGB swatch colors while compressing the bright sphere smoothly, `"agx"` desaturates extreme highlights cleanly without clipping or neon hue shift, and WebGL2 and WebGPU agree within tolerance for every mode

#### Scenario: Migrate the previous neutral setting

- **WHEN** a version 1 document loads a complete environment with an omitted or explicit `"neutral"` curve, or an override explicitly sets `"neutral"`
- **THEN** the migrated setting is `"linear"`, old `"aces"` values survive, and sparse overrides without a curve continue to inherit it
- **AND** a new environment defaults to Khronos PBR Neutral, while a camera without an environment uses linear output

### Requirement: Specular ambient occlusion and half-resolution GTAO

Lit materials SHALL apply roughness- and view-dependent specular occlusion to indirect reflections. At medium and high quality, `Environment3D` SHALL support half-resolution Ground-Truth Ambient Occlusion (GTAO) with depth-aware cross-bilateral upsampling. The renderer SHALL combine ambient visibility from the material and view once before evaluating indirect lighting. Direct illumination SHALL retain its full intensity.

#### Scenario: Set the radius and strength of ambient shadows

- **WHEN** a view opts into GTAO by setting `aoStrength` above its default of zero
- **THEN** the strength scales occlusion over [0, 1] and the world-space radius `aoRadius` defaults to 0.75 metres

#### Scenario: A view uses ambient occlusion without a sun

- **WHEN** a medium or high quality view enables GTAO with ambient lighting and no active shadow-casting directional light
- **THEN** the renderer applies ambient visibility at opaque contacts with a shared depth prepass and two half-resolution targets rounded up on odd dimensions, preserving eight-bit normalized visibility in each target alongside the bent normal when present
- **AND** switching the feature off releases its attachments and preserves any remaining reader of the shared prepass

#### Scenario: Crevice grounding and indirect specular suppression

- **WHEN** a glossy metallic-roughness prop with an `aoMap` rests inside a shadowed architectural corner with GTAO enabled at medium and high quality
- **THEN** contact creases darken smoothly in indirect diffuse and specular lighting without halo bleeding across foreground depth discontinuities, direct sunlit areas keep full direct radiance, and low quality disables GTAO with zero extra passes

### Requirement: Physically based jittered volumetric raymarching

Volumetric fields SHALL integrate participating media using deterministic screen-space IGN ray-start jittering, energy-conserving analytical step integration (`(S - S * T) / sigma_t`) and configurable Henyey-Greenstein directional phase scattering (`g`). Static or CPU-supplied 3D volume textures SHALL also support a WebGL2 `sampler3D` raymarch presentation path.

#### Scenario: Low-sample backlit smoke plume on WebGL2 and WebGPU

- **WHEN** a bounded smoke and fire volume with 16 raymarch steps and positive forward-scattering asymmetry (`g = 0.6`) is viewed backlit by a directional light
- **THEN** slice banding is suppressed compared to unjittered stepping, optical density remains energy-conserving across step-count changes, backlit edges show forward-scattering brightening, and WebGL2 `sampler3D` renders matching transmittance within tolerance

#### Scenario: Restore a supplied volume after device replacement

- **WHEN** an application supplies or updates a linear RGBA8 grid through `bindVolumeTexture`, then replaces the device or switches from WebGPU to WebGL2
- **THEN** the same handle retains the last complete grid, reads heat from green and density from blue, and draws through the camera's current opaque depth
- **AND** a malformed update preserves the committed grid, and releasing the handle retires its texture and any unshared capture on the next frame
