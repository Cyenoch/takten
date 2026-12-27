## ADDED Requirements

### Requirement: Reusable build outputs

A project script SHALL be able to reuse a complete set of named binary outputs across processes by declaring the stage, files and parameters that determine their bytes. The cache SHALL verify both input identity and output integrity before returning a hit.

#### Scenario: Repeat a bake after a file is touched

- **WHEN** two processes run the same stage in one project with identical file contents and parameters at different times
- **THEN** the second receives all the same bytes without running its generator, even if the source files have new timestamps

#### Scenario: Edit one stage

- **WHEN** the bytes or relative name of a declared file, an input parameter or a declared generator dependency changes
- **THEN** the affected stage regenerates and stages with unchanged inputs remain reusable

#### Scenario: Concurrent or interrupted work

- **WHEN** two callers request the same missing entry concurrently
- **THEN** one successful generator supplies both callers and a failed or interrupted generator leaves the entry available for a fresh attempt

#### Scenario: Damaged or misplaced cache data

- **WHEN** a cached output is truncated, modified or replaced by a valid entry for another input
- **THEN** the next bake regenerates the complete set and subsequent requests can reuse it

#### Scenario: Import a published field from a frozen build

- **WHEN** a project imports a generated binary field with `type: "bytes"` and the builder captures or reuses that module
- **THEN** authoring, browser and headless bundles receive the same bytes as a direct import, including embedded zeroes and bytes outside UTF-8
- **AND** replacing the source after capture cannot change the field in a build using those captured inputs

### Requirement: Shared spatial navigation bakes

The build SHALL reuse spatial navigation per map across project scripts, generated types, tests and client and server builds. Reuse SHALL depend on the resolved walkable input, map recipe, compiler implementation and dependencies. Cache state MUST stay outside game packages and replay identity.

#### Scenario: Validate a previously baked map

- **WHEN** a generated map is requested again under another key or after a visual or collision material edit
- **THEN** the same surface and digest are reused and invalid scene references or duplicate map keys still fail

#### Scenario: Change selected collision or map rules

- **WHEN** selected geometry changes under a stable catalog index, a prefab moves, the agent profile, bounds, links or areas change, or the compiler changes
- **THEN** each affected map is baked from the new inputs and its bytes match a clean build

#### Scenario: Inspect a portable build

- **WHEN** the project runs a browser preview or builds for a game host
- **THEN** browser-side editing can bake from in-memory documents and the game receives only its selected runtime map data and query code

#### Scenario: Capture a staged project

- **WHEN** a tool opens a temporary project with an explicit owning project for its bakes
- **THEN** Play uses the staged inputs and publishes reusable intermediates under that owner, while generated modules stay in the private snapshot
- **AND** only the calling tool can select the cache owner, which must be an existing project root

### Requirement: Large scene module generation

Generated scene modules SHALL expose the compiled data and exact scene keys without requiring TypeScript to infer every entity literal. A failed Web renderer configuration probe SHALL be reported before Play emits a bundle.

#### Scenario: Reopen a large scene

- **WHEN** a project generates the TypeScript bindings for a scene with thousands of entities and a navigation map
- **THEN** type checking sees the documented file keys and scene type, and loading the module recovers the original entity order, fields and navigation data

#### Scenario: Failed renderer probe

- **WHEN** configuration fails before renderer selection completes
- **THEN** Play identifies the failing configuration and its source location instead of emitting a renderer configuration based on an incomplete probe
