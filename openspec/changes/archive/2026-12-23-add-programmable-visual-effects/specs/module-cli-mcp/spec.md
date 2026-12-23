# Spec Delta

## ADDED Requirements

### Requirement: Discoverable effect operations

The CLI and MCP SHALL expose the editor's supported effect declarations and semantic edits, including creation, bindings, graphs, simulation passes, routing, material inputs, renderers, profiles and baking. Discovery SHALL describe types, ranges, units, stage restrictions, capabilities, costs, source ownership and command examples. Validation SHALL produce the same located diagnostics as the editor.

#### Scenario: Create and wire an emitter

- **WHEN** an agent discovers a velocity module, creates an effect, connects the module to a renderer and inspects the result in an attached session
- **THEN** the editor sees one accepted undoable batch, the generated reference describes every supplied field and the result identifies the selected revision, new IDs and affected dependencies

#### Scenario: Fix an invalid binding

- **WHEN** an agent binds a position in screen pixels to a world-space velocity and previews the edit
- **THEN** both tools identify the same layer, module, input and incompatible quantities and the failed batch changes no source or history

### Requirement: Reproducible visual evidence

Tools SHALL accept bounded sample requests with a selected revision, target, profile, trace, seed, camera, times, layer selection and optional particle identity. Results SHALL identify resolved sources, capabilities, omissions, sample times, coverage and measured or unavailable costs. A request for rendered evidence SHALL return actual captures or an explicit failure.

#### Scenario: Compare an unsaved change

- **WHEN** an agent requests two sampled shield hits against the current session and then against saved input
- **THEN** each image and report names its own revision and execution path, the session sample matches the editor, the saved result follows disk and inspecting either produces no gameplay events

#### Scenario: Bound an inspection

- **WHEN** a request exceeds limits on samples, trace duration, readback or output bytes, or a graphics device becomes unavailable
- **THEN** the result identifies the failed limit or capability, reports any incomplete evidence explicitly and retires temporary resources without publishing a successful comparison

### Requirement: Guarded effect edits and export

Preview, conditional commit, bake and export SHALL bind the reviewed request to the source revision and transitive inputs. The tools SHALL show affected consumers, estimated work, conflicts and output paths before writes. Cancellation, concurrent writes and retries SHALL preserve a complete accepted generation and the shared edit history.

#### Scenario: Competing graph edits

- **WHEN** an agent previews a change to a reused graph, the editor changes a referenced curve and the agent applies its prior preview
- **THEN** the operation identifies the stale input and current revision, keeps the editor change and publishes no partial edits

#### Scenario: Lose a bake response

- **WHEN** a client retries the same successful export with the same operation key and then uses that key with a different frame rate within the deduplication window
- **THEN** the identical retry returns the original receipt, the altered request conflicts and exactly one output set and one accepted publication exist
