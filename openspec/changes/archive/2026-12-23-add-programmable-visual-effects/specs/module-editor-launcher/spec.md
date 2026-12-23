# Spec Delta

## ADDED Requirements

### Requirement: Author programmable effects in the particle workspace

The existing workspace SHALL expose system parameters, emitter stacks, simulation passes, event routes, renderers and a shared timeline. Authors SHALL be able to add, reorder, disable, duplicate, extract and reuse modules, choose bindings and navigate to their source. Changes SHALL participate in project undo, revision checks and save. A pending gesture SHALL remain reversible.

#### Scenario: Build a reusable vortex

- **WHEN** an author adds a curl force, binds heat to a curve, extracts both into a reusable module, places it on a second emitter and reorders the first stack
- **THEN** both refer to the same module source with independent bindings, undo reverses the reorder in one step and reopening the saved effect restores the reviewed result

#### Scenario: Edit a simulation pass

- **WHEN** an author binds a field, changes the iteration count and routes its output to a particle update
- **THEN** the stack shows the producer, reader, iteration cost and affected targets, an invalid dependency selects the offending pass and undo restores the previous result

### Requirement: Visual editing of typed graphs

An author SHALL be able to build both material and particle behavior graphs using searchable nodes, typed ports, constants, reusable subgraphs and exposed inputs. The canvas SHALL support pan, zoom, selection, connection changes and keyboard access to editing operations. Diagnostics SHALL focus the affected item and preserve the last accepted preview.

#### Scenario: Wire a shield graph

- **WHEN** an author combines a surface-distance wave, a noise field, a view-angle rim and a texture sample, then maps the result to refraction
- **THEN** the preview updates at the held time, selecting a node reveals its inputs and outputs and a saved and reopened graph has the same connections and values

#### Scenario: Reject a bad edit

- **WHEN** a connection creates a cycle, another client changes a dependency during a drag or a shader fails during preparation
- **THEN** the editor identifies the failing edge, revision or expression, keeps the last valid output and prevents stale work from replacing it

### Requirement: Interactive and repeatable effect inspection

The workspace SHALL support orbiting a 3D subject, aiming and injecting hits, moving anchors, recording and replaying input, comparing quality and execution profiles, and inspecting an individual particle's attributes and path at a chosen sample. Inspection SHALL be silent, bounded and independent of game state and undo history.

#### Scenario: Compare two shield hits

- **WHEN** an author clicks opposite sides of a moving shield, steps backward, solos the trailing curtain and restores all layers
- **THEN** the same two surface locations and ages are recovered, the masked layer retains its phase and the sample matches game playback for the same trace, profile and seed

#### Scenario: Inspect a selected spark

- **WHEN** an author follows a spark across compaction, expiry and a backward seek while changing the orbit camera
- **THEN** the inspector shows that spark's stable identity, age, position, velocity, custom attributes and trajectory or its expired state, and a recycled slot cannot change the selected identity

### Requirement: Review effect cost and delivery in context

Authors SHALL be able to compare live and baked layers under the same camera, inputs and time, inspect CPU, GPU, draw, memory, particle, triangle and overdraw evidence by layer or shared pass and navigate from a reduction to its cause. Narrow layouts, focus, hover and changing measurements SHALL preserve the playhead and avoid moving the subject or editing controls.

#### Scenario: Lower the profile and inspect a bake

- **WHEN** a volume exceeds a selected budget and the author previews a baked replacement at game size, then changes target and closes the panel during rendering
- **THEN** the affected layer, limit, selection reason, time mapping, visual difference and delivery bytes are available for comparison, stale results are discarded and closing releases preview resources
