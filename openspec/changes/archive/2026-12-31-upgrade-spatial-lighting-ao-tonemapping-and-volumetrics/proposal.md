# Proposal

## Why

Takten's 3D lighting, post-processing and volumetric presentation currently rely on several simplified approximations that degrade visual fidelity:

1. `Environment3D.toneMapping: "neutral"` routes to `LinearToneMapping` (hard-clipping channels above `1.0`) rather than Khronos PBR Neutral tone mapping, and omits `AgX` tone mapping even though Three.js `0.188.0` ships both natively on WebGL2 and WebGPU.
2. Bloom prefiltering lacks Karis luminance weighting against sub-pixel HDR fireflies, `BLOOM_DOWN` uses a 5-tap box downsample instead of a 13-tap overlapping filter that prevents moving highlight pulsing, and post-processing color conversion uses `pow(x, 2.2)` instead of exact IEC 61966-2-1 sRGB transfer.
3. Three r188 already applies material AO to indirect diffuse and specular lighting. Screen-space Ground-Truth Ambient Occlusion (GTAO) can add local occlusion from nearby props and walls that a material map cannot capture.
4. Volumetric raymarching in `fields/volume.ts` uses an unjittered `step * 0.5` ray start (producing slice banding at low sample counts), naive Riemann accumulation instead of energy-conserving analytical step integration, purely isotropic scattering without Henyey-Greenstein phase control, and has no WebGL2 3D-texture raymarch path.

## What Changes

- Expand `Environment3D.toneMapping` to `["neutral", "agx", "aces", "linear"]`. New components default to Khronos PBR Neutral. Version 1 documents migrate the old neutral setting to linear. Use Three's tone mapping on WebGL2 and WebGPU and exact IEC 61966-2-1 transfer in the post chain.
- Upgrade `BloomPass` prefiltering with 4-group partial Karis average firefly suppression on mip 0 and upgrade `BLOOM_DOWN` to a 13-tap overlapping downsample filter across WebGL2 and WebGPU.
- Use the existing specular AO path for both material and view occlusion. Add opt-in half-resolution Ground-Truth Ambient Occlusion (GTAO) with depth-aware cross-bilateral upsampling controlled by `Environment3D` and `QualityTier` budgets.
- Upgrade volumetric raymarching with deterministic IGN ray-start jittering, energy-conserving analytical step integration (`(S - S * T) / sigma_t`) and Henyey-Greenstein directional phase scattering. Expose `bindVolumeTexture` for static and CPU-updated linear RGBA8 data on WebGL2 and WebGPU.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Specify Khronos PBR Neutral and AgX tone mapping, Specular AO and opt-in half-resolution GTAO for indirect lighting, and physically based jittered volumetric raymarching with WebGL2 3D-texture support.
- `system-rendering-shaders` — Specify exact IEC 61966-2-1 sRGB transfer in linear post chains, Karis-weighted 13-tap Bloom downsampling, and cross-backend WebGL2/WebGPU parity for GTAO and volumetric shaders.

## Impact

Updates `@takten/graphics3d` (environment authoring and migration), `@takten/particles` (anisotropy and `bindVolumeTexture`), `@takten/render` (GTAO budgets and shared post kernels), `@takten/render-pixi` (spatial devices, Bloom, volume rendering and pixel checks) and `@takten/render-native` (camera tone mapping and readback). These changes affect presentation and preserve the simulation state.

## Non-Goals

Full-resolution ray-traced AO, temporal accumulation buffers (TAA), global illumination probes or compute-driven fluid simulation on WebGL2 hosts lacking compute shaders.
