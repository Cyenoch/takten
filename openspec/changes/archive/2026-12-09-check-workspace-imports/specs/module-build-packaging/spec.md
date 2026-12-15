## ADDED Requirements

### Requirement: Workspace dependency declarations

The repository check SHALL reject a runtime import of another workspace package when the importing package does not declare it. A production source import MUST have a runtime dependency declaration.

#### Scenario: A linked package is available without a declaration

- **GIVEN** two workspace packages and a source file importing a sibling's exported subpath
- **WHEN** the importing manifest omits the sibling or declares it only as a development dependency and the workspace check runs
- **THEN** the check fails and identifies the importing file and missing declaration.
