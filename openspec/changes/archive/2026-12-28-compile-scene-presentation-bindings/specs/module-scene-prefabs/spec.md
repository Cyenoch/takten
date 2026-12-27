# Spec Delta

## MODIFIED Requirements

### Requirement: Runtime prefab part identity

`spawnPrefab` SHALL return the root and a map of every resolved stable part ID in the receiving World to its own runtime entity ID. Generated types SHALL constrain those lookups to that World. A mixed prefab SHALL have a simulation root and expose displayed parts separately by source instance and stable part. A branch missing its required anchor SHALL fail before allocating IDs.

#### Scenario: Address nested and tag-only parts

- **GIVEN** a typed prefab with a nested prefab that has a tag-only part
- **WHEN** code spawns the prefab and flushes the World
- **THEN** the root and nested part IDs address the entities of that instance, including the tag-only part, and TypeScript rejects lookups of unknown stable IDs.

#### Scenario: Spawn two copies with visual children

- **WHEN** two instances of a nested prefab with a collider, a model and a visual light are spawned, one is destroyed and its slot is reused
- **THEN** each game map identifies only its own simulation parts, the remaining model and light resolve to their own source instance and a stale lookup cannot select the replacement
- **AND** a standalone presentation prefab still returns every part in its own World

### Requirement: Explicit prefab scene membership

`spawnPrefab` SHALL allow callers to suppress the implicit `SceneMember` tag for every part of an instance. It SHALL otherwise use the existing scene membership policy and the compiled order of stable part IDs for allocation and blueprint commands. Caller ownership SHALL preserve explicitly declared dynamic source records independently of membership.

#### Scenario: Replace a game-owned spawn in a step system

- **GIVEN** a simulation with scene switching enabled, a prefab with data and tag components, and an equivalent sequence of queued ECS commands in a second identical simulation
- **WHEN** both systems construct the entities and the prefab system opts out of implicit scene membership
- **THEN** the worlds have the same allocated entity IDs, iteration order and state hash after the step.

#### Scenario: Spawn a bound instance with caller ownership

- **WHEN** a caller spawns a prefab with declared dynamic sources and another identical simulation queues the equivalent game components and declared source records manually
- **THEN** both produce the same IDs, iteration order and state hash without implicit scene membership, and the caller retains the instance across a scene switch

## ADDED Requirements

### Requirement: Explicit dynamic prefab sources

Only a simulation prefab's explicit `dynamicBinding` declaration SHALL select dynamic source parts. The declaration SHALL name unique spatial game parts by stable ID. Every dynamic spawn SHALL record exactly the declared parts in its selected branch, independent of ownership, graphics availability and visual content. Static placements SHALL use their existing scene origins.

#### Scenario: Spawn a nested branch with art removed

- **WHEN** a game spawns a branch containing one of two declared sources with the same appearance in rendered, art-stripped and headless builds
- **THEN** each records only that source with the same prefab, original part index, full instance root ID and appearance key, and a restored rendered game binds the correct branch

#### Scenario: Reject an invalid binding before spawn

- **WHEN** a declaration is empty, repeats a part or names a missing, visual-only or transformless part, or a dynamic spawn requests an undeclared anchor or appearance
- **THEN** validation identifies the prefab and offending path before allocation and the previous scene and next entity ID remain intact

#### Scenario: Spawn an ordinary prefab beside a bound prefab

- **WHEN** a game with source storage spawns an undeclared caller-owned prefab and a transformless prepared caller-owned root with reused overrides
- **THEN** neither writes a source record and IDs, listener order, iteration, snapshot bytes and state hash match the original equivalent incremental commands

### Requirement: One resolved hierarchy for both Worlds

A scene or prefab SHALL support game parts, purely visual parts and presentation components on a game part. Defaults, base prefab, variants, instance and part overrides SHALL resolve in that order. The two plans SHALL use independent stable order, references, asset handles and revisions. Ordinary entity fields and relations SHALL target the same World.

#### Scenario: Validate a nested branch before entry

- **WHEN** an author selects a branch with an excluded anchor, places a game child under a visual parent, creates a link cycle or writes a cross-World entity field
- **THEN** the error identifies file, instance, domain, part and offending path before allocation, and the previous scene, leases and pending history stay usable

#### Scenario: Override a shared component in one domain

- **WHEN** variants and an instance override the same visual field on a part with components registered in both Worlds
- **THEN** the closest valid override wins in that domain and an incremental refresh agrees with a cold compile
- **AND** a duplicate write at one level, a second transform on the mixed root or an authored runtime field fails at its own path

### Requirement: Recoverable presentation bindings

Scene entry, recorded transitions and opted-in dynamic spawns through ordinary, nested and scene-context entry points SHALL reconcile displayed parts from live committed source identities. Bindings SHALL respect scene, caller and persistent ownership through branch replacement, exit, re-entry and restore. Stale loads SHALL release their resources without publishing.

#### Scenario: Leave and restore across visits

- **WHEN** a scene-owned instance, a caller-owned instance and a protected descendant exist at a recorded switch and the game later restores the prior visit
- **THEN** the switch removes only the departing scene's unprotected parts, surviving parts keep valid assets and restore reconstructs exactly one current display per live source before drawing
- **AND** a late texture from the abandoned visit cannot overwrite any restored part

#### Scenario: Replace a pending appearance

- **WHEN** an instance changes branch while a selected appearance loads, the old load completes and the new asset fails
- **THEN** the obsolete version retires, the failure identifies the current part and asset, and a subsequent valid binding starts at the current pose with no replay of earlier effects

### Requirement: Initial scene presentation for spatial warmup

The rendered spatial player SHALL reconcile available start scene visuals and their world transforms after loading the initial files and before preparing the renderer. The first frame SHALL reuse each surviving display and its asset ownership. The operation SHALL leave the simulation, input, game event delivery and frame callbacks idle. A headless start SHALL skip visual preparation.

#### Scenario: Prepare a mixed scene at step zero

- **WHEN** a start scene has a spatial anchor, a visual child and a presentation camera
- **THEN** renderer preparation sees their initial world poses and loaded assets before any frame
- **AND** the first frame observes the same visual identities with no repeated publication

#### Scenario: Cancel before the first frame

- **WHEN** renderer preparation fails or is interrupted after the initial displays have been published
- **THEN** startup releases the displays and their assets through the owning App scope, without advancing the game

#### Scenario: Bind an authored surface during first-frame pose input

- **WHEN** automatic startup preparation encounters a visible surface whose declared shader has no committed inputs yet
- **THEN** it defers that drawable and prepares the rest of the scene, including validation of committed shaders
- **AND** a writer committed at first-frame pose input supplies the actual material for the first draw

#### Scenario: Require inputs outside automatic startup

- **WHEN** an explicit preparation or a draw encounters a visible programmable surface with missing inputs, even before a completed frame or after device replacement
- **THEN** the operation reports the entity and missing committed inputs

#### Scenario: Configure the initial view from published scene parts

- **WHEN** the start scene registers synchronous presentation setup during entry
- **THEN** it can resolve all available parts of that visit once after publication and before propagation of presentation transforms
- **AND** spatial preparation sees the configured camera, material inputs and visibility ranges at the current simulation tick
- **AND** registration closes before this setup runs, so a later registration cannot run on a second preparation of the same visit
- **AND** frame processing, explicit renderer preparation and device recovery do not run the setup again
- **AND** setup failure aborts the launch and releases the scene through its normal scope
