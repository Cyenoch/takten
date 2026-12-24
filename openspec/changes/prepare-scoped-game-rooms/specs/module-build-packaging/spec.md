# Spec Delta

## ADDED Requirements

### Requirement: Frozen simulation inputs for room startup

A scene-backed room SHALL resolve its launch, names, prefabs, collision data, navigation and required files and solver modules from one selected build. Server preparation SHALL load simulation dependencies before admission, independently of display hardware, client package activation and the project working directory.

#### Scenario: Start from an isolated server artifact

- **WHEN** the same room starts in development and from the packaged server in a clean directory with its layout assigned to a client subpackage
- **THEN** both resolve the same scene, spawn identities, navigation probes and physical revision and yield identical simulation projections for the same seed and commands
- **AND** the server uses only declared simulation inputs and opens no display, client subpackage or audio device

#### Scenario: Warm a module and replace the project files

- **WHEN** a host warms the required module and the project changes the file at the same path before two rooms open
- **THEN** both rooms use the selected build's original module with isolated mutable state and a later build identifies the changed bytes

#### Scenario: Reject a missing simulation dependency

- **WHEN** a cold launch lacks a required map, file or matching solver module
- **THEN** startup identifies the logical dependency and build before exposing a playable room, and a server entry with no such dependency can still start
