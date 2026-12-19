## ADDED Requirements

### Requirement: Ahead-of-time server executables

Server, API, and game-server targets SHALL support an opt-in ahead-of-time build (`takten build --aot`) that compiles the bundled server entry into a standalone executable for the build platform. The default server build SHALL remain the JavaScript bundle and manifest.

#### Scenario: Build and run a standalone server executable

- **GIVEN** a project with a server target and a `.env` file in its working directory
- **WHEN** the project is built with `takten build --target server --aot`
- **THEN** the output directory contains the platform executable (`server`, or `server.exe` on Windows)
- **AND** `server.json` names it in `script`, records `aot: true`, and records `platform` as the build platform and architecture
- **AND** running the executable starts the server, answers its HTTP routes, and loads values from `.env`

#### Scenario: Default server build stays a JavaScript bundle

- **GIVEN** a project with a server target
- **WHEN** the project is built without `--aot`
- **THEN** the output directory contains `server.js` and a `server.json` without an `aot` field, and no native executable is emitted

#### Scenario: Reject AOT for a client target

- **GIVEN** a project with a web target
- **WHEN** `takten build --target web --aot` runs
- **THEN** the command exits with the CLI usage exit code and reports that `--aot` is only valid for server, API, or game-server targets

#### Scenario: AOT compilation failure leaves no partial artifact

- **GIVEN** a server entry that the AOT compiler rejects
- **WHEN** `takten build --target server --aot` runs
- **THEN** the build fails with diagnostics mapped to the project source file, line, and column rather than a deleted staging path
- **AND** it does not replace the previous output with a partial executable or manifest
