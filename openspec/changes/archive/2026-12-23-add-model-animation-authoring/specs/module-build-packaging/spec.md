# Spec Delta

## ADDED Requirements

### Requirement: Linked model generation

The build SHALL prepare each model, motion document, affected game clips and selector checks from one resolved snapshot. It SHALL keep the model's logical path, include motion and compiler inputs in invalidation and publish a complete compatible generation. Supplied GLBs and static models without motion SHALL use their ordinary delivery route.

#### Scenario: Edit, cache and reload

- **WHEN** an artist edits an unsaved key, compares the saved version, saves and rebuilds with a warm cache
- **THEN** both previews and the build resolve their selected revisions, the accepted change replaces the affected resources together and a repeated build reproduces the same content

#### Scenario: Rename and reject stale selectors

- **WHEN** a model is renamed through the asset operation and later a take used by a prefab's secondary playhead is removed
- **THEN** the motion and game references follow the rename and the invalid removal identifies the prefab, placement and missing selector before publication

#### Scenario: Host or generation failure

- **WHEN** binding, validation, cancellation or replacement fails with a character visible
- **THEN** the last complete pose and associated resources stay usable and older completions cannot overwrite newer work

### Requirement: Portable and gameplay animation delivery

Portable exports SHALL retain playable visual takes and report game-only metadata separately. Builds SHALL package model resources and deterministic gameplay data under their users' access rules, include gameplay-affecting curves and events in recording identity, and exclude editable motion documents, editor code and platform-specific authoring dependencies.

#### Scenario: Headless and visual consumers

- **WHEN** a headless game loads a model-backed state machine and a spatial game loads the same action
- **THEN** their completed-step events and socket samples agree, the headless path requires no visual decoder or device and the spatial game additionally renders the expected deformation

#### Scenario: Target and package boundaries

- **WHEN** a character lives in a mini-game subpackage and a consumer in another package references a dependent track
- **THEN** the build reports the dependency and charges its bytes to the correct owner or identifies an invalid cross-package edge before publishing

#### Scenario: Replay compatibility

- **WHEN** a gameplay curve, mask, marker or root policy changes while a recording targets an earlier generation
- **THEN** the compatibility check identifies the changed content before mixing recorded steps with new behavior
