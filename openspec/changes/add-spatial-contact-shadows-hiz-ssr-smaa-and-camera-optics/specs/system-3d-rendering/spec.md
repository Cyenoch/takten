## ADDED Requirements

### Requirement: Opt-In Screen-Space Contact Shadows

On `medium` and `high` quality tiers, the 3D renderer MUST support opt-in screen-space contact shadows that perform a bounded short-range raymarch in the single-pass opaque depth buffer along the primary directional light vector, composing conservatively with directional shadow maps.

#### Scenario: Grounded props and feet keep tight contact shadows despite shadow bias

- **WHEN** a camera enables contact shadows with `maxDistance` and `thickness` on a scene lit by a shadow-casting directional light
- **THEN** fine geometry touching opaque surfaces receives crisp local contact shadowing that eliminates shadow-map detachment without darkening distant unrelated geometry

#### Scenario: Contact shadows deactivate cleanly when no directional light or depth buffer is active

- **WHEN** a view lacks an active directional light, runs on `low` tier, or skips opaque depth capture due to scene-pass budgets
- **THEN** the renderer skips contact-shadow evaluation cleanly with zero extra targets or shader errors

### Requirement: Hierarchical-Z Depth Pyramid and Roughness-Aware SSR

On `high` quality tier (and opt-in per camera), the 3D renderer MUST build a conservative Hierarchical-Z (Hi-Z) depth mip pyramid from the single-pass opaque depth buffer and execute bounded Hi-Z Screen-Space Reflections sampling the roughness-mipmapped opaque color pyramid with smooth fallback to local probes or global IBL.

#### Scenario: Glossy floor reflects nearby opaque geometry and fades cleanly at screen edges

- **WHEN** a view enables Hi-Z SSR over a glossy low-roughness floor beneath colorful meshes
- **THEN** reflected rays intersect on-screen depth via the Hi-Z pyramid, sample roughness-matched mip levels of the opaque color pyramid, and attenuate smoothly toward local `ReflectionProbe3D` or global IBL near viewport borders and grazing angles

#### Scenario: High-roughness matte surfaces early-out of SSR tracing

- **WHEN** a pixel's surface roughness exceeds the configured `maxRoughness` threshold
- **THEN** the SSR pass skips ray traversal immediately and retains IBL-only specular lighting

### Requirement: Single-Frame Deterministic Post-Process Edge Anti-Aliasing

When hardware MSAA is disabled or unavailable on a 3D view, the renderer MUST support single-frame deterministic edge anti-aliasing — SMAA 1x on `medium`/`high` tiers and FXAA 3.11 on `low` tier — without temporal history buffers or cross-frame ghosting.

#### Scenario: Non-MSAA view antialiases geometric silhouettes identically across repeated captures

- **WHEN** a 3D view renders with `samples === 0` and post-process AA enabled (`"auto"` or `"smaa"` / `"fxaa"`)
- **THEN** diagonal high-contrast silhouettes are smoothed via 3-pass SMAA 1x (`medium`/`high`) or FXAA 3.11 (`low`) with bit-identical output across repeated deterministic renders of the same state

#### Scenario: Hardware MSAA views avoid redundant morphological AA by default

- **WHEN** a view sets post-process AA to `"auto"` and hardware MSAA is already active (`samples > 0`)
- **THEN** the renderer skips SMAA/FXAA passes automatically unless explicitly forced

### Requirement: Physical Camera Optics in the Linear HDR Post Pipeline

The linear spatial post-processing chain MUST support opt-in presentation-only camera optics: log-luminance auto-exposure with bright/dark adaptation rates, depth-guided Bokeh Depth-of-Field with near/far separation, and 3D LUT color grading (`.cube` / `Data3DTexture`).

#### Scenario: Auto-exposure adapts smoothly across bright-to-dark luminance transitions

- **WHEN** a camera enables auto-exposure with `minEv`, `maxEv`, `speedUp`, and `speedDown` and moves from a bright exterior (`> 4.0` linear luminance) into a dim interior (`< 0.2`)
- **THEN** the log-luminance average drives view exposure smoothly within `[minEv, maxEv]` before tone mapping without altering simulation state

#### Scenario: Depth-guided Bokeh DoF blurs foreground and background without sharp-edge bleed

- **WHEN** a camera enables Bokeh Depth-of-Field with `focusDistance`, `aperture`, and `maxBlurRadius`
- **THEN** out-of-focus background objects blur proportionally to Circle of Confusion without leaking across in-focus foreground silhouettes, while out-of-focus foreground spreads softly over sharper backgrounds

#### Scenario: 3D LUT color grading applies trilinear color transforms deterministically

- **WHEN** a view attaches a validated 3D color-grading LUT asset (`16^3` to `32^3`) with intensity in `[0, 1]`
- **THEN** both WebGL2 (`sampler3D`) and WebGPU (`Lut3DNode`) apply identical half-texel-aligned trilinear LUT lookup after tone mapping
