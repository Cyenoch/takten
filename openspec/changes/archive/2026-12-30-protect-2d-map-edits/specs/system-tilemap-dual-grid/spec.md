# Spec Delta

## ADDED Requirements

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
