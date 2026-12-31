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

### Requirement: Dimension-aware camera selection

The public view list SHALL distinguish 2D and 3D views, with the first canvas view primary. Both kinds SHALL participate in the same active, local camera, seat, layer, viewport, World and target selection rules. Canvas order SHALL use camera order then entity slot. The default view SHALL remain 2D when no canvas camera qualifies.

#### Scenario: Mixed Worlds and destinations

- **WHEN** a presentation 3D camera becomes active alongside a game 2D camera and each World also has a texture camera
- **THEN** only presentation cameras supply canvas views, both targets draw and removing the presentation canvas camera restores the game view

#### Scenario: Edges and overlap

- **WHEN** a pointer on a shared boundary or in an overlap reaches world input after UI routing
- **THEN** the last eligible canvas view for its seat containing the point wins, with left and top inclusive and right and bottom exclusive, and texture cameras receive no implicit canvas input

### Requirement: Spatial projection and unprojection

A 3D view SHALL support perspective with vertical field of view in radians and orthographic projection with full vertical world span. Projection and bounded screen rays SHALL use the displayed camera pose, viewport, aspect and clip planes in a right-handed Y-up space looking down local negative Z. Screen coordinates SHALL use logical pixels with Y increasing downward.

#### Scenario: Offset split and resolution change

- **WHEN** a visible point is projected through a split viewport and the result is converted back to a ray before and after a pixel ratio change
- **THEN** the point lies on each ray within the clip interval, changing only raster resolution preserves the logical location, and the camera axis projects to the viewport center

#### Scenario: Different camera models

- **WHEN** two distinct screen points are unprojected
- **THEN** perspective rays diverge from the eye and orthographic rays have distinct origins and parallel directions

#### Scenario: Clipped or invalid inputs

- **WHEN** a point lies outside the frustum, a pointer misses the viewport or an author supplies invalid projection parameters
- **THEN** projection distinguishes clipped points, out-of-view input yields no ray and invalid cameras fail with the entity, field and expected range

#### Scenario: Camera under a scaled parent

- **WHEN** a camera inherits a non-rigid world basis through its parent chain
- **THEN** view construction reports the camera and invalid basis before presenting inconsistent projection and input coordinates

### Requirement: Explicit dimensional conversions

Affine coordinate, parallax and world-rectangle operations SHALL take 2D views. An implicit affine conversion on a 3D primary view SHALL identify the dimension mismatch and direct the caller to screen rays or spatial projection. A caller SHALL be able to select a different explicit 2D view.

#### Scenario: A mixed application switches its main camera

- **WHEN** a 3D view becomes primary while a 2D inset remains visible
- **THEN** implicit screen-to-world fails with the camera identity, an explicit inset conversion still round-trips and type checking rejects an unrefined view passed to the affine helper

### Requirement: Follow and orbit a spatial subject

An active 3D camera SHALL support a local follow offset or a clamped yaw, pitch and distance around an explicit subject. The rig SHALL sample the displayed subject pose once per frame, honor its motion clock, seat and destination, and keep controls and smoothing outside the simulation. An absent subject SHALL fall back to the camera's authored pose and release transient tracking.

#### Scenario: Two players and a portrait

- **WHEN** two seats follow different actors and one player orbits beyond the pitch and zoom limits while a texture camera shares the subject
- **THEN** only the addressed view changes, its values stay within the limits, its projection uses its own aspect and the portrait accepts no implicit canvas gesture

#### Scenario: Frozen and real-time rigs

- **WHEN** the game holds its scaled clock during orbit recovery and repeatedly draws both clock modes
- **THEN** the scaled rig holds its time-dependent motion, the real-time rig advances by elapsed frame time and neither advances physics

#### Scenario: Reused subject slot

- **WHEN** a tracked actor is destroyed and another World or a newly created actor has the same slot
- **THEN** the view returns to its authored pose until explicitly rebound and the replacement inherits no tracking history

### Requirement: Protect the eye and near plane

An opted-in rig SHALL restrict the final candidate shot against committed solids using its actual projection, viewport and collision filters. It SHALL ignore sensors and explicitly excluded bodies, shorten immediately and restore requested distance smoothly while clear. Inspection SHALL distinguish disabled protection, an unavailable first commit, a constrained shot and a blocked origin.

#### Scenario: Corner clips while the center ray misses

- **WHEN** a thin wall intersects only the near-plane edge during a blend or orbit and the viewport changes aspect
- **THEN** the protected view stops before penetration at the configured margin on that frame and rechecks the new frustum before expanding

#### Scenario: Ignore a trigger and a player

- **WHEN** a sensor and an excluded character are nearer than a solid door, and the door subsequently opens and closes
- **THEN** the door alone limits travel, recovery proceeds toward the requested radius and the returning door takes priority over recovery

#### Scenario: No unobstructed starting point

- **WHEN** a view is requested before physics commits, then the pivot starts inside a solid with no usable normal
- **THEN** the first frame identifies the uncommitted scene and the next reports a blocked origin with a finite fallback pose, without inventing a surface normal or stepping the solver

### Requirement: Retarget a spatial shot

A local transition between compatible 3D shots SHALL start at the last displayed pose and lens, interpolate orientation along the shortest arc and reach the live destination. A replacement transition SHALL begin at the currently displayed result. Changing projection kind, dimension or view ownership SHALL cut and clear incompatible history.

#### Scenario: Interrupt halfway

- **WHEN** a moving perspective shot changes destination halfway through a blend and the new target has the opposite quaternion sign for the same rotation
- **THEN** the first sample starts from the displayed shot, no full turn occurs, and the final lens, pose and projected point agree with the live destination subject to collision limits

#### Scenario: Different projection

- **WHEN** the selected perspective shot switches to an orthographic one or to a 2D view
- **THEN** the new projection and input mapping take effect together on the next display with no intermediate invalid lens

### Requirement: Timed transitions and explicit view lookup

A 2D or 3D transition SHALL accept an explicit scaled or real clock. Existing 2D calls without a clock SHALL keep real-time blending. Callers SHALL be able to select a published view by World, camera and destination, and request a separate provisional 2D projection from a supplied pose and layout before display. Reading either SHALL advance no motion.

#### Scenario: Hold half a transition

- **WHEN** two runs blend 2D cameras for one second, hold simulation time for half a second and interrupt the transition
- **THEN** the scaled transition holds, the real transition reaches its midpoint and each interruption continues from its own resolved framing before additive shake

#### Scenario: First-frame split layout

- **WHEN** a rotated 2D camera in a split viewport has the same entity identifier as a camera in another World and a HUD needs a position before first draw
- **THEN** lookup for the unpublished owner yields no displayed view, the explicit provisional pose projects through the supplied viewport and insets, and the first identical drawn pose gives the same viewport-local pixel

### Requirement: Published spatial camera impulses

A spatial camera SHALL accept local shake, kick, impact and a targeted 3D impulse with a scaled or real clock. Limits SHALL use visual angle, viewport size and corner displacement. Protection SHALL constrain the displaced eye and near plane before publication. World, seat and destination SHALL isolate motion. Disabling motion or restoring a timeline SHALL clear residual impulses.

#### Scenario: Same numeric camera in two Worlds

- **WHEN** an impulse targets one seat near a wall while a camera with the same numeric identity exists in the other World and a texture view is active
- **THEN** only the addressed view moves within its calibrated limits, its near corners remain protected and a canvas broadcast excludes the texture

#### Scenario: Hold and reduce motion

- **WHEN** scaled and real impulses run during a hold and the player enables reduced motion during recovery
- **THEN** only real time advances during the hold, all residual motion clears on that frame and re-entry or restore adds no old trauma

### Requirement: Spatial projection classification and visibility edges

Projection SHALL distinguish inside, outside, behind, near, far and invalid points using the final displayed view. Spatial notifiers SHALL report geometric frustum intersection under the layer mask per subject and view. Aggregate visibility SHALL include eligible canvas views only. Destruction SHALL emit one exit for each visible binding and restore SHALL silently rebuild the baseline.

#### Scenario: Near-plane box and split views

- **WHEN** a scaled box straddles a near plane, contains the eye, leaves two canvas frusta in turn and remains in an explicitly observed target view
- **THEN** entry and exit track actual intersections, the aggregate clears after the last canvas exit and the target keeps its own state independent of occlusion

#### Scenario: Replace an observed subject

- **WHEN** a visible subject is destroyed, its slot is reused, the camera turns and the run restores
- **THEN** listeners receive one exit for the old identity, independent edges for the new subject and no synthetic edges on restore or callbacks after unsubscribe

#### Scenario: Distinguish lateral clipping

- **WHEN** points move from inside past a side, behind the eye, across near and far limits or become nonfinite
- **THEN** only inside and outside results carry usable logical coordinates and depth, and the existing clipped projection reports visible only for inside

### Requirement: Pixel-aligned picking across 2D views

Camera presentation, overlay projection and input inversion SHALL agree on the displayed viewport, scale, bars and safe-area offsets for each view including pixel snapping.

#### Scenario: Move along a room boundary

- **WHEN** a pixel camera follows a character at fractional speed through a boundary while a second view resizes at a different device scale
- **THEN** a displayed marker picks the same entity within one output pixel, bars reject world picks and a stationary target has no alternating one-pixel drift

### Requirement: Headless viewport ownership

With a supplied viewport-capable platform, headless rendering SHALL initialize from the logical dimensions and requested pixel ratio, observe resizes for the app lifetime and apply the default display density cap of 2. An explicit size SHALL take priority over host changes. A renderer with neither source SHALL start at 1280 × 720 with pixel ratio 1.

#### Scenario: Resize before the first simulation step

- **WHEN** a 400 × 800 host at 3× changes to 512 × 1024 at 1.5× before a half-step frame
- **THEN** the initial effective ratio is 2, the resized surface uses 1.5, and the frame projects the default camera center to (256, 512) while the simulation remains at step zero

#### Scenario: Hide and restore a canvas

- **WHEN** a displayed surface shrinks to zero, is presented, then receives a new visible size
- **THEN** the previous displayed view remains available until the next visible frame publishes the resized mapping

#### Scenario: Isolate fixed and disposed surfaces

- **WHEN** a platform shared by a fixed-size app and two following apps resizes after one following app closes
- **THEN** only the active following app adopts the resize and the fixed app retains its chosen density and size

### Requirement: Coherent spatial range at publication

Presentation code SHALL be able to change a spatial view's finite far plane and coordinate its fog interval and shadow reach with the same lens sample. Clipping, geometry selection, projection, bounded rays, depth reconstruction and displayed picks SHALL agree on the published range for that World, camera, seat and destination. Camera movement and range policy SHALL remain project choices.

#### Scenario: Interrupt a range transition

- **WHEN** a perspective camera blends between two far ranges, reverses midway and a second camera looks in the opposite direction
- **THEN** the new blend begins at the last displayed lens, each camera clips at its own sampled forward depth and fog and shadow reach use that same sample
- **AND** an off-axis ray ends on the displayed far plane, a point just beyond is clipped and a recorded ray replays without consulting the current camera

#### Scenario: Resize a held orthographic target

- **WHEN** the requested range and world resolution change while a named orthographic target holds a picture and a canvas view refreshes
- **THEN** the held target retains its projection, depth and picks until its next successful refresh, the canvas uses its own current values and resolution alone changes no logical ray
- **AND** a destination resize forces a coherent fresh sample and a failed refresh publishes no new range against old pixels

#### Scenario: Reject invalid view ranges

- **WHEN** a caller supplies a nonfinite far value, a far plane at or before near, a reversed fog interval or a negative shadow reach
- **THEN** the operation identifies the addressed camera and field and preserves the last valid range, picture and input mapping
