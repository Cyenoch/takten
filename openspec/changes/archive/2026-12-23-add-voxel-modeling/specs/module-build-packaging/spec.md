# Spec Delta

## ADDED Requirements

### Requirement: Voxel source delivery

Spatial builds SHALL resolve an authored voxel path as one ordinary model with its generated resources under the same package and access rules. Development, check, preview and release SHALL evaluate the selected snapshot and the source's delivery profile. Output names SHALL satisfy target file rules. The package report SHALL attribute each resource and its bytes to the source.

#### Scenario: Same deliverable through both routes

- **WHEN** the same source and settings are exported as GLB and built directly twice with the same pinned tools
- **THEN** geometry, selectors, pivot, paint and sampler behavior agree after model import, repeated builds yield identical resource hashes and each target resolves the original logical path

#### Scenario: Subpackage and filename conflict

- **WHEN** a voxel prop lives in a mini-game subpackage beside a GLB with the same base name
- **THEN** each has a distinct descriptor and resource closure, access respects the subpackage boundary and a physical output collision names the conflicting sources before publication

#### Scenario: Session and release differ

- **WHEN** an accepted session edit changes the model budget while the saved revision still uses exact geometry
- **THEN** the session preview and interactive build use the edited profile, the frozen build uses saved data, and saving the reviewed edit brings the outputs into agreement

### Requirement: Voxel build isolation and recovery

A game SHALL consume only prepared model data from a voxel asset. A target with spatial rendering disabled SHALL omit voxel payloads and diagnose selected spatial references. Missing conversion support, failed budgets, cancellation and invalid output SHALL prevent publication of the affected candidate and identify its origin.

#### Scenario: Reference on a planar target

- **WHEN** a project has an unused voxel source and builds its planar variant, then selects the prop in that variant
- **THEN** the first package excludes the source, model data and compiler, and the second build identifies the target, consumer and required capability

#### Scenario: Conversion unavailable

- **WHEN** a project contains a voxel source for a spatial build and its model importer is missing
- **THEN** checking and building identify the file and required registration before raw authoring data can ship

#### Scenario: A replacement fails or finishes late

- **WHEN** the selected revision fails its triangle limit while an older generation finishes in the background
- **THEN** the build reports the failed limit, live consumers retain their last verified generation and a later valid replacement updates the descriptor and its private parts together

### Requirement: Integrated voxel tooling with bounded startup

The built-in model configuration SHALL activate a single voxel format and its commands across discovery, project scans, generated authoring metadata, sessions and builds. Tool packaging SHALL make the functionality available in an installed consumer. Opening an unrelated project SHALL avoid starting voxel workers or loading the full modeling view.

#### Scenario: Use packaged tools

- **WHEN** a clean consumer opens a project with model support, creates a voxel asset, changes it in an unsaved session and reloads the authoring configuration
- **THEN** the selected revision and active commands agree across tools, one importer handles the asset and the game dependency graph excludes modeling and encoding tools
