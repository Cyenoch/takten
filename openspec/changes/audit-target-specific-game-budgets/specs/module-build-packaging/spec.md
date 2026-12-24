# Spec Delta

## MODIFIED Requirements

### Requirement: Package metrics and host limits

The system SHALL track project budgets separately from hard host limits and report actual code, assets, subpackage sizes and largest contributors per target and source revision. It SHALL validate preload rules against declared packages, initialize host prerequisites before the game, select WebGL2 for mini games and make host-specific performance flags opt-in until device verification.

#### Scenario: Portable target builds

- **WHEN** a test will build the same project for every declared target and inspect each dependency graph
- **THEN** An indirect server import, dynamic evaluation or undeclared preload package fails with source context.

#### Scenario: Reach a main-package boundary

- **WHEN** a main package reaches 85% of its applicable hard limit, exactly equals it and then exceeds it by one byte
- **THEN** the report identifies the five largest contributing files or all if fewer, equality passes the hard limit and the extra byte produces an error with target, package, used and allowed bytes
- **AND** a project budget overage within the hard limit retains its own warning and a failed candidate preserves the prior release

#### Scenario: Build one revision for three targets

- **WHEN** a project builds Web, WeChat and Douyin with different local assignments and repeats the builds with pinned inputs
- **THEN** every file appears once in its target inventory, package totals reconcile exactly with release bytes, and each target reproduces its own outputs
- **AND** a single-package Douyin build uses its configured main override or the effective total limit

## ADDED Requirements

### Requirement: Target feature and dependency audit

Offline audit SHALL identify selected features by dimension, required inputs, provider resolution, reachable imports, package placement and simulation fingerprint. Missing inputs, duplicate providers, cycles, conflicts and incompatible selections SHALL identify the target and originating declaration. Reports SHALL distinguish declared capability from measured host support.

#### Scenario: Compare four small games

- **WHEN** planar, physics-only headless, spatial viewer and mixed games are audited repeatedly without devices
- **THEN** the planar game excludes spatial modules and storage, the viewer omits the solver and the matching headless and mixed simulations share their solver identity and fingerprint
- **AND** configuration opens no canvas, sound device or solver, and an untested host stays identified as unverified

#### Scenario: Resolve an invalid graph

- **WHEN** a project selects a missing service, conflicting providers, a cycle or an undeclared preload
- **THEN** the failed feature, dimension, source path, dependency chain and corrective requirement are available before release publication

### Requirement: Audit actual solver placement

The report SHALL reconcile each imported solver key with its physical file, compression and declared package per target. Duplicate payloads SHALL fail publication. Startup SHALL wait for the selected module and retain a single shared download and progress item per package across concurrent consumers.

#### Scenario: Duplicate or interrupt a solver package

- **WHEN** a candidate embeds a second copy of a locally packaged module and a corrected build later encounters an interrupted first download
- **THEN** the failed audit names both copies, the corrected release charges one binary and the surviving requests start once after host recovery with zero premature simulation steps
