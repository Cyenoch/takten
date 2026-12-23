# Spec Delta

## ADDED Requirements

### Requirement: Discoverable voxel authoring

CLI and MCP SHALL expose the same versioned input definitions, limits, defaults, coordinate convention, selectors, available commands and error locations. The project catalog SHALL identify the editable source, missing registrations and a valid example. A caller SHALL be able to propose a complete new model in one request and revise a named feature without sending the full document.

#### Scenario: Start with an unfamiliar project

- **WHEN** an agent discovers voxel modeling on a registered project and submits the documented example
- **THEN** the example passes preflight, the preview identifies the source revision and the project has no new file or undo entry until the agent applies the edit

#### Scenario: Missing authoring setup

- **WHEN** the project lacks the model plugin or the editable data kind failed to load
- **THEN** discovery identifies the missing registration and the available read and delivery actions, and attempting to edit reports the missing capability

### Requirement: Bounded spatial inspection for agents

An agent SHALL be able to query part and operation IDs, bounds, anchors, palette usage, ownership, visibility, overlaps, connectivity, contacts, empty regions, cell slices and cost contributors. Results SHALL support filters and revision-bound continuation. The default response SHALL bound its size independently of cell count. Partial data SHALL carry coverage and a way to narrow or continue the query.

#### Scenario: Inspect a floating component using text

- **WHEN** a text-only client asks why a handle fails to touch a body
- **THEN** the response locates the components, reports face contact count, the nearest gap and relevant cell coordinates, and distinguishes a corner touch from a supported attachment

#### Scenario: Resume a large inspection

- **WHEN** an agent pages through a dense slice and another client revises the model
- **THEN** earlier pages have stable order and the next request reports a stale continuation with the current revision before returning mixed results

### Requirement: Comparable voxel previews

Tools SHALL preview inline drafts, selected files and prospective edits in memory. Callers SHALL be able to compare the base, proposed source and selected delivery under identical framing, obtain labeled PNG views, query pixels back to source features and request text-only differences. Reports SHALL distinguish changes caused by editing from changes introduced by export.

#### Scenario: Locate a visual mistake

- **WHEN** a client requests front and oblique views, selects a painted pixel and asks for its source
- **THEN** the result identifies the camera and revision, hit cell, normal, geometric part and paint operation, or explicitly identifies background or an approximated surface

#### Scenario: Match an aligned reference

- **WHEN** an agent supplies an orthographic silhouette mask for one view
- **THEN** the tool reports alignment, covered view, missing and excess regions and overlap for that view, with unseen views identified as unobserved

#### Scenario: Compare two alternatives

- **WHEN** an agent previews two different edits on the same base and requests the same cameras
- **THEN** it can compare scale, cost, affected regions and quality directly, discard either proposal and recover the base without undoing a project mutation

### Requirement: Conditional voxel edits

The shared edit command SHALL support creation with an absence check, ID-based operations, grouped changes and preconditions on affected regions, protected parts and spatial relations. Preflight and apply SHALL resolve the same command against one project authority. A committed batch SHALL obey existing revision, retry, history and save rules.

#### Scenario: Raise only the left eye

- **WHEN** an agent previews and applies a one-cell upward translation limited to the left eye region with the right eye and silhouette protected
- **THEN** the result reports the exact changed cells and colors, the protected checks pass, and one undo restores the earlier source

#### Scenario: An indirect effect leaves the allowed region

- **WHEN** a proposed edit changes a shared swatch or moves a parent so that a protected child changes
- **THEN** preflight and apply both identify the first offending feature or cell and reject the whole edit

#### Scenario: Interleaved authors and a lost reply

- **WHEN** an artist changes the previewed revision, then an agent refreshes, applies a new proposal and retries after losing its receipt
- **THEN** the original request conflicts, the identical retry returns the successful receipt within the deduplication scope and the shared file requires the reviewed contributor set on save

### Requirement: Actionable voxel export results

Both interfaces SHALL export a selected revision to a contained artifact, identify the exact source and profile, and return verifiable cost and quality evidence. Diagnostics SHALL distinguish invalid input, stale identity, work limits and failed constraints. Suggested savings SHALL identify their baseline and whether they were measured. Failed or cancelled work SHALL preserve earlier outputs.

#### Scenario: Reduce cost without guesswork

- **WHEN** an agent inspects a model over budget and requests a comparison with a simpler detail
- **THEN** it receives the actual whole-model count difference, affected features, quality changes and failing limits for each evaluated variant, including any increase caused by the edit

#### Scenario: Export the reviewed result

- **WHEN** a caller exports the accepted revision with its reviewed delivery settings through CLI and MCP
- **THEN** both receipts identify the same model content and output hash, and an invalid destination, failed validation or interrupted export leaves no partial result

#### Scenario: Separate delivery from game performance

- **WHEN** an agent previews a model headlessly and requests game draw or residency measurements
- **THEN** the result distinguishes asset estimates from measured scene data and points to the rendered inspection path for unavailable evidence

### Requirement: Agent parity for artist operations

The agent catalog SHALL expose palette creation and exchange, ramp and pattern settings, selections, stamps, cleanup, alignment, distribution, trim and protection through the same semantic operations as the Editor. A caller SHALL be able to send one bounded intent, inspect the proposed mask and submit a revision-checked batch. Asset and palette inputs SHALL resolve within the selected authority.

#### Scenario: Copy and recolor a motif

- **WHEN** a caller chooses a stamp by asset, places an array, remaps one paint role and asks for contact and cost deltas
- **THEN** the preview identifies source digests, new IDs, color mappings, affected bounds, contacts and whole-model costs, and the accepted batch reproduces the Editor result

#### Scenario: Change an input during review

- **WHEN** a selected stamp or palette image changes before a reviewed edit commits
- **THEN** the operation rejects the stale dependency and identifies the changed input without applying any partial changes
