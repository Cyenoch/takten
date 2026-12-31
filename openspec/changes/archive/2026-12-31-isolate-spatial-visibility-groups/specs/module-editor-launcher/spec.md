# Spec Delta

## ADDED Requirements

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
