# Spec Delta

## ADDED Requirements

### Requirement: Clip-convention-agnostic depth reconstruction and decal uniforms

Spatial shaders reconstructing view or world positions from depth (`Decal3D`, `Cutaway3D`, `depthGap` and volumetric raymarching) SHALL map fragment and texture depth values according to the active backend's clip-space convention (`[-1, 1]` vs `[0, 1]`, standard vs reversed-Z). Receiver decal shader keys SHALL depend only on slot count and normal presence, never on dynamic projector index offsets.

#### Scenario: Reversed-Z and standard-depth shader parity

- **WHEN** decals, focus cutaways, soft particles and volumetrics execute under standard WebGL2 depth, reversed-Z WebGL2 (`EXT_clip_control`), and reversed-Z WebGPU
- **THEN** reconstructed world positions, decal boxes, cutaway depth tests and `depthGap` fade distances agree across all three paths with zero `NaN` or clipping inversions

#### Scenario: Independent focus depths and sampleable opaque depth

- **WHEN** a view projects multiple disjoint focus masks, including a surface behind one focus, and resolves opaque depth for transparent readers or a volume with and without multisampling
- **THEN** only fragments between their own focus and the camera open, including in a held pick and matching shadow
- **AND** the resolved depth preserves the device depth of a real sample, the cleared far plane and the direction of the camera ray from the near plane to the opaque surface

#### Scenario: Rebuilding a project with cached spatial shaders

- **WHEN** an unchanged shader using `depthGap` was cached by a compiler that assumed standard WebGL depth
- **THEN** the next build regenerates that shader using the active clip convention and a subsequent build can reuse the regenerated shader
