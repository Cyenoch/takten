# Spec Delta

## ADDED Requirements

### Requirement: Authoritative effect compositions

A versioned `.vfx.json` asset SHALL own a finite sequence of uniquely identified layers in one coordinate space. A planar layer references a registered particle recipe or a particle file. Spatial layers reference a rigid model, a textured plane or a billboard. The source SHALL store timing, placement and supported visual keys independently of the reusable assets.

#### Scenario: A shared recipe in two layers

- **WHEN** an author reorders layers, changes one start time and edits a shared particle recipe at its source
- **THEN** both layers see the recipe edit, only the selected layer changes time and both keep their original identifiers through save and reopen

#### Scenario: Move an asset with consumers

- **WHEN** an author renames a referenced file and undoes the operation
- **THEN** usages and composition references follow both changes and registered recipe names remain bound to their code definitions

### Requirement: Validate the complete effect before playback

The tools SHALL locate invalid content by document, layer and field. Checks SHALL cover version, unique IDs, source type and availability, finite times, placement bounds, expanded work, compatible material channels and resolvable dependencies. Failed edits and failed replacements SHALL preserve the last accepted generation.

#### Scenario: A later layer is invalid

- **WHEN** the last layer has a duplicate ID, a missing registered recipe, an unknown model slot, invalid keys, an unbounded child or an excessive copy count
- **THEN** checking and preview identify the failing reference or value before any earlier layer of that candidate can appear

#### Scenario: Dependency replacement races

- **WHEN** a new edit fails while a previous texture load is still pending and that older load then finishes
- **THEN** the last complete generation stays visible, the current failure remains identifiable and the late result cannot overwrite current content
