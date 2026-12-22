# Spec Delta

## ADDED Requirements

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
