## ADDED Requirements

### Requirement: Authored documents in server builds

Server, API, and game-server builds SHALL resolve `@project/documents` and `@project/prefabs` from the project's authored documents. The build SHALL generate these modules in memory when imported and SHALL include scenes assigned to client subpackages. Document references SHALL NOT cause the server build to package client asset files.

#### Scenario: Spawn a prefab during a server step

- **GIVEN** a server entry imports a shared system that spawns a prefab from the generated document module
- **WHEN** the server target builds and runs its first simulation step
- **THEN** the step spawns the prefab with its authored component values and the server artifact needs no generated source files on disk.

#### Scenario: Build an API entry independently of scene validity

- **GIVEN** the project has an invalid scene
- **WHEN** an API entry with no document imports is built
- **THEN** the scene does not affect the API build.
