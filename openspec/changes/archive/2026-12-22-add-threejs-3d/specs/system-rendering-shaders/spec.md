# Spec Delta

## ADDED Requirements

### Requirement: Mixed view composition

A renderer with 3D enabled SHALL use one surface and frame schedule for texture views, ordered canvas views and screen layers. A 3D view SHALL depth-test within its own viewport, honor layer masks in both Worlds and supply its color to the existing post-effect sequence exactly once. Depth, scissor, blend, clear and camera effect state SHALL remain local to each destination and view.

#### Scenario: Overlapping views and screen effects

- **WHEN** a full 3D view has a post effect, a later 2D inset overlaps it and a screen label spans both
- **THEN** the inset replaces only its rectangle, the first camera effect applies only to its own picture and the label is drawn once above both before screen-wide effects

#### Scenario: Multiple spatial views

- **WHEN** two 3D views show the same animated model under different layer masks and camera poses, then reverse order
- **THEN** each view culls and shades independently, including geometry moved into view by deformation, and depth from the earlier view never hides the later one

### Requirement: Shared device and color ownership

A mixed frame SHALL use one presentation surface and one graphics device per generation. Each rendering stage SHALL enter with valid state, release its own resources and hand off completed textures on the device. A normal frame SHALL require neither CPU pixel transfers between stages nor a separate presentation loop. Linear lighting, tone mapping, output transfer and alpha association SHALL produce one correctly oriented, premultiplied picture for composition.

#### Scenario: Alternating renderers and device restoration

- **WHEN** a client initializes, alternates spatial and planar draws with texture uploads, scissor, masks and depth, then recreates its graphics resources
- **THEN** each capture agrees with isolated reference regions, including the first frame after restore, with a single presentation and zero graphics API errors

#### Scenario: Color and orientation at both boundaries

- **WHEN** a 2D target with asymmetric corners and translucent midtones is displayed on an unlit 3D plane at neutral exposure, then viewed through a transparent portrait on a 2D sprite
- **THEN** the corners retain their orientation, the midtones match the color-managed reference and edges over black and white show neither dark fringes nor duplicated alpha or output conversion

#### Scenario: Borrowed texture retirement

- **WHEN** a consumer closes, its source is sampled again by another view, and the owning target is finally released
- **THEN** the second view still samples valid pixels and the allocation retires exactly once after its last use

### Requirement: Spatial views as texture producers and consumers

A spatial camera SHALL support the existing named 2D texture destination, pixel size, clear alpha and update cadence. An earlier target SHALL be usable on a later spatial surface or a 2D sprite. Each sampled picture SHALL preserve color encoding and premultiplied coverage. The renderer SHALL prevent same-pass feedback.

#### Scenario: Transparent model portrait

- **WHEN** an animated model is drawn into a transparent target used by a sprite over light and dark backgrounds with updates every fourth frame
- **THEN** the first picture is available that frame, intervening frames hold it, due frames refresh it and edges retain correct coverage without double conversion

#### Scenario: Sampling an ordered target

- **WHEN** a 3D billboard samples an earlier 2D target and another drawable reads its own active destination
- **THEN** the billboard shows the earlier picture, the self-reading drawable is excluded only from that write and later eligible views still show it

#### Scenario: Target invalidation

- **WHEN** a frozen target is resized, reassigned to another World or camera, or restored on a new device
- **THEN** it refreshes once using the new identity, size and authored clear alpha before resuming its hold

#### Scenario: Ambiguous or cyclic producers

- **WHEN** a spatial target has competing writers or a dependency requests a later target or forms a cycle across views
- **THEN** the renderer reports the affected cameras and dependency path before drawing any of those targets

### Requirement: Spatial preparation, batching and recovery

Preparation SHALL account for requested 3D variants and report failures with the backend and affected asset or pass. Compatible instances SHALL batch without changing visible results across culling and submission strategies. Device loss SHALL invalidate affected resources and pending reads, then restore the latest complete scene through the selected recovery policy.

#### Scenario: Submission and update order

- **WHEN** two views and a post effect alternate geometry and texture updates between repeated draws on the same device
- **THEN** captures match the per-view reference within declared tolerances with no dropped, duplicated or stale instances or graphics validation errors

#### Scenario: Shader preparation failure

- **WHEN** a requested spatial material or post stage fails to compile during preparation
- **THEN** startup or reload reports the backend, asset or pass and actionable shader error, and a replacement never displaces a valid frame with a partial scene

#### Scenario: Loss while a model changes

- **WHEN** a device is lost with a model replacement and selection read in flight
- **THEN** the old read is invalidated, only the newest complete source reaches the recovered frame, targets and UI redraw correctly and the simulation step and hash are preserved
