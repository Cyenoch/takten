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
