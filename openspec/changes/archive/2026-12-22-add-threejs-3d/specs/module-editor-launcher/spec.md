# Spec Delta

## ADDED Requirements

### Requirement: Spatial viewport navigation

The editor SHALL allow orbit, pan, dolly, framing selection, perspective and orthographic inspection, and preview through a selected game camera. Navigation SHALL be local to the editor and respect viewport focus, clipping, display scale and overlays. Switching between planar and spatial editing SHALL preserve each working view.

#### Scenario: Inspect without changing a game camera

- **WHEN** an author frames a nested model, orbits around it, previews a game camera and returns to editing
- **THEN** the editing pose returns, the preview matches the game view and neither authored camera data nor the project revision changes

#### Scenario: Drop and place a model

- **WHEN** a user drops a model into a spatial viewport with a placement plane
- **THEN** the preset is placed at the pointer ray's forward intersection, one undo removes the placement and a missing intersection creates no entity

### Requirement: Spatial selection and manipulation

The editor SHALL resolve the visible surface to its authorable entity or prefab part. Hidden items SHALL be excluded and locks SHALL prevent mutation. Empty transforms, lights and cameras SHALL have selectable handles. Translate, rotate and scale SHALL support local and world axes, screen-space snapping, preview, cancellation and a single undoable edit per completed gesture.

#### Scenario: Drag a rotated child

- **WHEN** the user drags a child's world-axis handle under a rotated parent at two zoom levels
- **THEN** snap tolerance in logical pixels is equal, the ancestor stays fixed, the preview matches the saved local transform and one undo restores the original

#### Scenario: Controls compete for input

- **WHEN** an author drags a transform handle across the viewport while orbit navigation, selection and a game preview are available
- **THEN** the active gesture alone consumes the drag, the camera and game input stay stationary and releasing the pointer returns control to the viewport

#### Scenario: Unrepresentable world scale

- **WHEN** a requested world-axis edit under a rotated nonuniform parent would require a sheared local transform
- **THEN** the editor identifies the affected part and restores the prior pose without publishing a partial edit

#### Scenario: Cancel or invalidate a gesture

- **WHEN** an author presses Escape, loses pointer capture, or a competing edit changes the selected part before commit
- **THEN** preview state is discarded, current authoritative data is shown and the gesture creates no undo entry or stale write

#### Scenario: Delayed surface selection

- **WHEN** a second click selects a camera handle while a model pick is pending
- **THEN** the handle remains selected when the earlier request completes and its overlays never appear in the game capture

### Requirement: Model inspection

The existing content browser and component inspector SHALL expose on-demand model previews, valid scene, material, environment and animation choices, asset diagnostics and silent clip scrubbing. Preview resources SHALL follow panel and project lifetimes.

#### Scenario: Model changes under inspection

- **WHEN** a model is replaced during inspection and the author closes the project
- **THEN** choices and diagnostics follow the same published generation as the viewport, preview emits no gameplay cues and shutdown releases the preview sources and views
