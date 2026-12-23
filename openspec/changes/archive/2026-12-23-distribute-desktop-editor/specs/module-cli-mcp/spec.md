## ADDED Requirements

### Requirement: Native editor distribution

The installed CLI SHALL start the desktop launcher by default, forward explicit project paths and use the browser for --web or an explicit --port. It SHALL verify the platform bundle against digests shipped with its own version before executing it.

#### Scenario: Launch outside a project

- **WHEN** a user runs takten editor without a path
- **THEN** the launcher opens and can load templates from the installed CLI

#### Scenario: Open a project offline

- **WHEN** a matching verified bundle is cached and the user supplies a directory
- **THEN** the desktop shell receives the absolute directory and the installed editor service without a network request

#### Scenario: Corrupt download

- **WHEN** an archive differs from the packaged digest
- **THEN** the command reports an error and leaves the executable cache unpublished

#### Scenario: Browser automation

- **WHEN** the caller supplies --web or --port
- **THEN** the browser editor serves the given project or current directory without fetching desktop assets
