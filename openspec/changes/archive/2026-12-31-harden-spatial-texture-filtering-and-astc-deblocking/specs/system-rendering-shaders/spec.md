# Spec Delta

## ADDED Requirements

### Requirement: Explicit-gradient spatial texture sampling

The spatial compiler SHALL lower `mapGrad(uv, ddx, ddy)` and `textureSampleGrad(tex, sampler, uv, ddx, ddy)` to GLSL `textureGrad` and WGSL `textureSampleGrad`, preserving explicit levels for `textureSampleLevel`. It SHALL validate `uMap/uMapSampler` and `uTexture/uTextureSampler` pairs, allow explicit samples in varying branches and loops, and require uniform flow for implicit map reads and derivatives.

#### Scenario: Branched multi-tap sampling across WebGL2 and WebGPU

- **WHEN** a managed `@spatial` surface shader computes `dFdx(uv)` and `dFdy(uv)` in uniform control flow and invokes `mapGrad` inside a conditional branch for wrapped or offset UVs
- **THEN** compilation succeeds for both GLSL 300 es and WGSL, WebGPU uniformity validation passes, wrapped tile seams produce no coarse-mip artifacts, and both backends match within declared pixel tolerances

#### Scenario: Explicit LOD preserved on uMap

- **WHEN** a managed shader calls `textureSampleLevel(uMap, uMapSampler, uv, lod)` with a nonzero mip level
- **THEN** both GLSL (`textureLod`) and WGSL (`textureSampleLevel`) sample the requested mip level instead of ignoring `lod`

#### Scenario: Capture offsets and varying control flow

- **WHEN** an opaque-color reader supplies an offset screen coordinate and explicit derivatives inside a varying branch
- **THEN** both backends sample the same top-left coordinate, and replacing precomputed gradients with derivative expressions inside the branch fails at the authored location

#### Scenario: Both values of a selection are evaluated

- **WHEN** a `select` combines implicit and explicit samples and a helper discards a fragment while evaluating the unselected level or gradient
- **THEN** WebGL2 and WebGPU both discard that fragment, accept a scalar Boolean or a matching Boolean vector mask, and preserve the scalar or vector value type

### Requirement: Optional detail sampling on managed spatial surfaces

The managed spatial compiler SHALL derive an independent detail read from reachable `detail(uv)` and `detailGrad(uv, dx, dy)` calls in the effect, its helpers and PBR channels. Both calls SHALL return straight linear RGBA. The compiler SHALL check high-precision two-component coordinates and gradients, require uniform control flow for implicit samples and allow precomputed gradients inside varying branches.

#### Scenario: A channel uses a second image

- **WHEN** a surface clamps a weight map and reads repeated detail with explicit gradients from a helper reached by a material channel
- **THEN** the generated GLSL and WGSL use distinct samplers, preserve both gradient vectors and report both texture reads

#### Scenario: Unused detail helper

- **WHEN** a shader only reaches its primary map and leaves the detail helper unused
- **THEN** it requires only the primary map and emits no detail binding

### Requirement: Rotation-invariant UV footprint and NPOT mip helpers

`uvFootprint(dx, dy, baseSize, maxAniso)` SHALL return the texel-space UV Jacobian singular values and estimated scale as `vec3<f32>(pMax, pMin, max(pMin, pMax / max(1, maxAniso)))`. It SHALL normalize gradients before squaring in high precision and return zero for a zero footprint. `mapSize(level: i32)` SHALL return the map region's exact integer mip dimensions as `vec2<f32>`.

#### Scenario: Grazing large-texture derivatives stay finite and rotation-invariant

- **WHEN** a 3075×2053 NPOT surface is viewed at an 8:1 grazing angle and rotated 45 degrees in yaw
- **THEN** computed singular values `pMax` and `pMin` agree between axis-aligned and 45-degree orientations, remain finite with zero `NaN` or `Inf`, and produce exact integer mip dimensions matching `max(1, base >> level)`
