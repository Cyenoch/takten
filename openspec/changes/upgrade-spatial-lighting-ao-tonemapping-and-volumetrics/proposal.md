# Proposal

## Why

Takten's 3D lighting, post-processing and volumetric presentation currently rely on several simplified approximations that degrade visual fidelity:

1. `Environment3D.toneMapping: "neutral"` routes to `LinearToneMapping` (hard-clipping channels above `1.0`) rather than Khronos PBR Neutral tone mapping, and omits `AgX` tone mapping even though Three.js `0.188.0` ships both natively on WebGL2 and WebGPU.
2. Bloom prefiltering lacks Karis luminance weighting against sub-pixel HDR fireflies, `BLOOM_DOWN` uses a 5-tap box downsample instead of a 13-tap overlapping filter that prevents moving highlight pulsing, and post-processing color conversion uses `pow(x, 2.2)` instead of exact IEC 61966-2-1 sRGB transfer.
3. Lit 3D surfaces lack Specular Ambient Occlusion on `aoMap` crevices (leaving dark cavities falsely reflective under IBL) and lack screen-space Ground-Truth Ambient Occlusion (GTAO) to ground props and voxel structures in indirect light.
4. Volumetric raymarching in `fields/volume.ts` uses an unjittered `step * 0.5` ray start (producing slice banding at low sample counts), naive Riemann accumulation instead of energy-conserving analytical step integration, purely isotropic scattering without Henyey-Greenstein phase control, and has no WebGL2 3D-texture raymarch path.

## What Changes

- Expand `Environment3D.toneMapping` to `["linear", "neutral", "agx", "aces"]`, mapping `"neutral"` to Khronos PBR Neutral (`NeutralToneMapping`), `"agx"` to `AgXToneMapping`, `"aces"` to `ACESFilmicToneMapping` and `"linear"` to `LinearToneMapping` across WebGL2 and WebGPU, and align post-processing sRGB conversion to exact IEC 61966-2-1 transfer.
- Upgrade `BloomPass` prefiltering with 4-group partial Karis average firefly suppression on mip 0 and upgrade `BLOOM_DOWN` to a 13-tap overlapping downsample filter across WebGL2 and WebGPU.
- Add Specular AO (`computeSpecularAO`) to lit 3D materials with `aoMap` or screen-space AO, and add opt-in half-resolution Ground-Truth Ambient Occlusion (GTAO) with depth-aware cross-bilateral upsampling controlled by `Environment3D` and `QualityTier` budgets.
- Upgrade volumetric raymarching with deterministic IGN ray-start jittering, energy-conserving analytical step integration (`(S - S * T) / sigma_t`), Henyey-Greenstein directional phase scattering, and a WebGL2 `sampler3D` raymarch presentation path for 3D volume textures.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Specify Khronos PBR Neutral and AgX tone mapping, Specular AO and opt-in half-resolution GTAO for indirect lighting, and physically based jittered volumetric raymarching with WebGL2 3D-texture support.
- `system-rendering-shaders` — Specify exact IEC 61966-2-1 sRGB transfer in linear post chains, Karis-weighted 13-tap Bloom downsampling, and cross-backend WebGL2/WebGPU parity for GTAO and volumetric shaders.

## Impact

Updates `@takten/graphics3d` (`Environment3D` tone mapping enum and AO controls with migration and authoring docs), `@takten/particles` (volumetric anisotropy phase parameter `g`), `@takten/render` (`QualityTier` GTAO budgets) and `@takten/render-pixi` (`three/deviceGL.ts`, `three/deviceGPU.ts`, `postShaders.ts`, `postShaders.wgsl.ts`, `bloom.ts`, `fields/volume.ts` and `pixels/` checks). Presentation-only; zero simulation hash impact.

## Non-Goals

Full-resolution ray-traced AO, temporal accumulation buffers (TAA), global illumination probes or compute-driven fluid simulation on WebGL2 hosts lacking compute shaders.
