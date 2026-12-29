## ADDED Requirements

### Requirement: Spatial camera color and coverage

Spatial cameras SHALL process completed premultiplied linear scene color through admitted depth of field and Bloom, one combined exposure and one tone curve. Display effects SHALL respect authored order after this stage. Color adjustment, lookup tables and vignette SHALL preserve coverage and use one final sRGB output transfer before compositing. A camera with two active non-neutral tone curves SHALL fail with the camera and fields identified.

#### Scenario: Change exposure without changing the light source

- **WHEN** an HDR camera views patches of linear intensity 4 and 0.85 with a hard Bloom threshold of 1 and exposure changes
- **THEN** only the brighter patch seeds the glow in each frame and exposure affects the scene and glow together
- **AND** an LDR view reports a skipped HDR-only threshold and can draw Bloom with a reachable threshold

#### Scenario: Color table, vignette and transparency

- **WHEN** two cameras reverse the order of a color adjustment and a tinted vignette, using identity and non-identity horizontal strip LUTs at zero, partial and full intensity
- **THEN** red and green endpoints sample slice texel centers, adjacent blue slices interpolate and changing order changes the expected edge colors
- **AND** transparent black stays zero, coverage 0.25 and 1 composites correctly on black and white, and the UI stays independent of both effects
- **AND** an unavailable table is reported, an invalid layout identifies the camera and texture, and the first frame after loading uses the table

#### Scenario: One curve on a camera

- **WHEN** a spatial camera enables both environment ACES and a second color-adjustment tone curve
- **THEN** the camera reports the conflict and selecting either curve alone succeeds

### Requirement: Shared single-frame spatial quality decisions

WebGL2, WebGPU and native SHALL resolve the requested spatial anti-aliasing policy against the current view's effective geometric samples and quality tier. A refreshed view SHALL report actual samples, HDR, requested and active filtering and admitted or skipped effects with their reasons. A filter SHALL operate on the view's display color before screen UI, independently of previous camera poses.

#### Scenario: Single-sample motion and a cut

- **WHEN** a high-contrast diagonal moves across subpixel positions in single-sample auto mode, the camera cuts and an earlier sample is rendered again
- **THEN** low uses FXAA and medium and high use SMAA 1x, opaque and transparent edges receive fractional coverage and the repeated sample matches its original capture on that device
- **AND** the old silhouette leaves no trail after the cut

#### Scenario: Actual samples and explicit override

- **WHEN** a destination reader changes the effective geometry sample count from four to one and back on a medium-tier auto view
- **THEN** the view reports hardware MSAA, then SMAA, then hardware MSAA on the corresponding frames
- **AND** an explicit FXAA or SMAA request runs its filter regardless of geometric sample count and an off policy allocates no display filter

#### Scenario: Device-specific quality choice

- **WHEN** a player selects an explicit quality tier, then returns to automatic selection
- **THEN** the render contract exposes both the requested mode and the effective tier for the current device
- **AND** changing this presentation preference preserves simulation state and the current game save

#### Scenario: Resource pressure

- **WHEN** multisampled views compete for an additional depth pass and the final view exceeds its scene-input budget
- **THEN** the last view reports the skipped depth operation, retains its color effects and never samples another view's depth
- **AND** removing a reader makes the newly admitted effect visible on its next refresh
