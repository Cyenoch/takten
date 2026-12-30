# Tilemap & Dual-Grid

## Purpose

`@takten/tilemap` owns tile sets, layers, cell edits, terrain rules, chunks and derived geometry. Physics owns colliders, rendering owns draw order, and navigation owns route queries. These consumers receive tile changes through explicit integration points.

## Requirements

### Requirement: Logical and display cells

The system SHALL separate authored logical cells from derived display cells. Dual-grid terrain evaluates neighbor masks with explicit boundary and missing-variant rules. The system SHALL resolve alternative tiles using stable seeds and ordering and preserve layer transforms, Y-sort origins and named collision, navigation and lighting metadata.

#### Scenario: Logical and display cells

- **WHEN** a test will paint and erase terrain across a chunk boundary
- **THEN** Incremental outputs match a full rebuild cell-for-cell, including edges, corners, variants and contours. Undo restores the serialized map bytes.

### Requirement: Incremental terrain and derived data

The system SHALL process tile edits through deterministic dirty regions and update all affected neighbors and chunks and use the same terrain evaluator for editor preview, full build and runtime edits. The system SHALL derive collision contours, occluders, navigation areas and visible tiles from the same committed state.

#### Scenario: Incremental terrain and derived data

- **WHEN** a test will remove a wall and query rendering, lighting, pathfinding and collision after the tile update phase
- **THEN** Restore a pre-edit snapshot and verify all queries return the original result and replay hashes agree.

#### Scenario: Live drawn bounds

- **WHEN** a committed edit adds a drawn cell outside a finite layer's current bounds, erases an outermost drawn cell, or a snapshot restores the layer's cells
- **THEN** `drawnBox` reflects the smallest rectangle containing the live drawn cells, or is `undefined` if no cells are drawn. Editor selection bounds follow this rectangle, and calling `limitToLayer` uses the current rectangle to set camera limits.

### Requirement: Chunk streaming and restoration

The system SHALL stream presentation chunks per view and determine simulation collision and occlusion coverage from authoritative focus components rather than a local camera. The system SHALL preserve continuity across adjacent chunks, including borders, holes and transformed layers. Restore edited cells and regenerate invalidated caches before queries.

#### Scenario: Chunk streaming and restoration

- **WHEN** a test will cross a streamed boundary repeatedly while running the same input with different local cameras
- **THEN** Collision remains continuous and hashes agree. A single-cell edit rebuilds only the affected neighborhood rather than every map chunk.

### Requirement: Map authoring and interoperability

The system SHALL expose palette search, brush, line, rectangle, fill, terrain and erase operations as atomic authoring edits and preserve stable custom metadata and expose import diagnostics for unsupported features. Document interoperability by format and supported capability.

#### Scenario: Map authoring and interoperability

- **WHEN** a test will paint and erase terrain across a chunk boundary
- **THEN** Incremental outputs match a full rebuild cell-for-cell, including edges, corners, variants and contours. Undo restores the serialized map bytes.

### Requirement: Presentation dual-grid layers

The system SHALL support read-only dual-grid display layers in the presentation world. Creating and destroying them SHALL leave simulation tile edits, colliders, and state hashes unchanged. Pixi SHALL render them using the owning presentation world's transforms.

#### Scenario: Decorative terrain in a rollback game

- **GIVEN** a game with simulation and presentation worlds
- **WHEN** a decorative dual-grid layer is spawned and later destroyed
- **THEN** Pixi draws the layer until it is destroyed and the simulation hash and tile edit count stay unchanged.

### Requirement: Presentation tilemap assets

The system SHALL spawn loaded and defined explicit-cell maps as read-only presentation tile layers under a common presentation root. Pixi SHALL apply the map layer offsets and draw order together with the spawn placement. Despawning the root SHALL remove all of its layers and leave simulation state and tile edits unchanged.

#### Scenario: Decorative map across the life of a scene

- **GIVEN** a tilemap asset with multiple authored layers and distinct offsets
- **WHEN** the map is spawned in the presentation world and its root is later despawned
- **THEN** Pixi draws all visible layers with their authored offsets and removes them after despawn, with the simulation hash and edit count unchanged throughout.

#### Scenario: Reloaded map asset

- **GIVEN** a presentation map already drawing a loaded asset
- **WHEN** an existing layer of that asset is replaced with updated cells or placement
- **THEN** its presentation entity draws the updated layer on the next frame.

### Requirement: Dual-grid masks from an atlas block

The system SHALL derive the 16 dual-grid mask tiles from an atlas block given its source, origin cell, tiles per row and the corner mask drawn at each position, and SHALL reject a layout that does not name every mask from 0 to 15 exactly once, reporting the offending position.

#### Scenario: Tiles follow the drawn layout

- **WHEN** a dual grid is built from a block of two rows of eight tiles at atlas cell (2, 5) whose order differs from mask order, and one logical cell is filled
- **THEN** each visual cell around it shows the atlas tile whose layout entry equals its corner mask

#### Scenario: Invalid layout

- **WHEN** a layout repeats a mask, has fewer than 16 entries or contains 16
- **THEN** the call fails and the message names the layout index and, for a repeat, the earlier index

### Requirement: Convert a seeded map preview to editable cells

A generator-backed map SHALL expose its generator, parameters, dependency identity, seed and preview extent. Direct painting SHALL be unavailable while rules own the cells. An explicit conversion SHALL replace the reviewed finite result with ordinary editable map data, preserving compatible layers, metadata and references as one undoable command.

#### Scenario: Paint a generated level

- **WHEN** an author previews a finite seeded map, converts it and paints a cell
- **THEN** the converted map matches the reviewed cells, the brush changes only its target, and undoing paint then conversion restores the exact original generator document.

#### Scenario: Prevent an incomplete conversion

- **WHEN** the requested map has no finite conversion extent, a rule is missing, a layer cannot be represented, or inputs changed since preview
- **THEN** the command reports the affected map and cause before changing any cells or history.

### Requirement: Editing rights on imported layers

Editor, CLI and MCP SHALL apply the same ownership check at preview and commit for paint, erase, fill, layer edits and bulk commands. An author SHALL be able to detach the resolved map as editable native content or explicitly create a local override.

#### Scenario: Paint a generated floor

- **WHEN** an author paints the first of two Tiled cells in a generated layer or erases an LDtk layer through a batch
- **THEN** the whole unauthorized operation fails before writing, names the owning file and layer, and offers both editing routes

#### Scenario: Detach and undo

- **WHEN** an author detaches a referenced map, edits a cell, regenerates the original, then undoes and redoes the conversion in a fresh revision
- **THEN** the detached copy stays independent, references follow the selected ownership and undo restores the original bindings without altering the external file

### Requirement: Durable map overrides

A local replacement or erasure SHALL retain its source identity, original value and intended result. Reimport SHALL preserve independent changes and require a resolution for incompatible edits or missing identities.

#### Scenario: Keep the edited cell

- **WHEN** an author replaces cell one of [1,2] with 2, regenerates types twice and changes only cell two upstream to 3
- **THEN** the effective cells progress from [2,2] to [2,3] and the original source receives no local writes

#### Scenario: Distinguish deletion from inheritance

- **WHEN** a local erasure meets an upstream replacement or a deleted source layer
- **THEN** the preview shows the previous, incoming and local values with map, layer and cell identity and waits for an explicit resolution

### Requirement: Finite terrain edits across extent changes

At the documented terrain commit boundary, visible cells, solid fixtures, light occluders and walkable cells SHALL agree with a fresh build of the same authored bounds, occupied layers and edits. Restore SHALL reproduce that agreement before the next query.

#### Scenario: Grow and remove a chunk

- **WHEN** a floor crosses a negative chunk boundary, a second layer supplies a wall and one layer is removed before clearing the last occupied chunk
- **THEN** each committed view matches a clean build, including surviving wall tests, shadow coverage, empty cells and any explicitly reserved bounds

#### Scenario: Restore across a resize

- **WHEN** the same final cells are reached by reversed edit order or replay after a checkpoint preceding expansion
- **THEN** render samples, collision probes, path costs and simulation hashes match the corresponding clean run

#### Scenario: Remove a contributor during update

- **WHEN** a deferred update command destroys a wall layer or removes its navigation component without painting a cell
- **THEN** the route opens in the same step and in the snapshot taken after it, and the physical wall remains only when the command removed just navigation

### Requirement: Reversible object painting and seeded scattering

Map tools SHALL preview multi-selection replacement, variant choice and seeded scattering against placement constraints. One accepted gesture SHALL keep manual edits and valid links during regeneration and undo.

#### Scenario: Scatter, replace and regenerate

- **WHEN** an author scatters chests outside a spawn zone, moves one manually and replaces a selected group with a compatible variant
- **THEN** the same seed repeats the placements without duplicates, the moved chest and links survive and one undo restores the selected group

#### Scenario: Race a batch operation

- **WHEN** an external reimport changes the target selection after preview
- **THEN** the entire stale batch is rejected with affected object identities and a fresh preview is available
