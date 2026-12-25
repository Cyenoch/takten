# Design

## Context

See `proposal.md` for motivation. Current implementation facts:

- `packages/features/graphics3d/src/components.ts:177` defines `Environment3D.toneMapping` as `enumField(["neutral", "aces"])`, yet `packages/backends/render-pixi/src/three/deviceGL.ts:207` and `deviceGPU.ts:132` map `"neutral"` to `LinearToneMapping` instead of Three.js `0.188.0`'s native `NeutralToneMapping`, and omit `AgXToneMapping`.
- `packages/backends/render-pixi/src/postShaders.ts:208, 212` uses `pow(x, 2.2)` / `pow(x, 1/2.2)` instead of exact IEC 61966-2-1 sRGB transfer, `BLOOM_PREFILTER` (`lines 246-275`) uses a 4-tap box without Karis luminance weighting, and `BLOOM_DOWN` (`lines 277-291`) uses a 5-tap cross instead of a 13-tap overlapping filter.
- `packages/backends/render-pixi/src/three/modelLoader.ts:91` loads `occlusionTexture` (`aoMap`), which Three.js only applies to indirect diffuse light, leaving dark crevices with full indirect specular IBL. No screen-space ambient occlusion exists.
- `packages/backends/render-pixi/src/fields/volume.ts:40-75` starts raymarching at unjittered `step * 0.5`, uses Riemann accumulation (`rgb += transmission * (emission + smoke * light * coeff.z * opacity)`), assumes isotropic scattering, and runs exclusively on WebGPU.

## Goals / Non-Goals

**Goals:**

- Expose Three.js `0.188.0`'s native Khronos PBR `NeutralToneMapping` and `AgXToneMapping` alongside `ACESFilmicToneMapping` and explicit `LinearToneMapping` on both WebGL2 and WebGPU.
- Eliminate HDR specular bloom fireflies and moving-pixel pulsing via partial Karis average + 13-tap overlapping downsampling, and align post-pass sRGB math to exact IEC 61966-2-1 transfer.
- Add roughness-dependent Specular AO (`computeSpecularAO`) on lit materials and opt-in half-resolution GTAO with cross-bilateral depth upsampling.
- Upgrade volumetric raymarching with IGN ray-start jitter, analytical energy-conserving step integration, Henyey-Greenstein phase scattering and a WebGL2 `sampler3D` raymarch presentation path.

**Non-Goals:**

- Temporal reprojection (TAA), ray-traced AO or WebGL2 GPU fluid compute simulation (WebGL2 volume path renders supplied 3D volume textures; GPU compute fluid simulation remains WebGPU-only).
- Changing ECS simulation state or 2D-only build graphs.

## Decisions

### Tone mapping and exact IEC 61966-2-1 sRGB transfer

- Expand `Environment3D.toneMapping` to `enumField(["neutral", "agx", "aces", "linear"], "neutral")` (with schema version bump, migration and updated authoring docs; update exact-color reference fixtures that explicitly want unmapped linear transfer to select `"linear"`).
- Wire `deviceGL.ts` (via Three's `#include <tonemapping_pars_fragment>` functions `LinearToneMapping`, `NeutralToneMapping`, `AgXToneMapping`, `ACESFilmicToneMapping`) and `deviceGPU.ts` (`renderOutput` with `LinearToneMapping`, `NeutralToneMapping`, `AgXToneMapping`, `ACESFilmicToneMapping`) so both backends share identical tone-mapping curves with zero hand-maintained tone-map clones.
- Replace `pow(x, 2.2)` / `pow(x, 1/2.2)` in `packages/backends/render-pixi/src/postShaders.ts` and `postShaders.wgsl.ts` with exact piecewise IEC 61966-2-1 `srgbToLinear` / `linearToSrgb` helpers so spatial linear output entering Pixi post chains matches Three's `sRGBTransferEOTF`/`OETF` within 1 LSB.

### Firefly-free 13-tap Bloom with partial Karis average

- Upgrade `BLOOM_PREFILTER` (both GLSL and WGSL) to take 13 bilinear taps arranged as 5 overlapping 4-tap groups (center quad + 4 corner quads), applying Karis weight `w = 1.0 / (1.0 + luma(groupAvg))` to each 4-tap group during mip-0 prefiltering before normalized combination.
- Upgrade `BLOOM_DOWN` (both GLSL and WGSL) to the standard 13-tap weighted overlapping filter (`0.125` center + `0.125` × 4 inner diagonals + `0.0625` × 4 edges + `0.03125` × 4 corners), keeping `BLOOM_UP`'s 9-tap tent filter unchanged.
- Both passes stay strictly `precision highp float;` / `f32` and reuse the existing `BloomPass` target chain with zero extra render targets.

### Specular AO and opt-in half-resolution GTAO

- **Specular AO (`computeSpecularAO`)**: Inject into lit 3D materials (`MeshStandardMaterial`, `MeshPhysicalMaterial`, `@spatial pbr`) whenever `aoMap` or view-level GTAO is active:
  ```glsl
  float tkComputeSpecularAO(float NoV, float ao, float roughness) {
    return clamp(pow(NoV + ao, exp2(-16.0 * roughness - 1.0)) - 1.0 + ao, 0.0, 1.0);
  }
  ```
  Scale `reflectedLight.indirectSpecular *= tkComputeSpecularAO(NoV, ambientOcclusion, material.roughness)` on both WebGL2 and WebGPU (only indirect specular; direct lights stay untouched).
- **Half-Resolution GTAO** (builds directly on the single-pass opaque depth texture from `unify-spatial-pipeline-parity-and-single-pass-opaque`):
  - Add `Environment3D` opt-in fields `aoStrength: f32(0)` (`0` disables GTAO with zero pass cost), `aoRadius: f32(0.75)` (world metres).
  - Quality tier budgets in `quality.ts`: `low` forces GTAO off; `medium` runs 1 slice × 4 steps per side at half resolution; `high` runs 2 slices × 6 steps per side at half resolution.
  - Reconstruct view-space position and screen-space normal (`normalize(cross(dFdx(P), dFdy(P)))` or depth-difference min-slope normal to avoid silhouette edge outlines) from the opaque depth buffer, rotate slice azimuth and step offset per pixel with IGN, integrate cosine-weighted horizon angles analytically, and run a 2-pass separable depth-aware cross-bilateral filter + upsample (`R8Unorm` target) applied as an indirect-lighting AO factor before tone mapping (modulating indirect ambient/IBL without dimming direct light or emission).
  - All targets allocate through `TargetPool` and are tracked in `PhysicalResourceLedger`.

### Physically based volumetric raymarching and WebGL2 `sampler3D`

- In `packages/backends/render-pixi/src/fields/volume.ts` (and new WebGL2 raymarch shader module):
  1. **IGN ray-start jitter**: replace `step * 0.5` with `step * fract(52.9829189 * fract(dot(fragCoord.xy, vec2(0.06711056, 0.00583715))))` (strictly deterministic per pixel, zero temporal shimmer).
  2. **Analytical energy-conserving step integration**: per step with extinction `sigmaT = max(cell.b * coeff.y, 0.0)` and segment length `ds = length(step)`:
     - `stepTrans = exp(-sigmaT * ds)`
     - `scatter = fire * cell.g * cell.g * coeff.x + smoke * light * phase * coeff.z * sigmaT`
     - `stepIntegral = sigmaT > 1e-5 ? scatter * (1.0 - stepTrans) / sigmaT : scatter * ds`
     - `rgb += transmission * stepIntegral; transmission *= stepTrans;`
  3. **Henyey-Greenstein phase function**: add `anisotropy` (`g`, clamped to `[-0.95, 0.95]`, default `0`) to `FluidVolumeOptions` (`@takten/particles`) and evaluate `phase(cosTheta, g) = (1 - g^2) / (4 * PI * pow(1 + g^2 - 2*g*cosTheta, 1.5))` against the primary directional light vector (keeping ambient isotropic).
  4. **WebGL2 `sampler3D` presentation path**: allow static or CPU-updated `Data3DTexture` volumes to render through an equivalent GLSL 300 es `highp sampler3D` raymarch shader on WebGL2 hosts using the view's opaque depth texture.

## Risks / Trade-offs

- **Replacing `"neutral"` from `LinearToneMapping` to Khronos PBR `NeutralToneMapping` changes bright pixels > 0.8 in existing scenes/tests** → Explicit breaking migration per Takten WIP policy: update exact-reference tests that intentionally expect unmapped linear output to select `"linear"`, and verify showcase scenes look noticeably cleaner on bright highlights.
- **Half-resolution GTAO cost on mobile WebGL2** → Strictly opt-in (`aoStrength > 0`) and disabled on `low` tier by default; half-res `R8Unorm` target minimizes bandwidth (0.25 bytes per full-res pixel).
- **GTAO modulating only indirect light in forward rendering** → Because opaque lighting runs in a single forward pass, either run a lightweight depth pre-pass for GTAO when `aoStrength > 0` so GTAO feeds directly into the opaque shader's indirect diffuse + specular AO terms (physically exact!), rather than multiplying post-lighting direct sunlight! Prefer depth pre-pass + half-res GTAO feeding `ambientOcclusion` inside the opaque forward pass so direct lights and emissives are never falsely darkened.

## Migration Plan

1. Add `Environment3D.toneMapping` (`"neutral" | "agx" | "aces" | "linear"`) and `aoStrength`/`aoRadius` schema migration, migrate exact-linear tests to `"linear"`, and wire native Three.js `0.188.0` tone mappers across `deviceGL.ts` and `deviceGPU.ts`.
2. Align `postShaders.ts` / `postShaders.wgsl.ts` to exact IEC 61966-2-1 sRGB transfer and upgrade `BloomPass` to Karis-weighted prefilter + 13-tap overlapping downsample.
3. Add `computeSpecularAO` to lit 3D materials and implement opt-in depth-prepass + half-res GTAO with bilateral upsampling feeding opaque indirect diffuse/specular AO.
4. Upgrade `fields/volume.ts` with IGN jitter, Hillaire analytical integration, Henyey-Greenstein phase and WebGL2 `sampler3D` raymarch support, and qualify all paths in `pixels/`.
