# Spec Delta

## ADDED Requirements

### Requirement: A playable authoring example from project creation

The default game scaffold SHALL demonstrate an editable layout, a reusable prefab and a registered TypeScript scene whose system consumes authored initial values. It SHALL provide the project commands and real source paths needed to validate, run and edit the example. More specialized templates SHALL document the same conventions for the features they use.

#### Scenario: Change the starter from two entry points

- **WHEN** an author creates the default project, moves one instance in the Editor, saves, then uses the documented CLI command to change a field on another instance
- **THEN** the project check passes, both edits appear in the first playable scene, and its lifecycle and system run once per expected entry and step respectively.

#### Scenario: Rebuild generated files

- **WHEN** an author regenerates the default project's derived files from a clean checkout twice
- **THEN** the second generation produces the same content, the authored layout and TypeScript files retain the changes, and a fixed-seed run yields the same hashes.

### Requirement: Project-aware authoring reference

The project reference for humans and agents SHALL identify source ownership, registered components, available commands, supported play targets and the validation route from current project definitions. It SHALL distinguish project extensions from engine defaults and explain how to refresh stale derived outputs.

#### Scenario: Discover a custom component and a data kind

- **WHEN** a project exports a new component and registers a custom asset kind and command
- **THEN** its refreshed reference identifies the declaring source, valid fields, editable asset and command schema, and the command in the example passes preflight.

#### Scenario: Use a project with different capabilities

- **WHEN** an agent inspects a minimal project with no tables, optional asset plugin or explicit authoring entry
- **THEN** the project view lists only available actions, gives a working scene edit and run path, and identifies missing registrations for unavailable actions.
