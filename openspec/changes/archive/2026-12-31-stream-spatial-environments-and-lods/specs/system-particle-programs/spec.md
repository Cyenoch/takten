# Spec Delta

## ADDED Requirements

### Requirement: Prepare spatial particle outputs before playback

A declared particle variant SHALL prepare its selected program, attribute bindings and all requested output paths without creating a live play. Preparation SHALL preserve seeds, clocks, events, history and admission capacity. Evidence SHALL identify the selected execution profile and output revisions and expire when a dependency or execution device changes.

#### Scenario: Prime a shared program with several outputs

- **WHEN** a project prepares a dormant program with mesh and ribbon outputs, then starts it normally under two opposing cameras
- **THEN** preparation accounts for its resources without spending live slots or triggering motion, queries or cues, both output paths are ready at first use and the first admitted sample matches a clean run at the same seed and tick
- **AND** both cameras consume the single play's rows and admission costs under their normal view-local ordering

#### Scenario: Replace an output while preparing

- **WHEN** an output changes material while a program is being prepared and the obsolete work completes after the new binding
- **THEN** only the current program and material combination can supply readiness, the retired combination releases its resources and existing plays keep their valid clocks and samples
