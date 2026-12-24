# Spec Delta

## ADDED Requirements

### Requirement: Explicit room container build selection

The CLI SHALL expose `takten build --target server --room-container` and MCP SHALL expose `build_room_container` for the current project. Both SHALL use the saved release revision, output ownership checks and the same server export operation. The command help and machine schemas SHALL state the supported target and incompatible options.

#### Scenario: Select an export through either tool

- **WHEN** an authorized developer requests the same saved revision through CLI and MCP while the editor holds newer unsaved changes
- **THEN** both return the saved revision and matching server and context identities, the editor's changes stay private and the managed output contains all documented files
- **AND** CLI output selection respects the existing destination ownership checks

#### Scenario: Refuse an invalid selection

- **WHEN** a caller combines the export with AOT, selects any other target, supplies an unavailable saved revision, requests session inputs or lacks a configured bundled entry
- **THEN** the tool reports the offending option, revision or entry, returns failure and leaves the previous publication intact

#### Scenario: Build without opting in

- **WHEN** an author runs an ordinary server build and then requests the existing standalone executable build
- **THEN** the first produces the standard JavaScript server and manifest, the second names its platform executable and neither emits container templates

### Requirement: Bounded room export evidence

CLI and MCP SHALL return a bounded export receipt identifying the saved revision, target, build ID, script, context, runtime and release totals, template paths, pinned image and migration count. Failures SHALL identify the broken dependency or setting. The export SHALL publish files only and distinguish image qualification from generation.

#### Scenario: Inspect a successful export without a container service

- **WHEN** the project exports a valid context on a machine without a running Docker service
- **THEN** the command succeeds, human and machine output identify the context and report export only, and no image build, registry push or deployment is initiated

#### Scenario: Diagnose a missing dependency

- **WHEN** a required solver binding has no matching file in the release
- **THEN** CLI JSON and MCP report the same failed target and dependency, return no success receipt and expose no runtime credential values
