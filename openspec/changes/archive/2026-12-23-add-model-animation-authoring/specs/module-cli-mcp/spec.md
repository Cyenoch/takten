# Spec Delta

## ADDED Requirements

### Requirement: Discoverable skeletal authoring

CLI and MCP SHALL provide matching schemas and bounded queries for models, source revisions, scenes, joint hierarchies, bind transforms, editable targets, assignments, sockets, takes, curves, markers, gameplay users and active layers. Results SHALL distinguish source labels from stable IDs, identify units and coordinate space, and disclose incomplete coverage.

#### Scenario: Locate an imported bone

- **WHEN** an agent searches for a wrist under a particular parent in a model with repeated display names
- **THEN** the response identifies the relevant hierarchy, stable target, rest pose and affected tracks or presents the unresolved candidates without guessing

### Requirement: Guarded motion edits

An agent SHALL be able to create and edit a voxel skeleton, assignments, poses, takes, keys and sockets and coordinate dependent gameplay edits in a single session batch. Preflight and apply SHALL honor the same model, motion and clip dependencies, change limits, history, retry and contributor-aware save rules.

#### Scenario: Correct one limb

- **WHEN** a caller proposes replacing one right elbow key while protecting the opposite arm and root path
- **THEN** the preview shows the local edit and its inherited effects, the accepted action matches that preview and one undo restores the prior keys

#### Scenario: Model changed while editing

- **WHEN** the source GLB, voxel part order or a referenced game clip changes after preview
- **THEN** the obsolete batch identifies its stale dependency and leaves the new session data intact

#### Scenario: Copy a take during a reimport

- **WHEN** an agent previews a skeletal take from another model and either character is reimported before apply
- **THEN** the result identifies the stale input, and retrying with fresh dependencies repeats the compatibility check before writing any channel

### Requirement: Sampled motion evidence and export

A caller SHALL obtain repeatable pose and time samples, bone and socket transforms, loop and contact errors, estimated costs and optional fixed-camera frame strips. Results SHALL identify the time range, sampling interval, units, stage and unchecked intervals. Export SHALL bind to the selected candidate and distinguish portable animation from engine-only data.

#### Scenario: Find a sliding boot

- **WHEN** an agent supplies a planted interval and requests comparisons before and after a key adjustment
- **THEN** the result locates maximum measured drift and its time, reports sample coverage and returns comparable views when requested

#### Scenario: A preview is interrupted

- **WHEN** the caller cancels a long sampling job or an output exceeds the requested evidence limit
- **THEN** it receives the affected stage and incomplete coverage or narrower query, and no unchecked result becomes an accepted export

#### Scenario: Place a hand by target

- **WHEN** an agent proposes a two-bone reach with a grip position, bend hint, affected joints and maximum residual
- **THEN** the preview returns the achieved socket and concrete local key changes, and an unreachable target outside tolerance rejects the guarded batch
