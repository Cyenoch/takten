## ADDED Requirements

### Requirement: Pooled Instancing for Blended 3D Particle Outputs

`ParticleDraws` (`packages/backends/render-pixi/src/three/particleOutputs.ts`) MUST render standard blended `billboard`, `quad`, and `mesh` particle bindings through pooled `InstancedMesh` buffers carrying per-instance color, opacity, and sub-UV attributes. Each binding owns its row data and can share a continuous submission with compatible bindings in a camera's transparent order.

#### Scenario: 200 translucent smoke billboards draw in a single instanced batch

- **WHEN** an emitter renders 200 visible blended billboards of the same winding with varying per-particle color, opacity, size, and rotation, with no intervening transparent surface
- **THEN** `ParticleDraws` writes all 200 particles into one pooled `InstancedMesh` sorted deterministically back-to-front per camera (or unsorted under WBOIT) and submits a single draw call with zero per-particle `Mesh` allocations

#### Scenario: Compatible emitters interleave in depth

- **WHEN** two emitters each contribute 200 translucent billboards with compatible material, geometry, layer and winding and opposite cameras see the rows in reverse order
- **THEN** each camera submits one draw containing all 400 rows in its own depth order and retains the tint, opacity, velocity and sheet frame of each row
- **AND** after the initial buffer upload only the active instance range is uploaded per view
- **AND** submission diagnostics include every source that contributes visible rows and exclude sources hidden by all cameras or retired before drawing

#### Scenario: A binding retires while another draw uses the same shape

- **WHEN** a billboard binding is cancelled while another binding and an ordinary plane still use the same shape
- **THEN** the retiring binding releases its private buffers and the shared vertex buffer remains live for the other draws

#### Scenario: Glass splits the same emitter differently in two views

- **WHEN** particles lie on both sides of a transparent pickable plane and only one camera includes the plane's layer
- **THEN** that camera submits particle runs on opposite sides of the plane with the plane still pickable
- **AND** the other camera draws one uninterrupted run with its own depth order
- **AND** cancellation or timeline replacement releases all instance buffers belonging to that binding

#### Scenario: Additive bursts intersect transparent surfaces

- **WHEN** two additive bindings overlap in depth on both sides of glass
- **THEN** compatible rows from both bindings can share a draw on each side independently while preserving the glass contribution

#### Scenario: Reflected meshes retain their visible faces

- **WHEN** normal and mirrored mesh particles intersect an opaque plane
- **THEN** each visible near face contributes to the image from either side of the plane

#### Scenario: Instanced particles obey quality-tier admission budgets and coverage diagnostics

- **WHEN** a burst exceeds the active quality tier's available triangle budget
- **THEN** `ParticleDraws` admits the deterministic age-stratified subset into the instanced buffer and reports exact admitted counts and limiting reasons in `ParticleOutputDiagnostic`

#### Scenario: One remaining drawable admits one complete instanced output

- **WHEN** the active quality tier has one drawable left and enough triangles for all requested rows
- **THEN** one standard instanced binding admits all its rows and consumes one drawable before per-camera ordering

### Requirement: Velocity-Stretched Billboards and Camera-Facing Ribbons

3D particle outputs MUST support velocity-stretched billboards (`stretchScale`, `minLength`) and camera-facing centerline ribbons that automatically orient quad width perpendicular to both the camera view direction and local segment tangent.

#### Scenario: Sparks stretch along world velocity without collapsing head-on

- **WHEN** a particle binding sets `billboardMode: "velocityStretched"` with `stretchScale > 0`
- **THEN** each billboard elongates along its projected screen-space velocity vector while clamping to `minLength` when moving directly toward or away from the camera

#### Scenario: Centerline ribbon expands cleanly toward each camera independently

- **WHEN** a `ribbon` or `strip` binding provides centerline points and `width` without explicit `edge` vectors across two active views
- **THEN** each view renders the ribbon facing its own camera with finite normals at sharp bends and break distances
