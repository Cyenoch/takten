## ADDED Requirements

### Requirement: Opt-In Screen-Space Contact Shadows

On `medium` and `high` quality tiers, the 3D renderer MUST support opt-in screen-space contact shadows that perform a bounded short-range raymarch in shared opaque prepass depth along the primary directional light vector, composing conservatively with directional shadow maps. The primary light MUST be selected by descending priority, then game before presentation and ascending entity ID. The renderer MUST preserve the ambient, other direct lights, emissive and unlit contributions.

#### Scenario: Grounded props and feet keep tight contact shadows despite shadow bias

- **WHEN** a camera enables contact shadows with `maxDistance` and `thickness` on a scene lit by a shadow-casting directional light
- **THEN** fine geometry touching opaque surfaces receives crisp local contact shadowing that eliminates shadow-map detachment without darkening distant unrelated geometry

#### Scenario: Contact shadows deactivate cleanly when no directional light or depth buffer is active

- **WHEN** a view lacks an active directional light, runs on `low` tier, or lacks a scene-input slot for a shared prepass
- **THEN** the renderer skips contact-shadow evaluation without allocating any targets for that effect

#### Scenario: One geometry prepass serves multiple readers

- **WHEN** a view requests contact shadows and GTAO, with or without reflections, transparency or MSAA
- **THEN** the renderer uses one single-sample surface with covered opaque depth, view-space normal, roughness, metalness and shadow-caster membership
- **AND** the renderer accounts for every attachment in its physical ledger and view cost, reuses the clean surface for same-frame screenshots and retires it when the view has no remaining reader

### Requirement: Hierarchical-Z Depth Pyramid and Roughness-Aware SSR

The renderer MUST support opt-in `ssr` settings per camera and named destination on `high` quality HDR views. It MUST build a conservative hierarchical Z (Hi-Z) pyramid from the same opaque depth used for contact shadows and GTAO. The bounded reflection pass MUST sample roughness-filtered linear opaque radiance and fade to the existing image-based lighting (IBL).

#### Scenario: Glossy floor reflects nearby opaque geometry and fades cleanly at screen edges

- **WHEN** a view enables Hi-Z SSR over a glossy low-roughness floor beneath colorful meshes
- **THEN** reflected rays intersect on-screen depth via the Hi-Z pyramid, sample roughness-matched mip levels of the opaque color pyramid, and attenuate smoothly toward the existing environment lighting near viewport borders and grazing angles

#### Scenario: High-roughness matte surfaces early-out of SSR tracing

- **WHEN** a pixel's surface roughness exceeds the configured `maxRoughness` threshold
- **THEN** the SSR pass skips ray traversal immediately and retains IBL-only specular lighting

#### Scenario: Transparent objects and empty transparent lists

- **WHEN** an admitted reflective view renders opaque geometry with or without transparent objects
- **THEN** it captures opaque color once, composites reflections before transparency, preserves depth and alpha and leaves sky, unlit and emissive receivers untouched
- **AND** rays leaving the view or failing thickness validation preserve the lit result

#### Scenario: Optional view inputs and ownership

- **WHEN** a view also requests contact shadows, GTAO or transparent scene inputs
- **THEN** all consumers share one input budget slot and at most one surface prepass, including on replay of an admitted display frame
- **AND** physical target accounting includes opaque mips, the depth hierarchy and half-resolution trace at the current pixel extent and releases them on disable, resize, retirement or device loss

#### Scenario: Unselected or unavailable reflections

- **WHEN** SSR is absent, the selector returns false, the tier lacks HDR or high quality, or the camera exceeds its scene-input budget
- **THEN** the view retains its normal lighting with zero SSR passes or targets
- **AND** web releases without an SSR configuration omit its shaders

### Requirement: Single-Frame Deterministic Post-Process Edge Anti-Aliasing

The renderer MUST support an opt-in, presentation-only `aa` policy on spatial views. It MAY be fixed or selected per camera and destination. A selector MUST return the same mode for preparation, display and capture of the same view state. Filters MUST use only the current view's display color after camera effects, before `afterPost` and screen UI.

#### Scenario: A single-sample view smooths edges identically across repeated captures

- **WHEN** a single-sample view selects `"auto"`
- **THEN** the renderer applies three-pass SMAA 1x on `medium` and `high`, and single-pass FXAA 3.11 on `low`
- **AND** repeated renders of the same state on the same device produce bit-identical output without temporal history

#### Scenario: A change in effective MSAA applies to the current frame

- **WHEN** a view selects `"auto"` and uses hardware MSAA
- **THEN** it skips the filter
- **AND** a destination reader that forces single sampling enables the filter immediately for that view and removing the reader restores the direct path on that frame
- **AND** selecting `"fxaa"` or `"smaa"` explicitly applies that filter regardless of sample count

#### Scenario: The web build and renderer omit unused filters

- **WHEN** a game uses only 2D rendering, omits `aa`, or sets it to `"off"`
- **THEN** the web release omits both filter implementations, shader sources and lookup tables, and the renderer allocates no AA programs, targets or tables
- **AND** a fixed FXAA configuration omits the SMAA shaders and lookup tables

#### Scenario: A named camera target is the only spatial output

- **WHEN** a 64 by 64 named camera target selects automatic AA at startup or after device recovery
- **THEN** preparation matches the target's output format and sample count, including a declared target that finishes loading before the first draw
- **AND** the first prepared frame runs the selected filter without synchronous filter pipeline creation

#### Scenario: A loading screen keeps drawing during asynchronous preparation

- **WHEN** the loading screen presents more than 60 frames during camera effect or spatial AA preparation
- **THEN** targets referenced by pending pipelines remain valid through compilation
- **AND** unrelated idle targets expire normally and each preparation releases its targets on completion, interruption or failure
- **AND** late compiler results from cancelled requests or lost devices cannot access released targets

#### Scenario: Independent camera outputs keep UI sharp

- **WHEN** a selector enables AA on a named spatial target or a single viewport
- **THEN** the filter samples only that view and leaves neighboring views, 2D cameras and screen UI sharp
- **AND** device recovery prepares the active filter for the replacement device before the first prepared frame

#### Scenario: View diagnostics include the active filter's intermediate targets

- **WHEN** a 129 by 97 view with no camera effects changes from disabled AA to SMAA 1x
- **THEN** its intermediate byte count increases by 125,130 bytes for display color, edges and weights
- **AND** each active graph attachment counts once per physical slot alongside the spatial attachments, even when post effects reuse a slot
- **AND** shared lookup textures, preparation targets and idle pool storage count only in device totals

#### Scenario: A prepared screen view can acquire a UI backdrop

- **WHEN** a registered UI backdrop becomes visible on a prepared spatial view with antialiasing enabled
- **THEN** the filter writes to the new scene target before the UI samples it
- **AND** the view uses prepared filter pipelines on the first frame with the backdrop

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
