# Spec Delta

## ADDED Requirements

### Requirement: Spatial chunks from resolved presentation parts

An opted-in scene SHALL compile its resolved presentation parts into stable spatial chunks with conservative bounds and compatible instance groups. Each occurrence SHALL retain its own source part, transform, material choices and owner across chunk boundaries and level changes. Spatial indexing SHALL affect only the presentation revision.

#### Scenario: Rebuild a placement across a boundary

- **WHEN** two nested occurrences share a mesh, one straddles a chunk edge under a rotated, nonuniformly scaled parent and an author moves the other across that edge, edits its material and undoes both edits
- **THEN** incremental and clean builds agree on membership, bounds, groups and source references at each revision, unrelated chunk identities stay stable and the straddling occurrence draws once from either side

#### Scenario: Restore a moving occurrence

- **WHEN** an instance moves out of its authored bounds, teleports, is replaced in the same slot and the timeline returns to the earlier visit while a refinement is pending
- **THEN** each displayed sample uses the current full transform and live part, a stale completion cannot attach to the replacement and the restored scene has one display per surviving occurrence
- **AND** runs with delayed, fully resident and stripped presentation data agree on simulation IDs, snapshots and hashes for identical recorded inputs

### Requirement: Authored boundaries for interior visibility

Authors SHALL be able to identify interior volumes, exterior space, separating surfaces, contained parts and openings between spaces by stable references. Validation SHALL reject invalid topology and preserve the last accepted scene. Unproven enclosure or membership SHALL keep the affected content eligible for rendering.

#### Scenario: Edit a shared opening

- **WHEN** an author narrows an opening in one occurrence of a prefab, reopens the scene, reverts the override and then removes a referenced zone
- **THEN** only the addressed occurrence changes, revert recovers the inherited opening and the invalid removal identifies the file, occurrence, opening and missing zone without changing the accepted document or history

#### Scenario: Validate the enclosure

- **WHEN** an opening has zero area, connects a zone to itself or lies outside its declared boundary
- **THEN** validation locates the offending geometry or endpoint before publication
- **AND** a valid zone with uncertain boundary coverage keeps its contents eligible and reports the reason
