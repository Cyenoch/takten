# Spec Delta

## ADDED Requirements

### Requirement: Author and pick bound scene parts

The spatial editor SHALL resolve a displayed hit to the current authored instance, part and domain. Nested overrides, preview, undo and redo SHALL agree with a fresh load. Art-only changes SHALL refresh the displayed plan in place. Changes to simulation layout or physical content SHALL require a compatible restart or reconstruction.

#### Scenario: Place and edit a nested mixed prefab

- **WHEN** an author places a collider with a model and a visual light, picks the light, overrides its color, undoes and redoes the edit, then reopens the document
- **THEN** the Inspector targets the same nested visual part, the pose and override match the running game and the simulation stays at the selected step

#### Scenario: A pick outlives its instance

- **WHEN** an author replaces a branch before a delayed pick completes and next edits the replacement collider
- **THEN** the old pick cannot select the new branch and the physical edit requires reconstruction before playback continues
