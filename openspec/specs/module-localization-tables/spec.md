# Localization & Data Tables

## Purpose

Project message catalogs and typed tables provide validated design data across code, scene documents and target builds.

`@takten/i18n` owns catalogs and message formatting. `@takten/tables` owns table contracts and runtime lookups. `@takten/session` owns editing and saves.

- Locale switching, fallback, plurals, selects, parameterized messages and translator diagnostics.
- Typed CSV data, stable row IDs, cross-table references, localized columns and optional table packages.
- Atomic row and message key edits, reference inspection and generated TypeScript contracts.

## Requirements

### Requirement: Compiled message contracts and locale switching

The system SHALL derive message parameters from one parsed message contract. Check argument types across locales, code, scene fields and table references. The system SHALL compile messages ahead of time and keep raw ICU parsing and translator-only notes out of shipped bundles and load locale font subsets, release unused glyph resources and keep fallback deterministic.

#### Scenario: Compiled message contracts and locale switching case 1

- **WHEN** a test will break a message key or omit a required argument in a scene
- **THEN** Check reports the file, entity and field. Reject translations with incompatible parameter types and report missing glyphs and over-length messages with locale context.

#### Scenario: Compiled message contracts and locale switching case 2

- **WHEN** a test will switch repeatedly between locales with different scripts
- **THEN** Content and plural forms update, fonts fall back correctly and glyph storage does not grow without bound.

### Requirement: Typed table loading

The system SHALL decode CSV according to declared column types and validate uniqueness, ranges, references and required values and preserve stable primary keys independently of row order, and retain exact file and cell diagnostics. The system SHALL generate typed references and resolve values through `Tables`, including explicit load state for subpackages. Game code uses the generated contract entry point and the service instead of importing generated data modules directly.

#### Scenario: Typed table editing and loading

- **WHEN** a test will build a mini-game fixture and verify that output uses precompiled messages and contains only the initial table groups
- **THEN** Load an optional group and verify typed lookups before and after loading with distinct outcomes.

### Requirement: CSV editing and merge

The system SHALL validate CSV row shape, headers and escaping before decoding typed fields and use the same data-kind matcher for discovery, editing, external changes and builds. The system SHALL merge external table changes by stable row identity and report overlapping row edits and present large tables with virtualized rows and typed controls. The system SHALL present catalogs by namespace with side-by-side locales and message preview.

#### Scenario: Typed table editing and loading

- **WHEN** a test will build a mini-game fixture and verify that output uses precompiled messages and contains only the initial table groups
- **THEN** Load an optional group and verify typed lookups before and after loading with distinct outcomes.

### Requirement: Reference-safe mutations

The system SHALL route catalog and table mutations through a single edit session. Update statically known references atomically and validate the result before saving. Block a destructive change when the reference scanner cannot establish coverage, including unsupported source language, unreadable sources or unresolved dynamic values. Inspect references using one configured project snapshot, with closed provenance for supported expressions and contextual diagnostics for escapes.

#### Scenario: Reference-safe mutations

- **WHEN** a test will rename a key referenced by a scene, prefab and table
- **THEN** Rename a row referenced across tables. Each operation makes one atomic undoable change. Add an unresolved dynamic reference and verify deletion is refused without changing files.

### Requirement: Revision-scoped artifacts and replay compatibility

The system SHALL regenerate artifacts when input schemas or data change and discard stale asynchronous analysis and publish results only for the matching session revision. The system SHALL preserve unknown or unrelated source fields during scoped edits.

Validated table and catalog contents participate in replay compatibility. The system SHALL reject failed subpackage data validation before making loaded rows available.

#### Scenario: Revision-scoped artifacts and replay compatibility

- **WHEN** a test will build a mini-game fixture and verify that output uses precompiled messages and contains only the initial table groups
- **THEN** Load an optional group and verify typed lookups before and after loading with distinct outcomes.

### Requirement: Table prefab references

The build SHALL validate `col.asset("prefab")` against the project-relative paths of compiled prefabs. The editor SHALL offer these paths in the table asset picker. Valid runtime table values SHALL retain the same path used to select built prefab data for asset preparation and spawning. In development, prefab spawning SHALL check the target World’s owning App asset registry when one is present. Production spawning SHALL skip this check.

#### Scenario: Prepare the prefab selected by a row

- **GIVEN** a table cell references a project prefab with an authored texture
- **WHEN** the game reads the validated row and prepares and spawns the prefab from its built data
- **THEN** the texture is available and the entity has the prefab's authored values.

#### Scenario: Reject a missing prefab

- **GIVEN** a table cell references a missing prefab
- **WHEN** the project build validates the table
- **THEN** validation fails with the table file, cell and missing prefab path.

#### Scenario: Catch an unprepared prefab in development

- **GIVEN** a built prefab has an authored file that is still loading in the App's asset registry
- **WHEN** the game queues a prefab spawn in either of that App’s Worlds in development, passing either the App or `{ world }`
- **THEN** the call SHALL report the prefab and missing file before reserving any entity IDs.
