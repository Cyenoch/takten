# Spec Delta

## ADDED Requirements

### Requirement: Voxel model workspace

The Editor SHALL create and reopen editable voxel assets in the content browser. The model view SHALL support orbit, pan, zoom, framing, orthographic axis views, a grid, a selectable work plane and axis slices. Local view settings SHALL be independent of the source and of the game camera. Authors SHALL be able to inspect cell coordinates, normal, swatch, owning part and last paint operation.

#### Scenario: Place the first cell and inspect a covered cell

- **WHEN** an author draws on a work plane in an empty document, covers the stroke and activates a slice through it
- **THEN** the cursor identifies the exposed cell in the slice, painting reaches that cell and leaving the slice reveals the intact covering cells

#### Scenario: Navigate and isolate

- **WHEN** an author frames a part, isolates it, changes projection and returns to the scene
- **THEN** navigation and isolation consume no undo steps, the game camera retains its pose and the full export includes temporarily hidden content

### Requirement: Direct voxel manipulation

The Editor SHALL support attach, erase, paint, sample, line, box, ellipsoid, cylinder, contiguous fill and face extrusion. The active plane, operation, affected cells, symmetry and invalid targets SHALL be visible before commit. Picking SHALL follow the displayed editable cells, including clipping and occlusion. A completed stroke SHALL be one undo step with continuous coverage between input samples on a plane.

#### Scenario: Fast mirrored stroke

- **WHEN** two distant pointer samples span a mirror plane through cell centers
- **THEN** all intermediate stroke cells are covered, center cells receive one application and undo removes the entire stroke

#### Scenario: Select the intended face

- **WHEN** the pointer hits a visible face with a second surface behind it
- **THEN** erase and paint address the hit cell, attach addresses the neighbor along its outward normal and sampling identifies the visible swatch

#### Scenario: Extrude a ring

- **WHEN** an author extrudes a face around an opening beside a corner-touching island
- **THEN** the opening stays clear, only edge-connected cells on that plane extend and an out-of-grid extrusion reports its offending extent before any edit

### Requirement: Select and organize voxel parts

Authors SHALL be able to select by box, connected region, face, swatch or part, combine and subtract selections, and move, copy, reflect or rotate them in grid increments. Named parts SHALL support grouping, ordering, locking and local isolation. The Editor SHALL expose palette usage, scoped recoloring, numerical dimensions, model scale and pivot.

#### Scenario: Move a subset and revisit a shape

- **WHEN** an author moves selected cells, duplicates a named part with a new ID and changes the dimensions of an earlier box
- **THEN** the original recipes remain editable, the view shows the resulting coverage of later strokes and undo restores each accepted edit independently

#### Scenario: Prevent indirect changes

- **WHEN** a palette change, group transform or mirrored edit would change a locked feature
- **THEN** the preview identifies the affected feature, the edit is refused as a whole and the author can explicitly unlock it or choose a narrower edit

### Requirement: Shared voxel editing history

The Editor SHALL commit a gesture through the same conditional command and history as an agent. Gesture previews SHALL stay local. Navigation and editing SHALL have exclusive input ownership during a drag. Cancellation, capture loss, rejected edits and superseded jobs SHALL leave the current accepted document visible. Closing a model SHALL release its preview work.

#### Scenario: A competing edit lands

- **WHEN** an agent moves an eye while an artist has an uncommitted stroke on the previous revision
- **THEN** the obsolete stroke and late preview are discarded, the artist sees the accepted eye position and history contains only the accepted edit

#### Scenario: Cancel and restore

- **WHEN** an author cancels a drag with Escape, accepts another edit, reconnects and undoes it
- **THEN** the accepted edit appears once under its author and undo restores the pre-drag source and appearance

### Requirement: Review and place a voxel model

Authors SHALL be able to compare editable and delivery geometry under the same camera, inspect wireframe, size, fidelity, triangle and texture cost, and locate failed constraints. The Editor SHALL label pending and stale results, keep input responsive during compilation and offer placement of a valid asset at its authored pivot. The review image SHALL exclude editing overlays unless requested.

#### Scenario: Review a reduced model

- **WHEN** a user compares a reduced prop with a protected handle and chooses a delivery profile
- **THEN** both views share framing, the review identifies changed regions and costs, and the chosen profile is a reversible source edit

#### Scenario: Place and revise

- **WHEN** an author drops a verified model onto a valid scene plane and later changes its palette
- **THEN** a single model placement uses the source path and pivot, the successful replacement appears at that placement and a subsequent failed compile retains the last good model with a visible diagnostic

#### Scenario: Continue editing during a slow compile

- **WHEN** an author starts a replacement stroke while the full delivery preview is pending
- **THEN** the editable surface responds to the new stroke, only the current revision can become ready and a previously verified count stays identified by its own revision

### Requirement: Built-in voxel workspace discovery

The Editor SHALL offer voxel creation and opening through its built-in content tools. A project with the model plugin SHALL receive editing and delivery support automatically. The full workspace and its workers SHALL load on demand. An unconfigured project SHALL show a precise setup action and permit a draft preview before any project changes.

#### Scenario: First use

- **WHEN** a user opens a spatial project with the model importer, chooses Create Voxel Model, sets physical size and draws on the first plane
- **THEN** the workspace loads for the first use, the new source participates in ordinary project history and the asset can be reopened and placed without installing an editor extension

#### Scenario: Registration changes

- **WHEN** the model plugin becomes active after a project reload or another plugin already claims the same format
- **THEN** the command catalog and file actions update together, or discovery identifies both conflicting registrations with an actionable diagnostic

### Requirement: Artist palette workflow

Authors SHALL be able to sample unlit paint, swap the active color pair, browse named groups, recent and used swatches, edit RGB and HSV, build ramps, inspect usage and preview scoped or global changes. Palette controls SHALL support keyboard navigation and identify selections without relying on hue alone.

#### Scenario: Repaint a single detail

- **WHEN** an author samples a lit sleeve, forks its swatch and applies a checker to two neighboring selected patches
- **THEN** the sampled value matches authored paint, the pattern has a continuous phase, the other sleeve retains its color and undo restores the entire edit

#### Scenario: Inspect global impact

- **WHEN** an author changes a shared swatch from the keyboard
- **THEN** visible and hidden recipe uses are identified before acceptance, a protected use explains the conflict and focus stays on the same role through the preview

### Requirement: Precision and cleanup tools

The workspace SHALL expose anchored stamps, independent pattern edits, aligned and distributed selections, measurement, volume cleanup and paint patterns with numerical input. Reviews SHALL include a returnable camera, slice and silhouette inspection, and an actual-size preview. Transient controls SHALL preserve the model framing.

#### Scenario: Refine a prop at target size

- **WHEN** an author measures two anchors, distributes three slats, isolates a slice and compares a painted edge with an extruded edge at 48 pixels
- **THEN** the tool shows physical and grid distances, realized integer gaps, equal framing, the two measured delivery costs and a way to resume the previous view

#### Scenario: Cancel destructive cleanup

- **WHEN** an author previews a shrink that would erase a thin handle and cancels
- **THEN** the preview identifies the lost feature and closing it restores the selection and model with no new history entry
