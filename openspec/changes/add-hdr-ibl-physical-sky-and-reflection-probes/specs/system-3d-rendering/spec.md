## ADDED Requirements

### Requirement: Full-Resolution Sky Background Role

The 3D renderer MUST sample `Sky3D.image` through a dedicated unprefiltered sky texture role preserving source resolution, equirectangular mapping, yaw rotation, and linear intensity without passing the visible background through `PMREMGenerator`.

#### Scenario: Sky3D renders sharp horizon and clouds without PMREM blur

- **WHEN** a camera defines `Sky3D` with an equirectangular image and `Environment3D` with an IBL image
- **THEN** `scene.background` receives the full-resolution equirectangular texture without PMREM downsampling
- **AND** `PMREMGenerator` runs only for `Environment3D` IBL prefiltering, with zero redundant PMREM allocation for `Sky3D`

#### Scenario: Shared Environment3D and Sky3D image reuses decoded source

- **WHEN** `Sky3D.image` and `Environment3D.image` reference the same texture handle
- **THEN** the renderer decodes the source image once, uses the full-resolution texture for `scene.background`, and prefilters it into a PMREM cubemap only for `scene.environment`

### Requirement: Procedural Physical Sky and Aerial Perspective

`Sky3D` MUST support an opt-in physical atmosphere mode that synthesizes sky radiance and distant aerial perspective from atmospheric scattering lookup tables driven by sun direction, ground altitude, Rayleigh/Mie scattering coefficients, ozone absorption, and turbidity.

#### Scenario: Dynamic time-of-day sky updates without pre-authored HDRIs

- **WHEN** a view enables `Sky3D` physical mode and rotates the primary directional light from zenith toward the horizon
- **THEN** the renderer updates compact transmittance, multi-scattering, and horizon-concentrated sky-view LUTs and renders continuous twilight color transitions with solar limb darkening

#### Scenario: Physical sky drives synchronized IBL updates on parameter change

- **WHEN** `Environment3D` binds its IBL source to the active physical sky and sun elevation changes beyond a configured angular threshold
- **THEN** the renderer updates the environment PMREM from the sky-view LUT without stalling per-frame rendering when parameters are unchanged

#### Scenario: Aerial perspective applies atmospheric in-scattering over distant geometry

- **WHEN** physical aerial perspective is enabled on `medium` or `high` quality tiers
- **THEN** distant opaque and transparent surfaces accumulate in-scattering radiance and optical transmittance sampled from the camera-aligned aerial-perspective volume LUT

### Requirement: Localized Reflection Probes with Parallax Correction

`@takten/graphics3d` MUST provide a `ReflectionProbe3D` component that supplies localized specular cubemap reflections and spherical-harmonics (L2) diffuse irradiance within an oriented box or sphere influence volume, supporting optional parallax-corrected box projection and smooth blend margins.

#### Scenario: Indoor mesh reflects local probe instead of outdoor sky

- **WHEN** a reflective metallic entity sits inside a `ReflectionProbe3D` box volume with higher priority than the global `Environment3D`
- **THEN** its specular IBL samples the local probe's parallax-corrected reflection cubemap and L2 diffuse irradiance instead of leaking the outdoor skybox

#### Scenario: Entity traversing a probe boundary blends smoothly

- **WHEN** a receiver moves across a `ReflectionProbe3D` blend margin toward an adjacent probe or exterior volume
- **THEN** the renderer interpolates specular and diffuse IBL weights smoothly by normalized signed distance inside the margin without hard reflection popping

#### Scenario: Probe budget degrades cleanly by quality tier

- **WHEN** a scene places more active `ReflectionProbe3D` volumes than the active quality tier permits per view
- **THEN** the renderer deterministically selects the highest-priority, nearest in-frustum probes within tier budget and falls back to global `Environment3D` beyond that cap
