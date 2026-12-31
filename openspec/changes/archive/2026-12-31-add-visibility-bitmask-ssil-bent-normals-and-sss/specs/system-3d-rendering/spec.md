## ADDED Requirements

### Requirement: Multi-Bounce GTAO and Bent-Normal IBL Occlusion

The GTAO pass MUST support albedo-modulated multi-bounce occlusion recovery and output a normalized view-space Bent Normal alongside scalar AO so diffuse and specular IBL lookups bend toward unoccluded directions instead of leaking sky reflections into crevices.

#### Scenario: Bright white corner avoids muddy gray over-darkening

- **WHEN** a high-albedo white interior corner renders with multi-bounce GTAO enabled
- **THEN** multi-bounce recovery lifts crevice luminance smoothly proportionally to surface albedo while keeping dark materials deeply shaded

#### Scenario: Occluded corner eliminates sky specular leak via bent normal

- **WHEN** a glossy object sits beneath an opaque overhang illuminated by bright sky IBL
- **THEN** the bent normal redirects specular and diffuse IBL sampling away from the overhang and attenuates blocked specular cones cleanly

### Requirement: Visibility-Bitmask Screen-Space Indirect Lighting (SSIL)

On `high` quality tier (opt-in per camera), the renderer MUST evaluate single-frame Screen-Space Indirect Lighting using hemisphere-slice visibility bitmasks with finite occluder thickness, gathering colored diffuse bounce radiance from the opaque color pyramid and filtering it with a depth-normal cross-bilateral pass.

#### Scenario: Brightly lit colored wall bounces colored indirect light onto adjacent white floor

- **WHEN** a sunlit saturated red wall stands perpendicular to a white floor in a view with SSIL enabled
- **THEN** pixels on the white floor near the wall receive soft red indirect diffuse radiance proportional to wall luminance and visibility without temporal ghosting

#### Scenario: Thin pillar or railing allows background bounce light to pass behind it

- **WHEN** a thin occluder sits in front of a bright surface along an SSIL slice
- **THEN** finite-thickness sector bitmasks mark only the thin solid angular span occluded instead of blocking the entire horizon behind it

### Requirement: Thin-Surface Translucency and Separable Screen-Space SSS

`Surface3D` MUST support opt-in subsurface scattering profiles (`"thin"` backlit translucency across all tiers and `"separable"` screen-space diffuse scattering on `high` tier) using `subsurfaceColor`, `subsurfaceRadius`, and optional `thicknessMap`, keeping specular highlights crisp and unblurred.

#### Scenario: Backlit foliage leaf transmits warm directional sunlight

- **WHEN** a double-sided leaf with `subsurfaceMode: "thin"` faces away from a directional light toward the camera
- **THEN** the leaf transmits attenuated directional radiance modulated by `subsurfaceColor` and `thicknessMap` on both WebGL2 and WebGPU

#### Scenario: Separable SSS softens skin terminator without blurring specular highlights

- **WHEN** a character face with `subsurfaceMode: "separable"` renders on `high` tier
- **THEN** horizontal and vertical depth-aware scattering blurs diffuse irradiance across the shadow terminator while specular highlights remain razor-sharp and background silhouettes do not bleed onto the face
