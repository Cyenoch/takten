# Spec Delta

## ADDED Requirements

### Requirement: Dimension-aware spatial queries

CLI and MCP SHALL expose the same 3D world bounds, camera selection, viewport projection and visibility evidence for scenes and runs. Queries SHALL preserve filters, pagination, revisions and the existing 2D result shapes. Results SHALL distinguish conservative frustum candidates, unknown bounds and measured surface hits.

#### Scenario: Mixed scene bounds

- **WHEN** a scene includes planar sprites and a spatial prefab under a rotated or scaled parent
- **THEN** both interfaces return the same world-space 3D minimum and maximum separately from planar bounds and identify any entity whose bounds cannot be established

#### Scenario: Frustum intersection

- **WHEN** the selected spatial camera excludes a layer and an animated model crosses its near plane behind another object
- **THEN** the excluded layer follows the visibility filter, the intersecting model remains a candidate and neither occlusion nor an exact screen rectangle is inferred from incomplete geometry

### Requirement: Spatial asset and capture diagnostics

Project checks and generated authoring references SHALL expose the same spatial fields and model diagnostics used by editing and building. Screenshot and run-picture commands SHALL use the active rendered view set. Audits SHALL label estimated and measured evidence and fail a requested budget whose measurement is unavailable.

#### Scenario: One error across tools

- **WHEN** a prefab selects an unknown clip
- **THEN** check output, the editor and the equivalent MCP operation identify the same project revision, prefab part, field path, model and invalid selector

#### Scenario: Rendering cost attribution

- **WHEN** an audit captures repeated models in two views and a held portrait with shared resources
- **THEN** CLI and MCP agree on submitted instances, draws, target refreshes, transferred bytes and distinct resident resources, and identify which values were measured

#### Scenario: Actual picture and headless audit

- **WHEN** a rendered run captures a mixed frame and a headless range audit requests a GPU-only metric
- **THEN** the image includes the spatial view, 2D content and UI at the identified step, and the audit marks the metric unavailable for affected samples with a failing budget result instead of a zero measurement
