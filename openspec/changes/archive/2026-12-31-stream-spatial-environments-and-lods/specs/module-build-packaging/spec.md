# Spec Delta

## ADDED Requirements

### Requirement: Reproducible spatial level delivery

Builds SHALL produce a versioned presentation index from one project snapshot. It SHALL identify exact sources, authored alternatives, bounds, error and distance limits, seam compatibility, mandatory coverage, deferred dependencies and costs per target. Physical and navigation data SHALL derive from their own exact inputs. A failed build SHALL preserve the accepted generation.

#### Scenario: Package a coarse base and optional refinements

- **WHEN** an editor preview, a clean release and a cached release use the same resolved content with two chunks sharing a texture and separate packages for finer geometry
- **THEN** their selectors, bounds and dependencies agree, repeated releases reproduce the same bytes, each physical copy is charged once and the base can display before either optional package loads
- **AND** a required fallback that depends on an unavailable package fails with the target, chunk, level and dependency path

#### Scenario: Revise only an approximation

- **WHEN** an author replaces a simplified mesh and rebuilds a scene with collision, navigation and an exact model export
- **THEN** the presentation index changes, the exact export, collider and walkable surface retain their geometry and fingerprints, and the headless build runs without a model decoder or spatial device

#### Scenario: Reject incompatible detail

- **WHEN** a proposed level understates a verified bound, reverses the level thresholds, loses a required opening or material slot, or has no valid seam with its allowed neighbor
- **THEN** checking and packaging identify the source, level and violated constraint before replacing any usable output

#### Scenario: Verify a detailed building

- **WHEN** a building has thousands of spatially separated triangles in the same material slot
- **THEN** unrelated triangles outside the tolerance region do not exhaust the distance test allowance
- **AND** verification rejects an opening that exceeds the bound inside a patch even when all three corners have matching vertices

#### Scenario: Reuse a verified pair

- **WHEN** a later build selects the same scene from the same delivered model pair at the same tolerance
- **THEN** the build may reuse a successful verification across placements, processes and project snapshots
- **AND** changing either descriptor, its resource bytes, the scene selection, the tolerance or the verifier requires a fresh check before publication

### Requirement: Reachable preparation sets by target

Projects SHALL be able to declare named sets of model selections, material combinations, particle outputs and sound variants independently of active views. Tools SHALL resolve their transitive dependencies, target profiles, required capabilities, declared alternatives and package costs offline. Generated references SHALL identify the selected revision.

#### Scenario: Include a variant absent at startup

- **WHEN** a set names a model slot with a masked material, a ribbon and a multi-clip sound absent from the starting scene
- **THEN** preview and release resolve the same selected assets and required passes, including the alternate clips, without instantiating a scene or opening a device
- **AND** an unused spatial set adds no spatial code, payload or preparation work to a planar build

#### Scenario: Diagnose an impossible preparation set

- **WHEN** a requested variant needs a missing shader input, an invalid program output, an inaccessible sound file or a capability absent from the target
- **THEN** the build uses only a declared compatible alternative with its reason or identifies the target, set, variant and failing dependency before publication
