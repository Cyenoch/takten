# Spec Delta

## ADDED Requirements

### Requirement: Clip-convention-agnostic depth reconstruction and decal uniforms

Spatial shaders reconstructing view or world positions from depth (`Decal3D`, `Cutaway3D`, `depthGap` and volumetric raymarching) SHALL map fragment and texture depth values according to the active backend's clip-space convention (`[-1, 1]` vs `[0, 1]`, standard vs reversed-Z). Receiver decal shader keys SHALL depend only on slot count and normal presence, never on dynamic projector index offsets.

#### Scenario: Reversed-Z and standard-depth shader parity

- **WHEN** decals, focus cutaways, soft particles and volumetrics execute under standard WebGL2 depth, reversed-Z WebGL2 (`EXT_clip_control`), and reversed-Z WebGPU
- **THEN** reconstructed world positions, decal boxes, cutaway depth tests and `depthGap` fade distances agree across all three paths with zero `NaN` or clipping inversions
