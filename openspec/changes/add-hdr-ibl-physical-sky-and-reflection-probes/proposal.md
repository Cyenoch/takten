# Why

Takten's 3D environment and sky pipeline currently carries four structural limitations that constrain material realism and indoor-outdoor visual coherence:

1. **Blurred sky background (`packages/backends/render-pixi/src/three/scene.ts`)**: `prepareView` routes `Sky3D.image` through `device.sample(background, "environment")`, which passes the visible sky through `PMREMGenerator.fromEquirectangular()`. This downsamples and blurs the visible sky backdrop into a 256x256 prefiltered cubemap while allocating a redundant PMREM target.
2. **LDR-only environment maps**: `Platform.loadImage` decodes 8-bit sRGB images (`PNG`/`JPEG`/`WebP`), capping environment luminance at `1.0`. Metallic and glossy PBR surfaces lose bright specular sun highlights and dynamic-range contrast.
3. **No procedural physical sky or aerial perspective**: Dynamic time-of-day skies require shipping large multi-megabyte environment maps or custom unlit domes, and cannot drive physically consistent sun-color attenuation, horizon scattering, or live diffuse/specular IBL updates.
4. **Global-only IBL without localized reflection probes**: A single camera-level `Environment3D` applies identically indoors and outdoors, causing interior spaces (`Interior3D`) and metallic props inside rooms to reflect the outdoor sky.

# What Changes

- **Full-resolution sky background role**: Add a dedicated `"sky"` sampling role in `SpatialDevice` that uploads `Sky3D.image` with equirectangular mapping and linear/HDR filtering without running `PMREMGenerator`, eliminating sky blur and duplicate PMREM allocations.
- **Linear HDR environment ingestion (`.hdr` RGBE and `.exr`)**: Extend `@takten/assets`, `@takten/media`, and `render-pixi` with linear high-dynamic-range environment asset loading (`HDRLoader` and `EXRLoader` from the installed Three.js runtime) into `RGBA16F` GPU textures, with deterministic radiance clamping or RGBM fallback on devices lacking half-float render target support.
- **Procedural physical sky and aerial perspective LUTs**: Extend `Sky3D` with an opt-in physical atmosphere mode powered by compact `RGBA16F` lookup tables (256x64 transmittance, 32x32 multi-scattering, 192x108 horizon-concentrated sky-view, and optional 32x32x32 froxel aerial perspective) driven by the active directional light or explicit sun parameters, plus throttled on-change PMREM IBL regeneration.
- **Localized reflection probes (`ReflectionProbe3D`)**: Add an ECS `ReflectionProbe3D` component in `@takten/graphics3d` defining a local influence volume (box or sphere), blend margin, priority, optional parallax-corrected box projection, and spherical-harmonics (L2) diffuse irradiance, blended smoothly per receiver or interior zone across WebGL2 and WebGPU.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Preserve full-resolution `Sky3D` backgrounds, add procedural physical sky and aerial perspective, and add localized `ReflectionProbe3D` volumes with parallax-corrected cubemaps and SH L2 irradiance.
- `system-rendering-shaders` — Specify `highp`-safe atmospheric LUT generation, sky-view parameterization, aerial perspective compositing, and parallax-corrected box projection with zero-denominator guards across WebGL2 and WebGPU.
- `module-content-assets` — Support `.hdr` (RGBE) and `.exr` linear HDR environment assets with deterministic validation, byte-budget accounting, and device capability fallbacks.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/core/assets`, `packages/tools/media`, `packages/backends/render-pixi`.
- **Dependencies**: Reuses `HDRLoader`, `EXRLoader`, `PMREMGenerator`, and `LightProbe` / `LightProbeGenerator` already bundled in installed `three@0.188.0`. No new runtime dependencies required.
- **Determinism**: Strictly presentation-only; zero impact on fixed-step simulation state hashes or rollback snapshots.

# Non-Goals

- Real-time hardware ray-traced reflections or diffuse global illumination.
- Volumetric cloud raymarching or dynamic weather precipitation simulation.
- Runtime dynamic reflection-probe re-capture every frame on `low` quality tiers.
