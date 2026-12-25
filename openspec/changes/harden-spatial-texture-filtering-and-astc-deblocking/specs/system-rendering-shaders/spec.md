# Spec Delta

## ADDED Requirements

### Requirement: Explicit-gradient spatial texture sampling

The managed shader compiler SHALL support `mapGrad(uv, ddx, ddy)` and `textureSampleGrad(tex, sampler, uv, ddx, ddy)` targeting GLSL `textureGrad` and WGSL `textureSampleGrad`, and SHALL preserve explicit LOD in `textureSampleLevel` for `uMap`. Explicit-gradient calls SHALL be permitted inside non-uniform control flow when gradients come from uniform control flow, with consistent spatial screen-Y derivative parity.

#### Scenario: Branched multi-tap sampling across WebGL2 and WebGPU

- **WHEN** a managed `@spatial` surface shader computes `dFdx(uv)` and `dFdy(uv)` in uniform control flow and invokes `mapGrad` inside a conditional branch for wrapped or offset UVs
- **THEN** compilation succeeds for both GLSL 300 es and WGSL, WebGPU uniformity validation passes, wrapped tile seams produce no coarse-mip artifacts, and both backends match within declared pixel tolerances

#### Scenario: Explicit LOD preserved on uMap

- **WHEN** a managed shader calls `textureSampleLevel(uMap, uMapSampler, uv, lod)` with a nonzero mip level
- **THEN** both GLSL (`textureLod`) and WGSL (`textureSampleLevel`) sample the requested mip level instead of ignoring `lod`

### Requirement: Rotation-invariant UV footprint and NPOT mip helpers

The managed spatial shader standard helpers SHALL provide `highp`-safe calculations for 2×2 UV Jacobian singular values (`pMax`, `pMin`), hardware anisotropic mip LOD (`rho = max(pMin, pMax / maxAniso)`), and exact NPOT integer mip dimensions (`max(1, size >> level)`). Footprint computations SHALL normalize derivative magnitudes before squaring so large textures at grazing angles remain finite under mobile WebGL2 half-precision constraints.

#### Scenario: Grazing large-texture derivatives stay finite and rotation-invariant

- **WHEN** a 2048×2048 NPOT-cropped spatial surface is viewed at an 8:1 grazing angle and rotated 45 degrees in yaw
- **THEN** computed singular values `pMax` and `pMin` agree between axis-aligned and 45-degree orientations, remain finite with zero `NaN` or `Inf`, and produce exact integer mip dimensions matching `max(1, base >> level)`
