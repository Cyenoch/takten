# Spec Delta

## MODIFIED Requirements

### Requirement: Authoritative effect compositions

A versioned `.vfx.json` asset SHALL own uniquely identified layers in one coordinate space, a finite or sustained lifetime, parameters, event routes, timing, placement and visual keys. Planar layers can reference particle recipes or files. Spatial layers can use rigid models, textured planes and billboards. Both spaces SHALL support compatible programs, materials and baked layers with explicit source references.

#### Scenario: A shared recipe in two layers

- **WHEN** an author reorders layers, changes one start time and edits a shared particle recipe at its source
- **THEN** both layers see the recipe edit, only the selected layer changes time and both keep their original identifiers through save and reopen

#### Scenario: Move an asset with consumers

- **WHEN** an author renames a referenced file and undoes the operation
- **THEN** usages and composition references follow both changes and registered recipe names remain bound to their code definitions

#### Scenario: Upgrade an existing effect

- **WHEN** an author migrates a finite dust ring, a staggered rigid bloom and a composition with shared file and registered sources
- **THEN** the new sources preserve layer IDs, dependencies, timing, placement, seed behavior and sampled output, a second migration changes nothing and a failed migration leaves the affected batch intact

## ADDED Requirements

### Requirement: Reusable typed effect sources

An author SHALL be able to expose named inputs, defaults and bounds, reuse modules and material graphs, and bind values from instance parameters, events, curves and particle attributes. Each declaration SHALL have one editable owner. Serialized graphs SHALL identify nodes and ports independently of canvas layout. Generated output SHALL identify its originating revision and source paths.

#### Scenario: Edit an instance without forking its source

- **WHEN** two effects share a heat module and one overrides intensity, then the shared color curve is edited
- **THEN** both samples reflect the new color, the override remains local, and moving graph nodes without changing connections preserves the compiled behavior

#### Scenario: Diagnose a graph at its source

- **WHEN** a proposed graph uses a missing port, incompatible space, recursive reference, out-of-range value or too many resources
- **THEN** validation names the asset, layer, node, port or reference chain and violated rule, the previous generation remains playable and a late dependency cannot publish the rejected graph

#### Scenario: Reuse a registered recipe

- **WHEN** an author references a code-defined recipe, edits a file-defined module and inspects the resulting effect
- **THEN** the editor links to the recipe declaration, stores only the reference and local settings, and reports the same dependency set and defaults as a saved build

### Requirement: Reviewable effect bakes

An author SHALL be able to bake selected visual layers to timed transparent frames with fixed framing, pivot and color handling, bounded output and source provenance. A bake SHALL declare its camera, time interval, frame rate, seed, input trace, quality, source digests and tool profile. Reusing the accepted frames SHALL preserve their exact bytes. Interactive inputs that remain live SHALL be identified.

#### Scenario: Preserve motion across a loop

- **WHEN** a one-second loop at 24 frames per second is baked, packed and played over light and dark backgrounds
- **THEN** the sequence contains 24 samples with one stable origin, shows no duplicated endpoint or visible alpha fringe, and the displayed phase matches the source within one sample interval

#### Scenario: Preserve the orthographic footprint

- **WHEN** a reviewed square capture with orthographic height 6 is played at its original camera and sample times in preview and a release
- **THEN** its full frame spans six world units on each axis about the center pivot, the visible subject matches the live layer's position, extent and motion, and any authored layer or anchor scale multiplies this base size

#### Scenario: Keep live interaction

- **WHEN** the plume in a shattering effect is replaced with a reviewed bake and the hit direction and camera change
- **THEN** the live impact still starts on the newly struck surface, the plume follows its declared viewing and placement policy and an incompatible viewing range or attempted bake of an unbound scene refraction reports the affected layer

#### Scenario: Invalidate and publish atomically

- **WHEN** a dependent curve changes during export, a render is cancelled, a page overflows its allowance or a write fails
- **THEN** no incomplete sequence becomes selectable, the prior accepted frames and references remain valid for their recorded inputs, stale inputs are identified and retrying the accepted request creates one complete result
