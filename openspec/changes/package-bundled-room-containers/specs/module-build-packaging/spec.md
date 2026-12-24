# Spec Delta

## ADDED Requirements

### Requirement: Manifest-bound bundled room container export

An opted-in bundled JavaScript server build SHALL publish a self-contained Docker context with its server manifest, named script, complete runtime file inventory, Dockerfile, ignore rules, runtime configuration reference and generic stop settings. Every payload SHALL be attributable to one saved revision with a canonical relative path, exact size and digest.

#### Scenario: Rebuild a spatial server

- **WHEN** the same saved project with a migration, authored scenes, navigation and a WASM solver is exported twice
- **THEN** the two contexts agree byte for byte, the entry command names the manifest script, each runtime file is accounted for once and the migration and physical identities match the ordinary server release
- **AND** totals include the templates and manifest separately from the runtime payload

#### Scenario: Refuse an incomplete or unsafe context

- **WHEN** a runtime file is absent, changed, duplicated, linked outside staging or dependent on a workspace install, or a generation is cancelled while publishing
- **THEN** the export fails with dependency or cancellation context, releases its staging resources and preserves the previous complete output

### Requirement: Isolated non-root room image

The generated image SHALL run the declared script with a pinned Bun runtime as a non-root user. It SHALL contain only the allowed runtime closure and permit cold room creation without workspace files, preloaded caches, automatic package installation or outbound downloads. Secret values and deployment-specific routing SHALL stay outside the generated context.

#### Scenario: Create the first room from a clean image

- **WHEN** a clean runtime receives its configured environment and a writable data mount, then admits two authenticated clients
- **THEN** the process runs with a nonzero user ID, the first room resolves the expected collision, navigation and solver data, and the first committed step agrees with the same server bundle outside the image
- **AND** the image contains no project checkout, dependency tree, development key, private map or client-only asset

#### Scenario: Detect a bad mount or missing configuration

- **WHEN** the runtime lacks a required secret or cannot write the configured database location
- **THEN** startup fails before admission with the failing setting or path and no credential disclosure

### Requirement: Container health and bounded stop contract

The generated health probe SHALL observe liveness at the effective port. The container SHALL deliver SIGTERM to the server process and provide a stop allowance covering the documented drain, settlement and cleanup budgets. Readiness SHALL be observed independently of liveness.

#### Scenario: Drain an active image

- **WHEN** a running image receives SIGTERM during a match on a nondefault port
- **THEN** readiness becomes unavailable while the liveness probe succeeds, new matches are refused and the active room can finish
- **AND** the committed result survives restart, the process exits within its allowance and the previous listener is released

#### Scenario: Exceed a settlement deadline

- **WHEN** a persistence operation cannot finish inside its settlement budget
- **THEN** the owner reports a timed-out settlement within the stop allowance and the qualification record cannot indicate a clean shutdown
