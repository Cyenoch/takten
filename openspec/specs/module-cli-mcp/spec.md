# CLI, MCP & Agent-Native Tooling

## Purpose

The CLI and MCP expose the same project operations and structured diagnostics that the editor uses. Automation uses commands with stable schemas and explicit outcomes.

`@takten/cli` owns CLI and MCP entry points. `@takten/session` owns live project access and `@takten/commands` owns edit operations.

- Scaffold, develop, check, build, open the editor, run a game, replay and operate local services.
- Inspect components, presets, assets and documents. Validate and apply edits individually or as transactions.
- Request playtest input, bounded stepping, state, screenshots and logs. Record and replay headless runs through the CLI.

## Requirements

### Requirement: Shared commands and diagnostics

Share one command registry and session authority for editor, CLI and MCP mutations. The system SHALL decode each command at the session boundary and report contextual errors and keep stdout machine-readable in JSON and protocol modes. A failed invocation returns failure and leaves project data unchanged by that operation.

#### Scenario: Shared commands and diagnostics

- **WHEN** the same valid edit is submitted through editor, CLI and MCP, followed by an invalid batch
- **THEN** The valid edit produces the same canonical document through each interface. The invalid batch changes neither the saved document nor history.

#### Scenario: Shared commands and diagnostics case 2

- **WHEN** a test will check a project with a type error, broken reference and asset overage
- **THEN** Structured diagnostics identify each distinct failure with a location or asset. Invalid CLI file arguments return a nonzero exit with a concise diagnostic.

### Requirement: Authenticated and bounded sessions

Discover and reuse a live session only after validating address, project identity and authentication. The system SHALL serialize competing session starts and edits and keep reads and tool outputs bounded and allow cancellation. The system SHALL release subprocesses, temporary session data and transports on interruption.

#### Scenario: Authenticated and bounded sessions

- **WHEN** A second client attempts to reuse a session with invalid project identity or authentication
- **THEN** The session rejects the request. An interrupted authorized session releases its child processes and transports.

### Requirement: Generated and validated tool contracts

The system SHALL generate command and component references, defaults, constraints and machine-readable schemas from the registered definitions and expose detailed schemas on demand. The system SHALL keep schemas finite, consistent with decoders and capable of reporting invalid paths.

#### Scenario: Generated and validated tool contracts

- **WHEN** a registered field is added and the reference and MCP schemas are generated
- **THEN** The output includes the field description, default and bounds. The index links resolve and MCP responses satisfy their published schemas.

### Requirement: Scoped extensions and scripted playtest

Represent runtime, build and editor extensions through their owning plugin contracts. The system SHALL use Effect scopes for tool resources, and scope route, command and listener registrations to a plugin instance and separate build/tool imports from runtime entry points.

#### Scenario: Scoped extensions and scripted playtest

- **WHEN** a caller loops over bounded `run_frames` and `run_entities` calls and evaluates its own playtest predicate
- **THEN** The caller stops when the predicate is true or its budget expires. On success it captures a screenshot with `run_picture`. In either case it ends the run with `run_close`, which releases the run's resources.

#### Scenario: Project plugin reload

- **WHEN** a project plugin is reloaded repeatedly and the session then shuts down
- **THEN** Each reload leaves one active registration. Shutdown removes that registration.

### Requirement: CLI recording and replay

The CLI SHALL write a recording when a headless run requests `--record` and verify that artifact through the replay command.

#### Scenario: Replay a CLI recording

- **WHEN** `takten run --steps 120 --record <file>` writes a headless run recording in the fixture project and `takten replay <file>` replays that artifact against the same project and build inputs
- **THEN** The replay reproduces the recorded state hash checkpoints without divergence.

### Requirement: Local CLI workspace binary

`@takten/cli` SHALL expose the `takten` executable binary via its `bin` manifest entry with a Bun shebang, and workspace or linked projects declaring `@takten/cli` SHALL resolve `node_modules/.bin/takten` locally with Bun.

#### Scenario: Linked project invokes takten from local bin

- **GIVEN** a project declaring `@takten/cli` via workspace or local `link:` dependency
- **WHEN** the project installs dependencies and invokes `node_modules/.bin/takten --help`
- **THEN** the binary executes locally with exit code 0 without querying a remote package registry.

### Requirement: Stale generated type detection

`takten types --check` and `takten check --frozen` SHALL detect out-of-date `.takten/` generated files against current source inputs and emit an actionable `types` error naming changed inputs and `takten types`.

#### Scenario: Detect stale generated types before cryptic typecheck failures

- **GIVEN** a project whose `.takten/` files were generated before a CSV table or message catalog changed
- **WHEN** `takten types --check` or `takten check --frozen` runs
- **THEN** the command fails with an actionable `types` error naming the changed input(s) and instructing the user to run `takten types`.

### Requirement: Structured check output and scene reporting

`takten check` SHALL group plain-text diagnostics by severity with summary counts, support `--ignore-unused-assets` and `@takten/build/audit` unused-asset rules, and report skipped scene checks only when a `bundle` error prevented them.

#### Scenario: Separate severities, filter ignored unused assets, and report scene checks truthfully

- **GIVEN** a project with errors, warnings, and unused assets matching ignore globs configured in `@takten/build/audit` or `--ignore-unused-assets`
- **WHEN** `takten check` runs and builds succeed even with bundle warnings
- **THEN** ignored unused assets are omitted, remaining unreferenced assets are reported at `info` severity, output groups `Errors`, `Warnings`, and `Info` with a summary count line, and no false "scenes were not checked" notice is emitted.

### Requirement: Scripted CLI screenshot automation driver

`takten screenshot` SHALL accept a TypeScript/JavaScript scenario script (`<script.ts>` or `--script <script.ts>`) validated before launching a WebView, and `PlayedGame` MUST provide bounded conditional waiting (`waitUntil`, `waitForText`, `waitForFocus`, `waitForScene`) and path-contained `shot(relativeOutPath)` captures. Execution MUST release all WebView, route, and server resources via Effect `Scope` even when a wait, assertion, or capture fails.

#### Scenario: Drive UI and gameplay inputs with conditional waits and contained shots

- **GIVEN** a project with interactive UI and scene transitions and a TypeScript scenario using `defineScreenshotScenario` with `waitForText`, `waitForFocus`, `waitForScene`, `waitUntil`, `uiClick`, `frames`, and `shot`
- **WHEN** `takten screenshot <script.ts>` (or `takten screenshot [dir] --script <script.ts> --out <final.png>`) runs
- **THEN** the scenario executes deterministically against `PlayedGame`, writes contained checkpoint PNGs under the output root, reports every captured screenshot path, and closes all WebView and server resources cleanly.

#### Scenario: Reject invalid scripts, traversal/symlink escapes, and expired waitUntil budgets with Scope cleanup

- **GIVEN** a missing or invalid scenario module, a `shot(...)` path attempting `..` traversal, absolute path, NUL byte, or symlink escape, or a `waitUntil` condition that never becomes true within `maxSteps`
- **WHEN** `takten screenshot` or `captureScreenshot` runs
- **THEN** invalid script paths fail with usage diagnostics before launching a WebView, symlink/traversal escapes fail before writing outside the output directory, expired `waitUntil` throws a diagnostic naming `label`, elapsed steps, current scene, and UI summary, and all WebView and server resources are released cleanly via Effect `Scope`.
