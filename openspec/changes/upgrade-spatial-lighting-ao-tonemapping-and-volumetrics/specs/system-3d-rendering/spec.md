# Spec Delta

## ADDED Requirements

### Requirement: Physically based spatial tone mapping options

`Environment3D.toneMapping` SHALL support `"linear"`, `"neutral"` (Khronos PBR Neutral), `"agx"` and `"aces"` across both WebGL2 and WebGPU. `"neutral"` SHALL preserve low-to-mid luminance hues without hard-clipping bright highlights, `"agx"` SHALL smoothly compress high-energy lights without hue inversion, and `"linear"` SHALL provide unmapped linear transfer for reference scenes.

#### Scenario: High-intensity emissive and sunlight across tone mappers

- **WHEN** a lit scene with saturated diffuse swatches and a bright emissive sphere (`radiance > 8.0`) renders under `"linear"`, `"neutral"`, `"agx"` and `"aces"` on WebGL2 and WebGPU
- **THEN** `"neutral"` matches authored sRGB swatch colors while compressing the bright sphere smoothly, `"agx"` desaturates extreme highlights cleanly without clipping or neon hue shift, and WebGL2 and WebGPU agree within tolerance for every mode

### Requirement: Specular ambient occlusion and half-resolution GTAO

Lit 3D materials with an `aoMap` or active screen-space AO SHALL apply roughness- and view-angle-dependent Specular AO to indirect specular reflections so occluded crevices do not exhibit bright floating reflections. `Environment3D` SHALL support opt-in half-resolution Ground-Truth Ambient Occlusion (GTAO) with depth-aware cross-bilateral upsampling budgeted by quality tier, affecting indirect lighting without darkening direct sunlight.

#### Scenario: Crevice grounding and indirect specular suppression

- **WHEN** a glossy metallic-roughness prop with an `aoMap` rests inside a shadowed architectural corner with GTAO enabled at medium and high quality
- **THEN** contact creases darken smoothly in indirect diffuse and specular lighting without halo bleeding across foreground depth discontinuities, direct sunlit areas keep full direct radiance, and low quality disables GTAO with zero extra passes

### Requirement: Physically based jittered volumetric raymarching

Volumetric fields SHALL integrate participating media using deterministic screen-space IGN ray-start jittering, energy-conserving analytical step integration (`(S - S * T) / sigma_t`) and configurable Henyey-Greenstein directional phase scattering (`g`). Static or CPU-supplied 3D volume textures SHALL also support a WebGL2 `sampler3D` raymarch presentation path.

#### Scenario: Low-sample backlit smoke plume on WebGL2 and WebGPU

- **WHEN** a bounded smoke and fire volume with 16 raymarch steps and positive forward-scattering asymmetry (`g = 0.6`) is viewed backlit by a directional light
- **THEN** slice banding is suppressed compared to unjittered stepping, optical density remains energy-conserving across step-count changes, backlit edges show forward-scattering brightening, and WebGL2 `sampler3D` renders matching transmittance within tolerance
