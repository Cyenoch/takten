# Spec Delta

## ADDED Requirements

### Requirement: Model motion source and stable targets

A versioned project motion document SHALL name one GLB or voxel model and store stable track, target, clip and socket identities. References SHALL survive label edits and compatible reimports. The tools SHALL detect conflicts, missing targets, incompatible rest transforms and ambiguous matches before publishing the changed asset.

#### Scenario: Compatible reimport

- **WHEN** a GLB is re-exported with reordered node indices and the same uniquely identifiable skeleton, scene membership and bind relationships
- **THEN** the existing authored head turn and socket still affect the intended targets, the original GLB stays intact and the preview identifies the resolved targets

#### Scenario: Two possible hands

- **WHEN** a reimport introduces indistinguishable candidates or changes a targeted bone's rest transform
- **THEN** the editor and build name the asset, target and affected tracks, require explicit resolution and retain the previous playable generation

#### Scenario: Several motion owners

- **WHEN** two motion files resolve to one model or a motion file names a missing model
- **THEN** checking identifies the exact conflicting paths or missing reference before any candidate is published

### Requirement: Editable skeletal takes on supplied skins

An author SHALL be able to create a skeletal clip, copy and revise an existing action and export an independent named take on an imported skeleton. Existing scenes, clips, joint relationships, mesh influences, inverse binds, morphs, unrelated channels and source bytes SHALL survive authoring. A take SHALL have unique target-property channels with valid times and a duration consistent with playback.

#### Scenario: Adjust a supplied gait

- **WHEN** an author copies a walk, changes a shoulder rotation in the copy and exports it
- **THEN** a reader can play both takes, the original walk matches its previous samples, the edited bone deforms the original weighted mesh and the unedited channels preserve their values

#### Scenario: Edit an interpolated take

- **WHEN** an author trims, retimes and samples a take with a held position, linear rotation, cubic translation and morph keys
- **THEN** the approved boundary poses, tangents, shortest-arc orientation, morph values and final duration agree after export and import within declared tolerances

#### Scenario: Invalid channel data

- **WHEN** a channel has a zero rotation, colliding encoded times, an invalid tangent, an out-of-range target or an incompatible scene
- **THEN** the failure locates its file, clip, property and key or target, and the original motion remains recoverable

### Requirement: Reuse actions on compatible skeletons

Authors SHALL be able to copy a skeletal action from one project model to another with compatible joint chains. Each selected transform channel and its ancestors SHALL map uniquely with equivalent rest transforms. An accepted copy SHALL carry independent curves, use the destination model's own bindings and disclose all excluded channels.

#### Scenario: Reuse a walk on a different outfit

- **WHEN** a second character has the same rest hierarchy, reordered joint slots, a different mesh and an extra unanimated accessory
- **THEN** the copied walk produces the same model-space poses on mapped joints, the accessory follows its own parent, and editing or removing the source action leaves the accepted copy playable

#### Scenario: Same label with different rest axes

- **WHEN** both characters have an elbow with the same label but a different local rest orientation or an intervening parent
- **THEN** the copy identifies the first incompatible transform and affected tracks and leaves the destination motion intact

### Requirement: Voxel skeleton and whole-part binding

Voxel characters SHALL support a rooted joint hierarchy, rest transforms and explicit whole-part assignments. A delivered character SHALL carry a standard skin with inverse bind matrices, joint indices and unit weight on the assigned joint for each vertex. Mechanical assemblies SHALL also support rigid pivots. Paint SHALL follow its geometric owner.

#### Scenario: Build and rebind an arm

- **WHEN** an author creates shoulder and elbow joints, binds the upper arm and forearm, bends the elbow and moves a wrist plate to the forearm
- **THEN** the rest vertices retain their positions, shoulder motion carries the complete chain, elbow motion carries the forearm and plate, and the plate retains its colors through a round trip

#### Scenario: Detect an incomplete rig

- **WHEN** an author introduces a cycle, a deleted target, a duplicate owner assignment or a visible unbound solid on a skeleton
- **THEN** the tools identify the affected joint and parts, block invalid delivery and let the author repair the source without losing the last good result

#### Scenario: Open a mechanical lid

- **WHEN** a lid with a chosen hinge rotates by ninety degrees
- **THEN** the hinge stays fixed relative to the body and a portable model reader reproduces the arc without requiring a character rig

### Requirement: Motion-aware voxel geometry and budgets

Animated voxel delivery SHALL keep the complete surfaces of independently moving partitions, including both sides of touching solids. It SHALL merge compatible faces within each partition, maintain the selected assignments through fitting and reconcile all final primitives, triangle counts, joint attributes, bind matrices, animation bytes and textures with the emitted file.

#### Scenario: Contact hidden at rest

- **WHEN** two touching cuboids making a single rectangular box are exported statically, then bound to different joints and separated
- **THEN** the static export has 12 triangles, the moving example has 24, both newly revealed sides are complete and the animated export fails a ceiling of 20

#### Scenario: Reduce an animated asset

- **WHEN** a candidate reaches its cost target only by erasing a protected joint interface, changing ownership or closing an essential clearance
- **THEN** the report names the failed constraint and the affected pose or region and preserves the previous accepted model
