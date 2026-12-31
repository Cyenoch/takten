# Spec Delta

## ADDED Requirements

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
