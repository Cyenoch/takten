# Tasks

## 1. Physically based tone mapping and exact IEC sRGB post transfer

- [x] 1.1 Expand `Environment3D.toneMapping` to `["neutral", "agx", "aces", "linear"]`, migrate exact-linear reference tests to `"linear"`, regenerate docs (`bun run docs`), and wire Three.js `NeutralToneMapping`, `AgXToneMapping`, `ACESFilmicToneMapping` and `LinearToneMapping` across `three/deviceGL.ts` and `three/deviceGPU.ts`. Verify WebGL2/WebGPU tone-mapping parity (“High-intensity emissive and sunlight across tone mappers”).
- [x] 1.2 Replace `pow(2.2)` / `pow(1/2.2)` with exact IEC 61966-2-1 sRGB EOTF/OETF in `postShaders.ts` and `postShaders.wgsl.ts`, and upgrade `BloomPass` prefilter to 4-group partial Karis average + `BLOOM_DOWN` to a 13-tap overlapping filter across WebGL2 and WebGPU. Verify moving sub-pixel HDR highlight stability and exact midtone sRGB transfer (“Moving sub-pixel HDR specular highlight under Bloom”).

## 2. Specular AO and opt-in half-resolution GTAO

- [x] 2.1 Reuse Three's high-precision, roughness- and view-angle-dependent specular occlusion in built-in lit and `@spatial pbr` materials on WebGL2 and WebGPU whenever `aoMap` or screen-space AO is active, and verify occluded metallic crevices suppress false indirect specular reflections.
- [x] 2.2 Add `Environment3D.aoStrength` and `aoRadius` with defaults and generated component documentation. Add quality-tier GTAO budgets to `packages/render/src/quality.ts` (`low`: off, `medium`: 1 slice × 4 steps, `high`: 2 slices × 6 steps) and implement opt-in depth-prepass + half-resolution GTAO (`R8Unorm`) with IGN azimuth rotation and depth-aware cross-bilateral upsampling feeding opaque indirect diffuse and specular AO on WebGL2 and WebGPU, tracked in `PhysicalResourceLedger` (“Crevice grounding and indirect specular suppression”).

## 3. Physically based volumetric raymarching and WebGL2 `sampler3D`

- [x] 3.1 Add `anisotropy` (`g`, clamped to `[-0.95, 0.95]`) to `FluidVolumeOptions` in `@takten/particles`, upgrade `fields/volume.ts` raymarching with IGN ray-start jitter, Hillaire energy-conserving analytical step integration (`(S - S * T) / sigma_t`) and Henyey-Greenstein directional phase scattering, and add a WebGL2 `sampler3D` raymarch presentation path for supplied 3D volume textures. Verify low-step banding suppression, step-count energy consistency and backlit phase brightening on WebGL2 and WebGPU (“Low-sample backlit smoke plume on WebGL2 and WebGPU”).

## 4. End-to-end qualification

- [x] 4.1 Run `bun run check`, `bun run test`, WebGL2 and WebGPU visual comparison suites (`bun packages/backends/render-pixi/pixels/run.ts`), and `openspec validate --all --strict --no-interactive`, confirming zero simulation hash or 2D-bundle regressions.

## Verification

[Targeted results](verification.md) include image tolerances, numeric references, device recovery and resource accounting. The bent-normal extension now packs the original R8 visibility into the alpha channel of each RGBA8 half-resolution target.

## Workflow follow-up

- Archive the change with `openspec archive upgrade-spatial-lighting-ao-tonemapping-and-volumetrics` after implementation and review pass all gates.
