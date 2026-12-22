## ADDED Requirements

### Requirement: Initialize editable administration source

`takten admin init` SHALL add a single self-contained `admin/` directory to a Takten project. It SHALL include the editable official web application, project API source, a local sample host and instructions for mounting the real service. It SHALL preserve existing project files, configuration and dependency state and report concrete next steps.

#### Scenario: Start from a new or existing game

- **WHEN** a developer runs the installed CLI in a project created with `takten new` or an existing game with its own server
- **THEN** the developer can follow the printed steps to install the starter's pinned dependencies, open a local sample player and complete a ticketed credit
- **AND** creating the starter alone neither enables admin routes in the game server nor edits the game's manifest, configuration or lockfile

#### Scenario: Protect an edited console

- **WHEN** the developer edits a copied page, then runs initialization again
- **THEN** the command exits unsuccessfully, identifies the occupied destination and preserves every existing file including the edited page

#### Scenario: Fail safely before handing over the starter

- **WHEN** the destination is a symlink, the directory becomes occupied during creation or a required template file cannot be written
- **THEN** the command fails with the affected path, cleans only its own staging files and leaves no partially installed starter or writes outside the project

### Requirement: Export the project API independently

`takten admin export` SHALL build a local installable package from the project's current admin API source and manifest. The command SHALL identify the resulting package name, version and artifact path. It SHALL run independently of the console, live game services, credentials and publishing access.

#### Scenario: Export without a web application

- **WHEN** a project retains only its admin API source and required build dependencies and runs the export command
- **THEN** the command produces a local package containing the client, declarations and OpenAPI document without starting a server, requiring a UI framework or contacting a package publisher

#### Scenario: Report a failed export

- **GIVEN** a previously usable package and a contract containing an illegal server import, unsupported endpoint or type error
- **WHEN** the developer runs export again
- **THEN** the command exits unsuccessfully with a source location or endpoint and cause, preserves the previous artifact and reports no successful export

#### Scenario: Discover the commands from a packaged CLI

- **WHEN** a developer requests the installed CLI's admin command help and runs the documented initialization and export workflow
- **THEN** the advertised commands work from the distributed CLI and identify missing project or API inputs with actionable diagnostics
