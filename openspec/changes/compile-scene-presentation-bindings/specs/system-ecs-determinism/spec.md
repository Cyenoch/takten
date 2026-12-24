# Spec Delta

## ADDED Requirements

### Requirement: Simulation identity independent of presentation plans

Visual-only additions, edits or removal SHALL preserve simulation allocation order, asset handles, source records, compatibility fingerprint and deterministic history. Dynamic source identity and declared appearance selection SHALL be reconstructible from simulation state. A headless host SHALL validate the same plans without acquiring graphics resources.

#### Scenario: Remove a forest from one build

- **WHEN** a rendered game with visual trees, the same game without the trees and a headless run replay the same 900 steps including dynamic spawns
- **THEN** each step has identical simulation IDs, input bytes, snapshots and hashes, and captures distinguish the changed presentation revision

### Requirement: Optional dynamic source storage

The simulation SHALL reserve dynamic source storage exactly when its simulation prefab set contains an explicit dynamic binding declaration. The same declarations SHALL determine layout and compatibility in rendered, art-stripped and headless builds, including prefabs loaded later. Projects without declarations SHALL preserve their prior layout and history.

#### Scenario: Run without dynamic bindings

- **WHEN** an existing planar game, a presentation-only viewer or a spatial game without declared dynamic sources loads an existing recording and spawns ordinary prefabs
- **THEN** each keeps its original layout, entity allocation, saved snapshot bytes and step hashes with zero added simulation storage

#### Scenario: Delay the first bound prefab

- **WHEN** the only opted-in prefab arrives from a deferred package after the first checkpoint on one host and is already available on another
- **THEN** both hosts have the same simulation layout and fingerprint from startup and the same source records after identical committed spawns
- **AND** changing the declared source set invalidates incompatible checkpoints before replacement

### Requirement: One sampled spatial anchor per source

A displayed anchor SHALL consume its source's full interpolated world pose once. Only local visual descendants SHALL inherit that basis. The binding SHALL keep each World's hierarchy independent and rebuild the affected display on restore without changing independent presentation entities.

#### Scenario: Nested moving sources under nonuniform scale

- **WHEN** a rotated game child under a scaled game parent carries its own model and a visual light, then teleports, pauses and rewinds
- **THEN** the model basis matches the child's sampled affine basis including shear, the light offset applies once and the first restored frame snaps to the selected step
- **AND** a separate presentation entity with the same numeric ID retains its own pose
