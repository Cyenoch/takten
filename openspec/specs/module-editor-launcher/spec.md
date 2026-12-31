# Editor & Launcher UX

## Purpose

The launcher opens projects and manages native windows. The editor brings scene, asset, code and playtest workflows into a project workspace.

`@takten/editor` owns the workspace, project Git execution and its routes. `@takten/desktop` owns the native shell. `@takten/tools-host` owns the project language service.

- Recent projects, project creation, native dialogs and project-specific editor windows.
- Dockable panels, named per-project layouts, a distraction-free viewport and keyboard command search.
- Code editing with diagnostics, completion, definition, references, rename and Git changes.
- Conflict review, readable history, performance and log navigation, and device framing.

## Requirements

### Requirement: Workspace layout and focus

The system SHALL use one design token set and shared controls across panels and keep selection, keyboard focus and disabled states visually distinct. The system SHALL preserve usable panel sizes in narrow windows and persist layouts locally with an explicit reset.

#### Scenario: Workspace layout and focus

- **WHEN** a user reopens a project with a saved layout and triggers reset from the keyboard
- **THEN** The saved layout is restored on open and the default layout is restored on reset.

### Requirement: Concise controls and contextual help

The Editor SHALL communicate capabilities through shared controls, selection states and direct feedback. Visible text SHALL serve the current decision or identify an ambiguous action. Icon controls SHALL have accessible names and concise tooltips. Supplementary instructions SHALL use a nearby small question-mark control with on-demand help. Errors and consequences needed to confirm an edit SHALL remain visible.

#### Scenario: Learn a gesture while editing

- **WHEN** an author opens help by pointer or keyboard and dismisses it with Escape
- **THEN** the relevant gestures appear on demand, focus returns to the trigger and the layout, selection and viewport framing stay stable
- **AND** the idle canvas and status area avoid repeated instructions and tool labels

### Requirement: Viewport picking and editing

The system SHALL give the viewport consistent selection, snapping in screen pixels, align/distribute controls and lock/hide behavior and draw outlines, gizmos and handles for authorable objects, including empty entities. The system SHALL use the same displayed geometry for rendering and picking.

#### Scenario: Viewport picking and editing

- **WHEN** a user drags an unlocked object at several zoom levels
- **THEN** The snap distance stays constant in screen pixels.

### Requirement: Change history and file conflicts

The system SHALL record changes by author and operation, with enough detail to locate the affected entity or field and merge independent disk and editor changes automatically. Show the base and both values for overlapping changes and support resolving them per field.

#### Scenario: Change history and file conflicts

- **WHEN** a user edits one field in the inspector and another on disk, then edits the same field on both sides
- **THEN** Independent changes survive. The overlapping change shows the base and both values for per-field resolution. History identifies and locates each edit.

### Requirement: Desktop ownership and RPC scope

The system SHALL run the editor primarily in Electrobun with a browser deployment available. Only the desktop package imports Electrobun. The system SHALL keep native RPC scoped to window, menu, dialog, display and shell functions. Project files, build and plugins use the project session transport.

#### Scenario: Desktop ownership and RPC scope

- **WHEN** an editor session uses native dialogs and then closes or crashes
- **THEN** Native RPC handles the dialogs. Project operations use the session transport. The shell releases owned windows, ports and subprocesses.

### Requirement: Native shell and project trust

The system SHALL resolve the canonical project root and obtain native approval before reading project files or executing project code. Open privileged views with exact origin allowlists, native RPC and controlled navigation. The system SHALL treat page messages as untrusted, including page-reported lifecycle events. Bind session transports to loopback, authenticate their clients and dispose resources with the window or session. Disable built-in update and telemetry services.

#### Scenario: Native shell and project trust

- **WHEN** a user declines trust, or a page requests blocked navigation or sends an unauthorized session call
- **THEN** Declining trust causes no project reads or subprocesses. The shell denies blocked navigation and rejects unauthorized session calls.

### Requirement: Scoped language service and document ownership

The system SHALL load code editor assets only when the code workspace opens and use one host TypeScript language server per project, synchronized through an ordered connection with document versions and cancellation. The system SHALL give the project session exclusive authority over managed documents and keep scene and table reference mapping tied to the configured project and its current document snapshot.

#### Scenario: Scoped language service and document ownership

- **WHEN** a user opens the scene workspace, then opens several TypeScript files and receives a stale response
- **THEN** The scene workspace starts without code editor assets or a language worker. The code workspace uses one host language server. Stale diagnostics and interrupted saves leave the latest buffer intact.

### Requirement: Code search and navigation

The system SHALL offer quick file open and workspace text search with bounded results and support navigation between managed visual content and code references only where the mapping is available. The system SHALL keep generated declarations derived from a single contract and expose a capability only when its project-specific mapper is available.

#### Scenario: Code search and navigation

- **WHEN** a user searches the workspace or follows a mapped reference between code and visual content
- **THEN** Search results are bounded. The mapped reference opens the corresponding source or editor location for the current project snapshot.

### Requirement: Project Git execution

The system SHALL run project Git commands as argument arrays with a minimal environment, under the trusted canonical root and keep repository hooks, filters and external diff drivers disabled. Limit text previews by byte count and reject binary input explicitly.

#### Scenario: Project Git execution

- **WHEN** A trusted project requests Git status or a text preview
- **THEN** Git runs within the authorized root and returns bounded text. Binary and oversized previews fail explicitly.

### Requirement: Project-level editor plugins and custom inspectors

The system SHALL discover and load project-level editor plugins (`plugins/editor.{ts,tsx}` or `plugins/editor/index.{ts,tsx}`) using `@takten/editor/api` and `@takten/editor/ui` for custom panels, `componentCard`, and `documentInspector` renderers. Invalid registrations and plugin failures MUST be isolated per plugin/surface with diagnostics rather than crashing the editor.

#### Scenario: Loading valid and invalid project editor plugins

- **GIVEN** a project defines `plugins/editor.tsx` registering custom panels, component cards, and document inspectors alongside a faulty plugin or invalid registration
- **WHEN** the editor builds and loads the project workspace
- **THEN** valid project plugins mount their panels and custom inspectors cleanly, while compile, registration, or runtime render errors are isolated behind error boundaries and reported as explicit plugin diagnostics in the Problems panel and notices

### Requirement: UI Inspector copy-as-code and source writeback

The UI Inspector SHALL provide a deterministic "Copy as code" action that serializes active temporary Play-mode style overrides for the selected node into paste-ready TypeScript/JSX code while preserving `debugSource` jump-to-source navigation, and SHALL expose a pluggable `uiWriteback` (`UiStyleWritebackAdapter`) contract so authoring targets can persist style overrides without modifying the UI Inspector panel.

#### Scenario: Copying style overrides as code and dispatching writeback

- **GIVEN** an author edits temporary Play-mode UI style overrides on a selected node with or without an attached `UiStyleWritebackAdapter`
- **WHEN** the overrides are empty or reset versus non-empty, or when the author triggers Copy as code or source writeback
- **THEN** formatting empty overrides returns null and disables Copy as code, non-empty overrides format deterministically with sorted keys and nested styles, `debugSource` navigation remains intact, and writeback dispatches to the highest-priority supporting adapter or reports explicit writeback failure

### Requirement: ScalarLogicalValue editing across inspector and play timeline

The editor SHALL support `ScalarLogicalValue` across timeline writes (`Write["value"]`, `RunEdits`, `liveDocument`, multiplayer parameter patches) and inspector field controls so `enumField` and `shortString` fields round-trip cleanly with dropdown selection and UTF-8 `maxBytes` validation.

#### Scenario: Editing enumField and shortString fields

- **GIVEN** an entity component exposes an `enumField` or a `shortString` (`maxBytes`) field in the inspector or Play-mode timeline
- **WHEN** an author selects an enum option or edits a `shortString` value within or exceeding `maxBytes` UTF-8 bytes
- **THEN** valid `enumField` and `shortString` values round-trip cleanly through `RunEdits`, `Timeline`, `liveDocument`, and inspector fields, while values exceeding `maxBytes` UTF-8 bytes are rejected explicitly

### Requirement: TSX UI viewport previewer and live reload

The editor MUST provide a TSX-first UI previewer supporting desktop landscape (`1280×720`) and portrait (`720×1280`) presets, toggleable safe-area overlays, selectable module preview states/props, live hot reload preserving active preset and state, and isolated compile/runtime diagnostics.

#### Scenario: Switching viewport presets, preview states, and hot reloading with error isolation

- **GIVEN** a project `.tsx` UI module compiled with shared `@takten/ui` runtime and `jsxDEV` `debugSource` metadata
- **WHEN** the author switches between `1280×720`, portrait `720×1280`, safe-area overlay toggle, and exported preview states, or saves source changes triggering hot reload
- **THEN** the preview updates viewport dimensions and UI tree while preserving active preset and state across hot reloads, and compile or component errors render inside isolated diagnostics without crashing the editor

### Requirement: Built-in UI Inspector TSX AST writeback

The editor SHALL register a built-in `.tsx` `UiStyleWritebackAdapter` (`EditorService.uiWriteback`) that locates JSX elements via `debugSource` (`file:line:column`), patches static `style={{ ... }}` object literals via TSX AST manipulation under strict project-root containment, and refuses non-object expressions cleanly.

#### Scenario: Writing style overrides back to static TSX AST and rejecting unsafe targets

- **GIVEN** an inspected UI node carrying `.tsx` `debugSource` coordinates
- **WHEN** the author triggers writeback with static style overrides on a plain or static-object element, on a dynamic `style={expr}` element, or for an out-of-root path
- **THEN** static targets insert or update `style={{ ... }}` atomically on disk while preserving comments and spreads, and dynamic expressions or out-of-root paths return `{ applied: false }` without mutating disk files

### Requirement: Server-persisted editor undo/redo stack in @takten/session

`@takten/session` SHALL host the bounded Undo/Redo stack (`maxUndoDepth`, entry labels, timestamps, redo clearing on new edits) and broadcast `canUndo`, `canRedo`, `undoLabel`, `redoLabel`, `depth`, and `revision` across reloads and fresh reconnects. Undo/redo MUST fail explicitly with `CONFLICT` on external disk edits or deletions, and editor visual `Mod+Z`/`Mod+Shift+Z` and toolbar/menu state MUST use this single server stack.

#### Scenario: Reloading or reconnecting the editor client and guarding against external conflicts

- **GIVEN** an author records edits through `@takten/session`, undoes and redoes steps, or exceeds `maxUndoDepth`
- **WHEN** the editor client reloads, reconnects with a fresh client identity, records a new edit after an undo, or attempts to undo a file modified or deleted externally on disk
- **THEN** a new mutation clears the redo stack, bounded eviction drops only the oldest entries beyond `maxUndoDepth`, reconnecting/fresh clients immediately hydrate `canUndo`/`canRedo`/`undoLabel`/`redoLabel`/`depth`/`revision` and cleanly revert pre-reload edits on undo, and external file modifications fail explicitly with `CONFLICT` without silent overwrites

### Requirement: Save exactly the reviewed working set

Automation saving a live session SHALL name a reviewed file set and revision, including the complete write set of dependent atomic operations. A shared file SHALL expose all pending contributors before persistence. Saving a subset SHALL preserve unrelated dirty documents and their history. An explicit Editor save-all SHALL remain possible.

#### Scenario: Save alongside another person's work

- **WHEN** the Editor changes a scene, an agent edits a different prefab, and the agent requests a save limited to its independent prefab
- **THEN** only that prefab reaches disk, a reconnect still sees the dirty scene, and undo labels and revision reflect the shared session.

#### Scenario: Another author contributes to the same file

- **WHEN** another author modifies the reviewed file, an external write conflicts, or a save omits part of an atomic reference update
- **THEN** the save reports the conflict or required scope with affected paths and writes nothing until an updated complete scope is accepted.

#### Scenario: Reconnect after undo or session replacement

- **WHEN** a client reconnects after another client undoes an edit or the owning session restarts at the same numeric revision
- **THEN** it receives current document and history state and an earlier conditional mutation cannot match the new state by revision number alone.

### Requirement: Inspect and edit an inherited field in context

The Inspector SHALL show whether a selected field is local, inherited, overridden or read-only. It SHALL offer applicable actions to edit locally, navigate to the source, revert or apply to a prefab, and preview the scope of a shared edit before committing it. The selection SHALL survive a cancelled preview.

#### Scenario: Choose between local and shared changes

- **WHEN** an author selects the range of one lamp, previews a shared edit and cancels, then sets an instance override
- **THEN** the preview shows changed and protected occurrences, cancellation retains the selected lamp, and only that lamp is changed by the local edit.

#### Scenario: Refresh a stale preview

- **WHEN** a second client changes a dependent between preview and apply
- **THEN** the Inspector shows that the result needs refreshing, offers the updated effect and preserves the user's proposed value without applying it to stale targets.

### Requirement: Keep authoring previews silent

Scene and UI previews SHALL run game startup and presentation without opening game music tracks. Only a running Play session may output game music.

#### Scenario: Return to editing after Play

- **WHEN** a project requests music on startup, the author opens the scene, starts Play, pauses, resumes and stops
- **THEN** music is audible only during running playback and the underlying preview stays silent throughout.

### Requirement: Inspect recorded activity on a shared time scale

The viewport SHALL align scene intervals, recorded input, event markers and the displayed step on a labelled ruler. Users SHALL be able to magnify a region, pan and fit the full recording without changing simulation state. Sparse recordings SHALL show gaps truthfully.

#### Scenario: Locate an input before a fault

- **WHEN** a user zooms around a recorded input, scrolls to a nearby failure and selects its marker
- **THEN** input durations and scene changes remain aligned with the playhead, the marker seeks to the restored step, and fitting restores the full view without changing the selected step.

### Requirement: Viewport playback controls

The Editor SHALL place the timeline, step and endpoint navigation, play or pause, speed and an explicitly labelled takeover action together below the game viewport. The top-level play controls SHALL handle start, stop and restart. The Inspector SHALL identify initial or step edit scope beside editable fields. Display settings, file actions and service diagnostics SHALL remain reachable in their respective menus or panels.

#### Scenario: Find a safe way to watch or take control

- **WHEN** a user pauses at 153, navigates to 49 and plays through the remainder
- **THEN** the controls distinguish a single step from a jump to an endpoint, the play action preserves the recording, and taking control requires its own visible action identifying the retained original.
- **AND** an active attempt offers a direct return to that original.

#### Scenario: Find a less frequent operation

- **WHEN** an author changes edit scope, changes viewport fit, exports or imports a recording, or inspects network activity
- **THEN** the Inspector, display menu, recording menu and sandbox panel respectively expose the operation while playback controls retain their positions.

### Requirement: Truthful playback state and recovery

The viewport SHALL present one localized state reflecting live play, live pause, history pause, recorded playback, attempt, seek, service wait, divergence or fault. It SHALL distinguish the requested position from the displayed one. Actions and explanations SHALL reflect the current permitted operations, source and recoverable state. Failure details SHALL be available on demand.

#### Scenario: Seek during playback

- **WHEN** the displayed step is 153 and a jump to 8 is still pending
- **THEN** the requested marker can move to 8 while the displayed step and elapsed time agree with the drawn state and recorded step rate, and they converge at settlement.

#### Scenario: Show actionable recovery

- **WHEN** a sandbox timeout, an imported divergence without a tail or a paused draw failure occurs
- **THEN** the primary message identifies the affected position and available recovery without raw stack traces or machine paths, details remain accessible and no action promises a nonexistent live frame.
- **AND** while controls are unavailable the speed selector, timeline, buttons, menu and shortcuts each reflect their actual permissions.

### Requirement: Keyboard and assistive playback navigation

F9 and timeline-focused Space SHALL invoke the same safe play or pause action. Focused timeline arrows SHALL move one step, modified arrows ten and Home and End to the retained endpoints. Keyboard focus, native control activation, game input, text composition and modal ownership SHALL be respected. The timeline SHALL expose an accessible name, bounds, value, readable time and visible focus.

#### Scenario: Move without activating another command

- **WHEN** a user steps with the pointer, focuses the timeline and presses Space or F9 in history
- **THEN** playback toggles once without repeating the step, initiating a download, taking control or delivering game input.

#### Scenario: Preserve focus ownership

- **WHEN** focus is in a text field, native button, selector, modal or game input capture
- **THEN** ordinary input belongs to that owner, a single keystroke cannot trigger both owners, and a keyboard user can leave capture and reach the playback controls.

#### Scenario: Navigate an offset recording

- **WHEN** a keyboard or screen reader user navigates the retained range 40 through 153 using Home, arrows, ten-step movement and End
- **THEN** the announced position, bounds and time match the displayed step, endpoint actions clamp and disabled controls convey the reason.

### Requirement: Usable playback layouts at constrained widths

The Editor SHALL adapt to the actual viewport width. Primary actions, state, cursor and navigation SHALL remain usable with side panels open, long localized labels and a narrow viewport. Compact layouts SHALL collapse secondary actions deliberately and prevent clipping, orphaned labels, overlapping hit targets and movement of the game when a status changes.

#### Scenario: Resize with the Inspector open

- **WHEN** English and Simplified Chinese layouts are viewed at 1440 by 900 and 1024 by 720, then the viewport is narrowed to 390 CSS pixels
- **THEN** primary controls and time remain readable and reachable, secondary actions remain accessible, and a scene label cannot wrap into a row of its own.
- **AND** waiting, failure and attempt states introduce no accidental row or viewport shift.

#### Scenario: Select close markers

- **WHEN** several events share a small timeline interval
- **THEN** the user can select each event by pointer or keyboard without accidentally dragging the playhead, and the selected destination remains discernible without color alone.

### Requirement: Continuous project startup

The Editor SHALL maintain a consistent loading surface across the native service handoff and editor initialization. It SHALL identify the project, support reduced motion and yield promptly to the workspace or a visible failure.

#### Scenario: Editor scripts are slow

- **WHEN** the service is ready while the workspace still needs project data
- **THEN** a compact loading window stays visible and the desktop workspace stays hidden until content or an actionable error appears, unless the user explicitly requests the workspace.

#### Scenario: Scene textures determine the initial zoom

- **WHEN** the default scene is still loading assets that affect the camera fit
- **THEN** the hidden editor completes the initial fit and draws the scene before requesting display, even if the host suspends animation frames.

#### Scenario: The user closes the loading window

- **WHEN** the user closes the loading window while the service starts or the hidden workspace initializes
- **THEN** startup releases the service and both windows without persisting the temporary frame.

#### Scenario: The user changes focus during startup

- **WHEN** the loading window is minimized or loses focus before the workspace is ready
- **THEN** the workspace preserves that state without taking focus from another project.

### Requirement: Stable workspace during project updates

Build failures, stale code, pending reloads and content failures SHALL leave the workspace geometry unchanged. Actions and detailed diagnostics SHALL remain reachable.

#### Scenario: The engine changes during a session

- **WHEN** a restart-required error with multiple file paths arrives and later clears
- **THEN** the user can inspect it and the toolbar, scene and playhead keep their positions throughout.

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

### Requirement: Shared 3D animation workspace

The Editor SHALL open imported and voxel models from the Content Browser or a scene placement in the existing Animation workspace. Authors SHALL be able to select a scene, clip, bone, rigid target and affected tracks, inspect hierarchy and axes, pose in local or model space, navigate to the rest pose and return to the same placement. Preview SHALL have an independent camera and silent playback controls.

#### Scenario: Start from an imported character

- **WHEN** an author selects a skinned GLB in a scene, opens Animate, selects the head bone in the viewport and rotates it
- **THEN** the corresponding tree and tracks are selected, the weighted mesh follows the provisional pose, and the author can key or discard it without advancing the game

#### Scenario: Focus and lifetime

- **WHEN** a user switches between animation editing, a text input and Play history, then closes the model during a preview
- **THEN** shortcuts act only in the focused context, late preview frames are ignored and the model view releases its jobs, listeners and resources

### Requirement: Pose and clip editing

The shared timeline SHALL support frame snapping, scrubbing, stepping, playback direction, speed, range looping, key insertion and replacement, multi-selection, retiming, copying, splitting, trimming, curves, pose mirroring and auto-key. Quaternion components SHALL move together. An accepted gesture SHALL be a single revision-checked history entry. The author SHALL be able to inspect a sampled path and neighboring poses.

#### Scenario: Make a cycle

- **WHEN** an author copies a pose, mirrors paired limbs halfway through a clip, keys the end, retimes a range and steps across the seam
- **THEN** the editor shows start and end transforms, contact drift and curve changes, reports collisions before overwriting keys and undo restores the prior range together

#### Scenario: Preview a compatible character action

- **WHEN** the author chooses a take from another project model
- **THEN** the workspace shows the target mapping, omitted tracks, joint compatibility and a preview on the destination mesh before the author accepts an independent take

#### Scenario: Cancel or lose a pose edit

- **WHEN** a user cancels a drag, loses capture or receives an agent revision during an auto-key manipulation
- **THEN** the accepted pose is restored, obsolete keys never enter history and the competing edit is shown at its own revision

### Requirement: Whole-part rig workflow

Authors SHALL be able to create a voxel rig manually or from an editable biped template, set joint pivots, parent and mirror limbs, bind, unbind and reassign whole parts. Rest and animation editing SHALL be distinct modes. The tools SHALL highlight assigned cells, unbound parts, hierarchy conflicts and the cost of preserving moving interfaces.

#### Scenario: Diagnose an elbow

- **WHEN** an author bends a mirrored arm and discovers that a cuff follows the torso
- **THEN** selecting the cuff reveals the current joint, reassigning it preserves rest placement and the test pose and its undo show the correct assignments

#### Scenario: Rest edit affects existing actions

- **WHEN** the author reparents a keyed elbow or moves a pivot used by equipment
- **THEN** the workspace previews affected poses, keys and sockets and requires an explicit decision before committing the rest change

### Requirement: Playable character review

The Editor SHALL let authors connect a model take to ordinary game clips and machines, set transitions and masks, edit registered events and markers, preview socket attachments and root trajectories and inspect the resulting in-game pose. Preview scrubbing SHALL suppress gameplay and presentation side effects.

#### Scenario: Inspect a strike

- **WHEN** an author triggers an upper-body attack while walking, scrubs to contact and interrupts the attack before its event
- **THEN** the timeline shows the active layers, weights and marker time, the held item follows the hand, the legs continue walking and the interrupted simulation emits no late contact

### Requirement: Directed limb and aim editing

Authors SHALL be able to position a hand or foot using a target and bend hint, aim a joint and compare the result with the keyed pose. The Editor SHALL distinguish a live adjustment from accepted animation keys.

#### Scenario: Key a grip

- **WHEN** an artist drags a wrist to a prop handle and accepts the solved pose at the contact frame
- **THEN** the editor shows the arm's bend direction and distance error, a single keying action records the affected local rotations and scrubbing back to this frame reproduces the grip

### Requirement: Launcher navigation and project actions

The launcher SHALL keep navigation stable during list changes, accept touch and keyboard input, and respect reduced motion.

#### Scenario: Navigate between collections

- **WHEN** a user switches between all and pinned projects
- **THEN** the navigation stays in place while the selected collection changes, with no travel under reduced motion

#### Scenario: Dismiss an anchored project menu

- **WHEN** a user opens a row menu, navigates with arrow keys and presses Escape
- **THEN** the menu closes and focus returns to its button without moving the row

#### Scenario: Move the opening window

- **WHEN** a user drags the artwork, project name, progress text or empty space in the custom macOS loading window
- **THEN** the window follows the native drag and window controls and recovery buttons remain independently operable

### Requirement: Review a collision bake in place

The spatial viewport SHALL show the proposed physical shapes over the chosen source and existing placement, distinguish preview from committed geometry and show per-part extents, shape type, part and triangle counts, byte cost and diagnostics. Review, cancellation and closing the preview SHALL preserve selection and play state.

#### Scenario: Inspect an overfilled opening

- **WHEN** an author compares a single hull across an arch with a fixed surface, hides the model and cancels
- **THEN** the filled opening and open passage are distinguishable in the overlay, the selected part and its cost can be inspected and the original placement and undo history survive

#### Scenario: A superseded preview

- **WHEN** the selected model changes while a prior calculation is in flight
- **THEN** the old result cannot draw over or be applied to the new selection and its temporary resources are released

### Requirement: Review planar collider coverage

The 2D viewport SHALL align candidate pieces with the untrimmed pivot and expose threshold, occupied area, holes, piece and vertex costs, and the affected instances before acceptance.

#### Scenario: Change the pivot and undo

- **WHEN** an author moves a pivot on a cropped mask, accepts the preview and undoes the edit
- **THEN** the overlay and physical hits move together, and undo restores the former children and their overrides as a single action

### Requirement: Audition a spatial camera rig

Authors SHALL be able to bind a subject, edit rig limits, audition a shot and inspect the pivot, desired and resolved eye, near plane and obstruction status in the spatial viewport. Free editor navigation and temporary audition controls SHALL keep independent poses.

#### Scenario: Preview, adjust and undo

- **WHEN** an author previews the camera at a closed door, orbits locally, commits a pitch limit and leaves preview
- **THEN** the preview matches the game view at the same sample, the editing view returns and one undo removes only the authored adjustment

#### Scenario: Edit a blocker before Play

- **WHEN** an author previews a protected shot, moves a closed door out of the way and restores it while the game is at step zero
- **THEN** each preview uses the current document, the closed shot matches the committed game shot for identical poses, the open shot restores the requested distance immediately and the simulation stays at step zero

### Requirement: Inspect solved character motion

At a selected committed step the editor SHALL expose the movement owner, root request, pending displacement, requested and realized carry, actual travel, support and blocking normals alongside the character's animation. Reading a sample SHALL preserve motion and event state.

#### Scenario: Inspect before and after takeoff

- **WHEN** an author pauses on a lift, steps through a jump, then rewinds
- **THEN** support and carry refer to the inspected step, the earlier root request is visible again and inspection produces no extra movement, cue or push

### Requirement: Review spatial navigation and perception

The spatial viewport SHALL let authors isolate a floor, preview the chosen clearance profile, inspect directed links and query a path on the selected revision. In a playtest it SHALL show the committed corridor, requested and solved velocity, pending work and sight or noise evidence for an agent.

#### Scenario: Why the patrol stopped

- **WHEN** a designer selects a patrol below a bridge, inspects a blocked sight line, then rewinds across a link closure
- **THEN** the selected floor, reachable endpoint, blocking body and traversal state match the inspected step and the overlay changes neither picking nor route progress

### Requirement: Inspect the spatial mix

A selected source SHALL expose the chosen listener and World, distance, pan, attenuation, obstruction result and sample age, voice disposition and effective device capabilities. A tool audition SHALL use the current mix policy and end with the audition session. Scrubbing SHALL be silent.

#### Scenario: Compare a blocked and virtualized sound

- **WHEN** an author inspects a closed gate, auditions the source, moves it beyond hearing range and scrubs across a prior event
- **THEN** the tool distinguishes obstruction from lack of a voice and pending measurement, the audition releases its voice and no gameplay cue or state mutation occurs

### Requirement: Edit layered visual effects

An author SHALL be able to create, open, edit and save a composition from the content browser in the existing particle workspace. Timing, repetition, source bindings and visual curves SHALL be editable on a shared timeline and inspector. Each committed gesture SHALL be a single revision-checked operation in project history.

#### Scenario: Retime and reuse a layer

- **WHEN** an author duplicates a ring, moves its start, changes a reveal key, undoes the key change and reopens the saved asset
- **THEN** the copy has an independent identity and the new start, the key has its prior value and both layers reference the same source

#### Scenario: Concurrent edit during a drag

- **WHEN** another client commits an edit to the active layer during a drag or the author cancels the gesture
- **THEN** the editor discards the provisional value, shows the current accepted revision and adds no history entry for that gesture

### Requirement: Inspect a repeatable composition preview

The editor SHALL provide silent playback, pause, stepping, scrubbing, a locked seed, temporary mute and solo, quality selection and per-layer cost diagnostics. A spatial preview SHALL support an independent camera. Preview controls SHALL leave project history and game state untouched.

#### Scenario: Inspect one layer and return

- **WHEN** an author stops on a frame, solos the shards, changes preview quality, restores the original settings and compares with an isolated game play at the same time and seed
- **THEN** both display the same composition, the panel identifies any budget reductions and only deliberate content edits appear in history

#### Scenario: A preview is superseded

- **WHEN** an author rapidly seeks twice, changes the asset and closes the panel while a rebuild is pending
- **THEN** only the latest requested sample can replace the displayed picture, pending state identifies the actual displayed time and closing releases the preview and its jobs

### Requirement: Voxel hand placement

The Parts panel SHALL preview either hand at an editable wrist using the current palette selections. Acceptance SHALL create one history entry with independently selectable parts. Invalid placements SHALL identify the conflict and preserve the accepted model and history.

#### Scenario: Place a hand and revisit its thumb

- **WHEN** the author previews a hand, accepts, undoes, redoes, saves and reopens it
- **THEN** undo removes the full hand and the reopened thumb segments and fingers can each be selected and edited

#### Scenario: Block an incomplete insertion

- **WHEN** a hand extends outside the grid, intersects an occupied cell or reuses an existing part ID
- **THEN** the editor reports the offending extent, occupied location or duplicate ID, keeps the form available for correction and applies none of the proposed parts

### Requirement: Preview voxel splits

The Parts panel SHALL support equal divisions and custom grid positions for the active part or its selected cells. A preview SHALL identify the pieces and changed cells and display the optional contact lines. Confirmation SHALL record one history entry.

#### Scenario: Adjust a split

- **WHEN** an artist previews four touching pieces, cancels, changes a cut, applies and undoes
- **THEN** the cancelled split never enters history and undo restores the original part, placement and surface

#### Scenario: Correct an invalid position

- **WHEN** an artist enters a repeated or out-of-range plane
- **THEN** the editor identifies the invalid positions and keeps the original part available for correction

### Requirement: Author programmable effects in the particle workspace

The existing workspace SHALL expose system parameters, emitter stacks, simulation passes, event routes, renderers and a shared timeline. Authors SHALL be able to add, reorder, disable, duplicate, extract and reuse modules, choose bindings and navigate to their source. Changes SHALL participate in project undo, revision checks and save. A pending gesture SHALL remain reversible.

#### Scenario: Build a reusable vortex

- **WHEN** an author adds a curl force, binds heat to a curve, extracts both into a reusable module, places it on a second emitter and reorders the first stack
- **THEN** both refer to the same module source with independent bindings, undo reverses the reorder in one step and reopening the saved effect restores the reviewed result

#### Scenario: Edit a simulation pass

- **WHEN** an author binds a field, changes the iteration count and routes its output to a particle update
- **THEN** the stack shows the producer, reader, iteration cost and affected targets, an invalid dependency selects the offending pass and undo restores the previous result

### Requirement: Visual editing of typed graphs

An author SHALL be able to build both material and particle behavior graphs using searchable nodes, typed ports, constants, reusable subgraphs and exposed inputs. The canvas SHALL support pan, zoom, selection, connection changes and keyboard access to editing operations. Diagnostics SHALL focus the affected item and preserve the last accepted preview.

#### Scenario: Wire a shield graph

- **WHEN** an author combines a surface-distance wave, a noise field, a view-angle rim and a texture sample, then maps the result to refraction
- **THEN** the preview updates at the held time, selecting a node reveals its inputs and outputs and a saved and reopened graph has the same connections and values

#### Scenario: Reject a bad edit

- **WHEN** a connection creates a cycle, another client changes a dependency during a drag or a shader fails during preparation
- **THEN** the editor identifies the failing edge, revision or expression, keeps the last valid output and prevents stale work from replacing it

### Requirement: Interactive and repeatable effect inspection

The workspace SHALL support orbiting a 3D subject, aiming and injecting hits, moving anchors, recording and replaying input, comparing quality and execution profiles, and inspecting an individual particle's attributes and path at a chosen sample. Inspection SHALL be silent, bounded and independent of game state and undo history.

#### Scenario: Compare two shield hits

- **WHEN** an author clicks opposite sides of a moving shield, steps backward, solos the trailing curtain and restores all layers
- **THEN** the same two surface locations and ages are recovered, the masked layer retains its phase and the sample matches game playback for the same trace, profile and seed

#### Scenario: Inspect a selected spark

- **WHEN** an author follows a spark across compaction, expiry and a backward seek while changing the orbit camera
- **THEN** the inspector shows that spark's stable identity, age, position, velocity, custom attributes and trajectory or its expired state, and a recycled slot cannot change the selected identity

### Requirement: Review effect cost and delivery in context

Authors SHALL be able to compare live and baked layers under the same camera, inputs and time, inspect CPU, GPU, draw, memory, particle, triangle and overdraw evidence by layer or shared pass and navigate from a reduction to its cause. Narrow layouts, focus, hover and changing measurements SHALL preserve the playhead and avoid moving the subject or editing controls.

#### Scenario: Lower the profile and inspect a bake

- **WHEN** a volume exceeds a selected budget and the author previews a baked replacement at game size, then changes target and closes the panel during rendering
- **THEN** the affected layer, limit, selection reason, time mapping, visual difference and delivery bytes are available for comparison, stale results are discarded and closing releases preview resources

### Requirement: Author and pick bound scene parts

The spatial editor SHALL resolve a displayed hit to the current authored instance, part and domain. Nested overrides, preview, undo and redo SHALL agree with a fresh load. Art-only changes SHALL refresh the displayed plan in place. Changes to simulation layout or physical content SHALL require a compatible restart or reconstruction.

#### Scenario: Place and edit a nested mixed prefab

- **WHEN** an author places a collider with a model and a visual light, picks the light, overrides its color, undoes and redoes the edit, then reopens the document
- **THEN** the Inspector targets the same nested visual part, the pose and override match the running game and the simulation stays at the selected step

#### Scenario: A pick outlives its instance

- **WHEN** an author replaces a branch before a delayed pick completes and next edits the replacement collider
- **THEN** the old pick cannot select the new branch and the physical edit requires reconstruction before playback continues

### Requirement: Inspect the effective spatial camera configuration

The Frame Debugger SHALL show each captured view's backend, tier, sample count, HDR mode and requested and resolved anti-aliasing by camera, World, seat, destination and step. It SHALL show applied and skipped effects with reasons, distinguish shared material, decal and particle admission from per-view work, and identify held outputs without crediting a new pass.

#### Scenario: A constrained second camera

- **WHEN** an author inspects a perspective camera and a held texture camera, then refreshes the latter as an orthographic camera with depth of field requested
- **THEN** the selected image retains its own identity, the held capture claims no new effects and the refreshed view identifies orthographic projection as the reason depth of field was skipped
- **AND** the first camera keeps its own resolved anti-aliasing, effects and surface evidence

#### Scenario: Explain lost detail

- **WHEN** a lit material receives a normal-mapped mark, a color-only receiver accepts an optional normal fallback and a particle output exceeds its quality budget
- **THEN** the captured diagnostics and the editor identify the actual material paths, the color-only decal decision and the limiting particle budget
- **AND** refreshing after hiding the projector and clearing the emitter removes their previous work from the capture

### Requirement: Terrain brush and stroke history

The editor SHALL offer raising, lowering, leveling, smoothing and surface tint painting for a selected Terrain3D backed by an opted-in terrain data file. It SHALL show the terrain hit and stroke radius, preview a stroke on the selected surface, and accept each changing stroke as one reversible edit through the project command session.

#### Scenario: Brush over a transformed tile

- **WHEN** an author selects a tile, changes the brush settings and drags over a slope
- **THEN** the preview and the committed stroke target the same local samples within the tile bounds
- **AND** samples outside the brush footprint keep their original values

#### Scenario: Save and reopen

- **WHEN** an author paints a surface, undoes the stroke once, redoes it, saves and reopens
- **THEN** the data and rendered surface match each history state and the reopened file matches the saved result

#### Scenario: Cancel or lose a target

- **WHEN** the author cancels a drag, switches documents, or loses the editable source before commit
- **THEN** the tentative surface is discarded and the project history contains no partial stroke

#### Scenario: Invalid terrain data

- **WHEN** a terrain authoring file has invalid dimensions, samples or color values
- **THEN** validation identifies the file and invalid field before publication

### Requirement: Project-defined 3D display offsets in the edit viewport

An editor plugin MAY supply world-space translations for named entities in the open document. The viewport SHALL apply the nearest explicit translation to each spatial branch for display, picking and transform handles. The project owns the grounding policy. The editor SHALL preserve the authored transforms, Inspector values, simulation state and command history when computing the preview.

#### Scenario: Sculpt beneath an anchored object

- **WHEN** a project applies its terrain sampling rule to a prop and the author raises the ground during a stroke
- **THEN** the prop and its visual children move with the temporary surface and can be picked at the displayed positions
- **AND** a branch with an explicit zero translation stays fixed
- **AND** cancelling, undoing or redoing the stroke shows the corresponding height without an extra transform edit

#### Scenario: Move an offset object

- **WHEN** the author drags a transform handle on an offset object under a transformed parent
- **THEN** the gesture starts at the displayed position and commits only the authored local change
- **AND** cancelling the drag, undoing it or rebuilding the preview never bakes the display translation into the object

#### Scenario: Change documents or remove the preview rule

- **WHEN** the open document changes, a provider stops returning an offset, or the plugin scope closes
- **THEN** the next draw uses only the current document's active offsets, including when entity IDs are reused
- **AND** Play and projects without a provider use their ordinary display transforms

#### Scenario: A prop shares a transformed parent with its ground

- **WHEN** a project grounds a branch relative to a terrain under a common ancestor
- **THEN** the preview can add just the difference between the terrain and that ancestor's reference plane at the prop's support point
- **AND** moving or undoing the common transform preserves the prop's authored clearance and the relative poses of its visual children

### Requirement: Spatial lighting inspection

Authors SHALL be able to inspect captured lighting for each view, including light admission, cluster overlap, shadow coverage and invalidations, indirect sampling and resource cost. Inspection SHALL distinguish unavailable measurements from measured zero. A disabled inspector SHALL require no dedicated debug pass or readback. The CLI SHALL expose the same captured observations for reproducible rendering checks.

#### Scenario: Investigating a dark doorway

- **WHEN** an author opens the lighting details for a captured view and selects a region or lamp
- **THEN** the tool reports relevant admitted and excluded lights, their visibility and shadow status, cache state and available probe evidence with their source view, including after pausing

#### Scenario: Comparing actual renders

- **WHEN** an automated capture changes the state of a door, a lamp or a probe volume at fixed exposure
- **THEN** the resulting image and observations can be compared with an uncached reference, with graphics timing, submission counts and upload volume kept distinct

### Requirement: Direct a spatial sequence on the shared timeline

The Editor SHALL open and create spatial sequences from project assets. On the shared timeline an author SHALL be able to place cuts, choose and reuse cameras, edit camera and subject paths, lens, depth of field and tracking, and retime actor actions, props, audio, subtitle references and events. Each accepted gesture SHALL be one revision-checked project history entry.

#### Scenario: Cut back to a camera and adjust its focus

- **WHEN** an author cuts back to an earlier camera, keys its focal length, moves a group of keys and reopens the saved sequence
- **THEN** the active camera at each cut, lens samples, key times and referenced actions match the edits
- **AND** undo and redo move the group together without affecting other tracks

#### Scenario: Cancel or lose a gesture

- **WHEN** an author cancels a drag, loses pointer capture, collides with an existing key or receives a competing revision
- **THEN** the workspace returns to the accepted document, explains any conflict and leaves the rejected change out of history

### Requirement: Inspect a sequence in the game scene

The Editor SHALL preview the bound game scene at the sequence's fixed rate. Scrubbing and single-frame navigation SHALL be silent, isolate game input and saves, and show the active shot and poses at the drawn frame. Inspection SHALL report solved contact positions, error and remaining penetration at that frame and distinguish missing samples from a measured zero.

#### Scenario: Drag across a cut in both directions

- **WHEN** an author drags the ruler across a cut, steps back by keyboard and returns to the cut
- **THEN** the drawn scene, camera, actors, props and subtitle match the same game step, without replaying a one-shot or advancing another session
- **AND** an outstanding seek identifies the requested frame independently of the frame on screen

#### Scenario: Review a contact after an edit

- **WHEN** an author adjusts a subject path, seeks to a contact and then undoes the adjustment
- **THEN** the diagnostic names the joint and contact and follows the solved pose for each version
- **AND** closing the document releases its preview and prevents pending work from publishing into a different scene

### Requirement: Align sequence audio and export the reviewed version

The Editor SHALL display waveforms derived from the actual sound assets at the authored times, identify unavailable sources and keep event markers and subtitle intervals on the same scale. Export SHALL capture the selected project revision, report progress, support cancellation and distinguish the delivered file from a failed or cancelled job.

#### Scenario: Align a sound with a subtitle

- **WHEN** an author trims a sound, moves a cue, zooms the timeline and changes the subtitle interval
- **THEN** waveform peaks follow the source offset and playback rate, silence remains silent and the cue and subtitle stay aligned with the chosen frames

#### Scenario: Export from the timeline

- **WHEN** an author starts export, cancels and starts again from a newer revision
- **THEN** the cancelled request cannot replace the new job's progress or output
- **AND** success reports the path and frame count from the finished movie and a rejected request reports its error

### Requirement: Spatial support preview

An editor project SHALL be able to register a support rule for authored spatial objects through the viewport extension API. The rule SHALL derive preview contacts from the current document, live transforms and unsaved source data using the runtime attachment calculation. Selection and handles SHALL follow the resulting display pose while the Inspector and history retain authored coordinates.

#### Scenario: Sculpt under one branch

- **WHEN** a user sculpts under one anchored prop and leaves another outside the edited region
- **THEN** the near prop and its displayed children follow the live support as a unit and the remote prop retains its result
- **AND** cancellation or undo restores the prior placement without a second history entry

#### Scenario: Edit, play and reconstruct

- **WHEN** a user moves a common ancestor, enters Play with unsaved edits, exits and switches documents
- **THEN** the visible support for the same input agrees between Edit and Play and the next document uses its own attachment plan
- **AND** a late-loading visual uses its current support when it appears

### Requirement: Layered character binding and weight editing

An artist SHALL be able to arrange layered character art, bind bones visually, generate a fitted mesh and initial weights, paint and smooth locked or free influences, and inspect deformation at a chosen pose before saving.

#### Scenario: Bend a painted elbow

- **WHEN** an artist binds the upper and lower arm, locks the shoulder weights and smooths the elbow under a bent pose
- **THEN** each weighted vertex has at most four normalized nonnegative influences, locked contributions remain intact and Play reproduces the saved pose

#### Scenario: Cancel a failed rebind

- **WHEN** replacement art changes the silhouette and removes a previously weighted part
- **THEN** the editor identifies affected vertices and parts, previews remapping, preserves unaffected edits and restores the previous mesh, weights and pose on cancel or undo

### Requirement: Fixed-step action trials

An author SHALL start an isolated Play trial from a chosen actor, target, scene, seed and input sequence. A single step ruler SHALL expose collision and damage volumes, contact outcomes, motion, cancel windows, hit stop, knockback, events, camera and audio cues as supplied by the game.

#### Scenario: Compare neighboring inputs

- **WHEN** a strike reaches a moving dummy and an interrupt is tried one step before and at the first legal cancel step
- **THEN** both trials show the actual decision, involved identities, displacement and feedback on the corresponding steps with absent game tracks marked unavailable

#### Scenario: Return to a pose

- **WHEN** an author scrubs a pose, runs a trial, pauses, seeks and exits
- **THEN** pose edits stay silent, playback emits sound only while running and closing the trial restores the edited pose, original world and undo history

### Requirement: Device frame attribution in the editor

A selected host frame SHALL link to measured systems, corrections, passes, batch splits and first-use uploads, carrying source and lifetime identities where available. Replaying a frame SHALL keep the device observation distinct from local measurements.

#### Scenario: Locate an expensive upload

- **WHEN** a texture first appears in a split batch and its entity slot is later reused
- **THEN** the selected trace opens the original resource revision, batch reason and recorded actor, with the corresponding replay step and no link to the replacement entity

#### Scenario: Observe unavailable timing

- **WHEN** a GPU result is missing, invalid or arrives after device recreation
- **THEN** the inspector keeps CPU observations and shows the reason for unavailable GPU time without attributing a stale result to the new frame

### Requirement: Side-by-side 2D surface inspection

The material workspace SHALL expose typed controls and reusable presets and compare the same pose, light, occluder and camera across actual quality profiles with per-pass costs and visible fallback reasons.

#### Scenario: Save an edited treatment

- **WHEN** an artist varies a dissolve edge and light mask, compares three quality tiers and reopens the asset
- **THEN** the accepted parameter bindings reproduce in Play, comparisons name each backend, pass, draw count and available timings and undo restores the prior look

### Requirement: Standalone composition qualification

A new independent 3D example SHALL expose editable planar effect layers, repeatable trigger sequences and load controls. Authors SHALL compare held editor samples against shipped playback using the same content, camera, time and quality.

#### Scenario: Repeat an overload capture

- **WHEN** an author solos and restores layers, replays the two-hit sequence, forces the budget limit and recreates the device
- **THEN** captures identify selected layers and effective profiles, playback agrees at the held samples and teardown returns live effect resources to baseline

### Requirement: Inspect a baked frame in Animate

Authors SHALL be able to switch between the selected pose and its game-size sprite inside the shared animation workspace. Direction, sample time, subject, zoom and comparison framing SHALL persist through inspection, source edits and undo. The workspace SHALL use the existing timeline, inspector fields and folding controls.

#### Scenario: Investigate a one-frame jump

- **WHEN** an artist selects the worst sample in a planted interval
- **THEN** the source pose, sprite, timeline and contact readout point to that sample and direction
- **AND** the artist can inspect the target and ancestor tracks, test an edit, compare against the previous generation and undo at that sample

#### Scenario: Inspect a narrow workspace

- **WHEN** the artist changes direction, focuses a field or opens contact details in either editor density
- **THEN** controls remain reachable, the subject retains its projection, and the artist can return to the same scene placement
- **AND** closing the view cancels its work and discards late results

### Requirement: Author contact evidence

The workspace SHALL let the artist confirm or correct socket, support and planted intervals for each contact. It SHALL distinguish measured evidence from a suggested adjustment and require explicit acceptance for any source edit.

#### Scenario: Transfer weight and lift off

- **WHEN** a heel rolls to the toe while another foot is planted across the loop boundary
- **THEN** each contact has its own editable interval and worst sample, and airborne samples are excluded

#### Scenario: Inspect an object without feet

- **WHEN** an artist bakes a chest opening or a flying actor without a planted interval
- **THEN** the artist can inspect silhouettes, attachments and timing and export the frames without a stride estimate

### Requirement: Isolate an authored spatial visibility group

In the 3D edit viewport, authors SHALL be able to solo the resolved visibility group of a selected drawable across hierarchy branches. Isolation SHALL respect manual visibility and locks. It SHALL affect only the editing view. Standard selection, prefab overrides, validation and saving SHALL continue to use the complete document.

#### Scenario: Two buildings share a prefab

- **WHEN** the author isolates a chair whose group includes a table in a different branch of the same building, and a second building repeats both local part names
- **THEN** the chair and table in the selected occurrence can be framed and picked together, and the second building contributes neither geometry nor pick targets
- **AND** ancestors still position the visible members, a hidden lamp stays hidden and a locked member stays locked

#### Scenario: Edit a placement with other groups out of view

- **WHEN** an author opens an isolated group with a shared model and an unrelated remote model, edits a local override, saves its document and enters Play
- **THEN** the edit view requests the shared model once and skips fresh display requests solely for the unrelated group
- **AND** Play sees the complete scene with the edited occurrence, and saving preserves unrelated pending edits and references outside the group

#### Scenario: Follow a changed group

- **WHEN** a member changes its group and the author undoes the edit
- **THEN** viewport display and picking follow the effective membership in both directions
- **AND** leaving isolation or removing the group restores the surviving manual visibility settings without a document edit or an extra undo step

### Requirement: Paint and erase terrain foliage density

The terrain tool SHALL let authors paint density toward a chosen value, erase toward zero and preview seed-based placement on the selected tile. A completed stroke SHALL write one reversible change to the shared terrain source. Density edits SHALL preserve heights and vertex colors.

#### Scenario: Paint a cropped tile under a transformed parent

- **WHEN** an author paints a strip on a rotated tile, crosses a gap and releases on the tile
- **THEN** the preview respects the tile bounds and stroke breaks, and reopened placements match the preview for the same seed and spacing
- **AND** other uses of the terrain reflect the same source samples in their own transforms

#### Scenario: Erase and undo

- **WHEN** the author erases a patch, undoes it, then cancels another stroke
- **THEN** the original coverage returns, including across the shared edge, and only the committed stroke contributed to history
- **AND** a stroke that changes no samples adds no edit or empty mask to the file

### Requirement: Inspect a selection of spatial collision recipes

The editor SHALL offer a combined review for selected spatial collision recipes. Authors SHALL be able to inspect each recipe's geometry, destination and conflicts, adjust its placement inputs and accept the resulting set as one history entry.

#### Scenario: Correct one recipe before applying

- **WHEN** an author selects two placed recipes and one new recipe, sets its destination and resolves a renamed part using the existing remap operation
- **THEN** the updated review shows the affected bodies and the resulting geometry for each selection before any document changes
- **AND** dismissing the review leaves the original placements intact and accepting it once produces one undoable change

### Requirement: Review one lighting bake in the spatial viewport

An author SHALL be able to choose stationary contributors for one directional light or probe volume, run a bake, compare the result with the current view and save the reviewed output. The editor SHALL disclose the affected target, inputs and output location. Preview and cancellation SHALL leave the project and running game intact.

#### Scenario: Review and use the saved result

- **WHEN** an author previews a baked field, toggles it off and on, accepts it and reopens the saved output
- **THEN** the editor offers assignment of a saved directional field to the light, or shows the saved probe path and its registration name
- **AND** using the saved bytes in the normal game reproduces the reviewed lighting for the same scene and view

#### Scenario: Keep a field after undoing its assignment

- **WHEN** an author saves a new directional field, assigns it to a light and undoes that assignment
- **THEN** the original light binding returns and the newly saved field remains available as an asset

#### Scenario: Cancel or supersede an attempt

- **WHEN** a bake is cancelled, its scene closes, or a contributing model changes before acceptance
- **THEN** a late result cannot replace the current preview or previously accepted output
- **AND** if the author tries to save a stale review, the editor identifies the changed input and offers a fresh bake
