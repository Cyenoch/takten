## ADDED Requirements

### Requirement: Pooled Instancing for Blended 3D Particle Outputs

`ParticleDraws` (`packages/backends/render-pixi/src/three/particleOutputs.ts`) MUST render standard blended `billboard`, `quad`, and `mesh` particle bindings through pooled per-emitter `InstancedMesh` buffers carrying per-instance color, opacity, and sub-UV attributes instead of allocating one `Mesh` per particle.

#### Scenario: 200 translucent smoke billboards draw in a single instanced batch

- **WHEN** an emitter renders 200 blended billboards with varying per-particle color, opacity, size, and rotation
- **THEN** `ParticleDraws` writes all 200 particles into one pooled `InstancedMesh` sorted deterministically back-to-front per camera (or unsorted under WBOIT) and submits a single draw call with zero per-particle `Mesh` allocations

#### Scenario: Instanced particles obey quality-tier admission budgets and coverage diagnostics

- **WHEN** a burst exceeds the active quality tier's particle triangle or instance limit
- **THEN** `ParticleDraws` admits the deterministic age-stratified subset into the instanced buffer and reports exact admitted counts and limiting reasons in `ParticleOutputDiagnostic`

### Requirement: Velocity-Stretched Billboards and Camera-Facing Ribbons

3D particle outputs MUST support velocity-stretched billboards (`stretchScale`, `minLength`) and camera-facing centerline ribbons that automatically orient quad width perpendicular to both the camera view direction and local segment tangent.

#### Scenario: Sparks stretch along world velocity without collapsing head-on

- **WHEN** a particle binding sets `billboardMode: "velocityStretched"` with `stretchScale > 0`
- **THEN** each billboard elongates along its projected screen-space velocity vector while clamping to `minLength` when moving directly toward or away from the camera

#### Scenario: Centerline ribbon expands cleanly toward each camera independently

- **WHEN** a `ribbon` or `strip` binding provides centerline points and `width` without explicit `edge` vectors across two active views
- **THEN** each view renders the ribbon facing its own camera with finite normals at sharp bends and break distances
