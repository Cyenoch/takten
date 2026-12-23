# Spec Delta

## ADDED Requirements

### Requirement: Spatial physics authoring in the viewport

The editor SHALL offer spatial physics presets and let authors inspect collision shapes and joint anchors in their scene or prefab. A shape edit SHALL use physical dimensions in the correct local frame and share validation, selection, undo and cancellation with existing spatial controls.

#### Scenario: A collider without a mesh

- **WHEN** an author creates a rotated compound body with an invisible sensor and selects the sensor from the scene hierarchy
- **THEN** the viewport displays its actual local extent in the parent frame and identifies the owner even without a visual mesh

#### Scenario: One change per gesture

- **WHEN** an author resizes a child box and commits, undoes, then starts another gesture and loses pointer capture
- **THEN** the first change produces one undo entry, undo restores the previous extent, and the cancelled gesture leaves the document and physics data intact

### Requirement: Read-only physics inspection

A playtest SHALL optionally show committed collider outlines, sensor pairs, joint anchors, sleep state and contact normals at the inspected simulation step. Previews of pending edits SHALL be distinguishable from committed data. Inspection SHALL preserve game camera selection, surface picking, simulation state and the lifetime of other overlays.

#### Scenario: Rewind with an active overlay

- **WHEN** a user pauses during contact, previews a move, cancels it and seeks to a step before contact
- **THEN** the preview disappears, the earlier step has no stale contact, and the snapshot and gameplay pick results match a run with inspection hidden

#### Scenario: Close or replace the viewed game

- **WHEN** the inspected scene, game session or render device is replaced
- **THEN** prior inspection geometry is released and only the active session and view contribute to subsequent overlays
