# Camera & Multi-Viewport

## Purpose

`@takten/camera` owns camera views, follow targets, zones, limits and local camera effects. `@takten/render` consumes view rectangles, transforms and layer masks. Input and UI use the same per-view coordinate mapping.

## Requirements

### Requirement: View composition and coordinate mapping

The system SHALL support multiple simultaneous views, fixed and split layout, offscreen camera targets and independent layer masks and define view and input priority for overlaps. Screen and world transforms account for viewport origin, zoom, rotation, display scale, letterboxing and the actually displayed camera pose.

#### Scenario: View composition and coordinate mapping

- **WHEN** a test maps known world points to screen and back through side-by-side views with distinct zoom and layers
- **THEN** Picking at a shared edge follows the declared priority. A minimap target renders without feeding back into its own view.

### Requirement: Per-seat view routing

The system SHALL scope camera ownership and UI routing for each seat. Picking, parallax, visibility, render targets and anchored UI use the relevant view independently.

#### Scenario: View composition and coordinate mapping

- **WHEN** a test maps known world points to screen and back through side-by-side views with distinct zoom and layers
- **THEN** Picking at a shared edge follows the declared priority. A minimap target renders without feeding back into its own view.

### Requirement: Follow, framing and target bounds

The system SHALL apply follow after authoritative movement and support target groups, drag margins, look-ahead, zoom bounds, camera zones and clamps derived from map extents. Fit authored framing across aspect ratios and avoid occluded regions and safe-area exclusions.

#### Scenario: Follow, framing and target bounds

- **WHEN** a test will follow a player through a camera zone and to each edge of a bounded map on wide, portrait and notched displays
- **THEN** Confirm the target remains visible when feasible and no invalid area shows where the view fits within the bounds.

### Requirement: Presentation-only camera effects

The system SHALL keep shake, kick, local follow interpolation and cosmetic zoom outside simulation. Reset interpolation on teleport, restore and view discontinuities. Visibility notifications used for presentation cannot become gameplay authority over host-dependent views.

#### Scenario: Presentation-only camera effects

- **WHEN** a test will apply shake and kick, teleport the target and restore a snapshot
- **THEN** The displayed pose avoids stale interpolation. Multiple viewport layouts and camera effects leave the same simulation hash sequence.

### Requirement: Visual-angle camera shake

The system SHALL support opt-in shake and impulses in visual degrees. It SHALL convert angles using display density and expected viewing distance. Measured density SHALL take precedence over estimates. Games SHALL be able to override viewing distance and device class. Existing world-unit shake and kick calls SHALL remain available.

#### Scenario: Live display calibration

- **GIVEN** a visual-angle camera with active shake on a calibrated display
- **WHEN** the player changes display density or the viewport resizes
- **THEN** the next presentation frame uses the new calibration and limits positional and rotational displacement in visual angle.

#### Scenario: Split-screen motion preferences

- **GIVEN** two visual-angle cameras with differently sized viewports and the same shake limits
- **WHEN** both receive an impulse and the player's shake strength or reduced-motion preference changes
- **THEN** each view uses its own dimensions to limit rotation, applies the current intensity, and shows a steady view when motion is disabled.

#### Scenario: Calibrated shake across graphics settings

- **GIVEN** a camera with a physical DPI calibration on a display whose density stays fixed
- **WHEN** the canvas pixel ratio cap changes
- **THEN** the visual-angle calibration SHALL keep the same logical displacement before pixel snapping.

### Requirement: Viewport shake limits

The system SHALL cap angular translation relative to the viewport short side and bound the estimated viewing distance used for conversion. Roll SHALL be limited by corner displacement. Pixel-snapped translation SHALL remain on its grid within the cap.

#### Scenario: Large displays and small windows

- **GIVEN** a large display with unknown physical DPI
- **WHEN** a visual-degree kick reaches its limit in a window
- **THEN** the displayed offset respects the bounded estimate and the viewport-relative limit.

### Requirement: Local camera motion controls

The system SHALL support raising shake trauma to a minimum and a per-camera trauma cap. Additive requests SHALL remain the default. The system SHALL allow local follow, framing and shake recovery to use either scaled or real time per camera. Scaled time SHALL be the default.

#### Scenario: Frequent shake on a shared view

- **GIVEN** a camera with a trauma cap
- **WHEN** several minimum-trauma requests target that camera
- **THEN** the greatest requested minimum applies subject to the cap, and the requests do not stack.

#### Scenario: Local motion during a simulation hold

- **GIVEN** two cameras with pending local follow and kick motion using different clocks
- **WHEN** the simulation clock is held
- **THEN** the real-time camera advances while the scaled camera remains still.

### Requirement: Authoritative world-space view rect and safe-area projection

`@takten/camera` SHALL provide `viewWorldRect`, `cameraViewRect`, `cameraWorldRect`, and `renderedViewWorldRect` deriving world-space view bounds (`Rect`, `Bounds`, `center`, `zoom`, `rotation`, `corners`, `screenRect`) directly from `cameraView` and `Render.screenToWorld`. They SHALL support screen-pixel and world-unit HUD/safe-area insets (defaulting `safeArea: true`, with `safeArea: false` returning full viewport bounds) and SHALL reject invalid margins or missing components explicitly.

#### Scenario: Zoomed, offset, and rotated camera view rect

- **GIVEN** a `Camera2D` with non-unit zoom, `offsetX`/`offsetY`, `fovMode`/`minVisibleWorldSpan`, and non-zero rotation
- **WHEN** querying `cameraWorldRect(world, camera, size)` and `renderedViewWorldRect(app)`
- **THEN** both return identical world-space corners matching `Render.screenToWorld` at the viewport corners, the exact camera `center`, and the axis-aligned bounding box containing the rotated view.

#### Scenario: HUD and safe-area inset margins across full and split-screen views

- **GIVEN** a single or split-screen camera configured with `LocalCamera.insets`, per-camera `LocalCamera.setInsets`, and optional `worldInsets`
- **WHEN** querying `renderedViewWorldRect(app)` with default `safeArea: true` vs `safeArea: false`
- **THEN** `safeArea: true` returns the world bounds of the inset-trimmed `screenRect` used by camera framing (clipped per viewport), `safeArea: false` returns the full viewport world bounds, and `worldInsets` shrinks each edge inward along camera axes.
